/** Late-payment reminders through a Telegram bot (PRD §7.2 level 1). */
import { addDays } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { directInstallments, lateReminders, telegramLinks } from "../db/schema";
import { sendLateReminders } from "../services/reminders";
import { type TestApp, testApp, testConfig } from "../test/app";
import {
  DIRECT_OVERRIDES,
  demoIdentity,
  giveMoney,
  proveIncome,
  verifyIdentity,
} from "../test/direct";

const TELEGRAM = {
  botToken: "123:bot-token",
  botUsername: "lokartha_bot",
  webhookSecret: "hook-secret",
  cronSecret: "cron-secret",
};
const config = {
  ...DIRECT_OVERRIDES,
  integrations: { ...DIRECT_OVERRIDES.integrations, telegram: TELEGRAM },
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp(config);
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const WARUNG = "did:privy:warung";
const LENDER = "did:privy:lender";
const CHAT = 4242;

const json = async <T>(response: Response): Promise<T> =>
  (await response.json()) as T;

/** Telegram calling the webhook, with the secret it was given. */
const update = (
  text: string,
  { secret = TELEGRAM.webhookSecret, chat = CHAT, type = "private" } = {},
) =>
  t.app.fetch(
    new Request("http://lokartha.test/webhooks/telegram", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": secret,
      },
      body: JSON.stringify({ message: { chat: { id: chat, type }, text } }),
    }),
  );

const cron = (token: string | null, method = "POST") =>
  t.app.fetch(
    new Request("http://lokartha.test/cron/late-reminders", {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }),
  );

/** What the bot says back: calls to Telegram's sendMessage. */
function botReplies() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input).includes("api.telegram.org")) {
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected fetch ${String(input)}`);
  });
}
const sentTexts = (spy: ReturnType<typeof botReplies>) =>
  spy.mock.calls
    .filter(([url]) => String(url).includes("/sendMessage"))
    .map(
      ([, init]) =>
        JSON.parse(String(init?.body)) as { chat_id: string; text: string },
    );

async function link(did = WARUNG, chat = CHAT): Promise<void> {
  const response = await t.call(did, "POST", "/me/telegram/link");
  const { url } = await json<{ url: string }>(response);
  const code = new URL(url).searchParams.get("start") ?? "";
  expect((await update(`/start ${code}`, { chat })).status).toBe(200);
}

/** A running loan whose first installment was due `days` ago. */
async function overdue(days: number): Promise<string> {
  await verifyIdentity(t, WARUNG);
  const created = await t.call(WARUNG, "POST", "/direct-loans", {
    businessName: "Warung Bu Sari",
    purpose: "Tambah stok dagangan",
    amount: 5_000_000,
    termMonths: 4,
  });
  const { id } = await json<{ id: string }>(created);
  await proveIncome(t, id);
  await giveMoney(t, LENDER, 5_000_000);
  await demoIdentity(t, LENDER);
  const funded = await t.call(LENDER, "POST", `/direct-loans/${id}/fund`, {
    amount: 5_000_000,
    aprBps: 900,
    riskAccepted: true,
  });
  expect(funded.status).toBe(200);
  const rows = await t.admin
    .select()
    .from(directInstallments)
    .where(eq(directInstallments.loanId, id));
  const first = rows.find((row) => row.seq === 1);
  if (!first) throw new Error("no schedule");
  for (const row of rows) {
    const offset =
      (Date.parse(row.dueDate) - Date.parse(first.dueDate)) / 86_400_000;
    await t.admin
      .update(directInstallments)
      .set({ dueDate: addDays("2026-11-21", offset - days) })
      .where(eq(directInstallments.id, row.id));
  }
  return id;
}

describe("linking Telegram", () => {
  it("is not offered while the bot is not set up", async () => {
    const off = await testApp(DIRECT_OVERRIDES);
    try {
      const response = await off.call(WARUNG, "GET", "/me/telegram");
      expect(await response.json()).toEqual({
        available: false,
        linked: false,
      });
      expect((await off.call(WARUNG, "POST", "/me/telegram/link")).status).toBe(
        404,
      );
    } finally {
      await off.close();
    }
  });

  it("needs a signed-in user", async () => {
    expect((await t.call(null, "GET", "/me/telegram")).status).toBe(401);
    expect((await t.call(null, "POST", "/me/telegram/link")).status).toBe(401);
  });

  it("links the chat that sends the code, and the code works once", async () => {
    const replies = botReplies();
    const response = await t.call(WARUNG, "POST", "/me/telegram/link");
    expect(response.status).toBe(200);
    const { url } = await json<{ url: string }>(response);
    expect(url).toMatch(/^https:\/\/t\.me\/lokartha_bot\?start=[\w-]{16}$/);
    const code = new URL(url).searchParams.get("start") ?? "";

    expect(await json(await t.call(WARUNG, "GET", "/me/telegram"))).toEqual({
      available: true,
      linked: false,
    });
    expect((await update(`/start ${code}`)).status).toBe(200);
    expect(await json(await t.call(WARUNG, "GET", "/me/telegram"))).toEqual({
      available: true,
      linked: true,
    });
    expect(sentTexts(replies)).toEqual([
      { chat_id: String(CHAT), text: expect.stringContaining("Terhubung") },
    ]);

    // A second chat using the same code gets nothing.
    await update(`/start ${code}`, { chat: 777 });
    const [row] = await t.admin.select().from(telegramLinks);
    expect(row?.chatId).toBe(String(CHAT));
    expect(sentTexts(replies)[1]?.text).toContain("tidak berlaku");
  });

  it("rejects an expired or unknown code", async () => {
    const replies = botReplies();
    await t.call(WARUNG, "POST", "/me/telegram/link");
    await t.admin.update(telegramLinks).set({ codeExpiresAt: new Date(0) });
    const [row] = await t.admin.select().from(telegramLinks);
    await update(`/start ${row?.code}`);
    await update("/start nope");
    expect(sentTexts(replies).map((m) => m.text)).toEqual([
      expect.stringContaining("tidak berlaku"),
      expect.stringContaining("tidak berlaku"),
    ]);
    expect((await t.admin.select().from(telegramLinks))[0]?.chatId).toBeNull();
  });

  it("moves a chat to the newest account that links it", async () => {
    botReplies();
    await link(WARUNG, CHAT);
    await link("did:privy:other", CHAT);
    const rows = await t.admin.select().from(telegramLinks);
    expect(rows.filter((row) => row.chatId === String(CHAT))).toHaveLength(1);
    expect(
      await json(await t.call(WARUNG, "GET", "/me/telegram")),
    ).toMatchObject({
      linked: false,
    });
  });

  it("can be unlinked", async () => {
    botReplies();
    await link();
    const response = await t.call(WARUNG, "DELETE", "/me/telegram");
    expect(await response.json()).toEqual({ linked: false });
    expect(
      await json(await t.call(WARUNG, "GET", "/me/telegram")),
    ).toMatchObject({
      linked: false,
    });
  });

  it("ignores a webhook without Telegram's secret, and groups", async () => {
    const replies = botReplies();
    expect((await update("/start x", { secret: "wrong" })).status).toBe(404);
    expect((await update("/start x", { type: "group" })).status).toBe(200);
    expect(sentTexts(replies)).toEqual([]);
  });
});

describe("late reminders", () => {
  it("sends one reminder a day to a linked borrower, with the amount and the fee", async () => {
    botReplies();
    await link();
    await overdue(3);
    const replies = botReplies();

    const response = await cron(TELEGRAM.cronSecret);
    expect(await response.json()).toEqual({ sent: 1, noChat: 0, failed: 0 });
    const [message] = sentTexts(replies);
    expect(message?.chat_id).toBe(String(CHAT));
    expect(message?.text).toContain("Warung Bu Sari");
    expect(message?.text).toContain("telat 3 hari");
    expect(message?.text).toContain("denda");
    expect(message?.text).toContain("https://lokartha.test/beranda");

    // Running again the same day sends nothing new.
    replies.mockClear();
    expect(await (await cron(TELEGRAM.cronSecret)).json()).toEqual({
      sent: 0,
      noChat: 0,
      failed: 0,
    });
    expect(sentTexts(replies)).toEqual([]);
    expect(await t.admin.select().from(lateReminders)).toHaveLength(1);
  });

  it("accepts a scheduler's GET too", async () => {
    botReplies();
    expect((await cron(TELEGRAM.cronSecret, "GET")).status).toBe(200);
  });

  it("refuses a caller without the cron secret", async () => {
    botReplies();
    expect((await cron(null)).status).toBe(404);
    expect((await cron("wrong")).status).toBe(404);
  });

  it("sends nothing on the due date, or after the seventh day late", async () => {
    botReplies();
    await link();
    const id = await overdue(0);
    const replies = botReplies();
    expect(await (await cron(TELEGRAM.cronSecret)).json()).toMatchObject({
      sent: 0,
    });
    for (const days of [8, 30]) {
      const rows = await t.admin
        .select()
        .from(directInstallments)
        .where(eq(directInstallments.loanId, id));
      for (const row of rows) {
        await t.admin
          .update(directInstallments)
          .set({ dueDate: addDays("2026-11-21", rows.indexOf(row) * 7 - days) })
          .where(eq(directInstallments.id, row.id));
      }
      expect(await (await cron(TELEGRAM.cronSecret)).json()).toMatchObject({
        sent: 0,
      });
    }
    expect(sentTexts(replies).filter((m) => m.text.includes("telat"))).toEqual(
      [],
    );
  });

  it("counts a borrower with no Telegram, and does not stop for them", async () => {
    botReplies();
    await overdue(2);
    expect(await (await cron(TELEGRAM.cronSecret)).json()).toEqual({
      sent: 0,
      noChat: 1,
      failed: 0,
    });
  });

  it("tries again on the next run when Telegram refuses", async () => {
    botReplies();
    await link();
    await overdue(2);
    const replies = botReplies();
    replies.mockImplementation(async () =>
      Response.json({ ok: false, description: "blocked" }, { status: 403 }),
    );
    expect(await (await cron(TELEGRAM.cronSecret)).json()).toEqual({
      sent: 0,
      noChat: 0,
      failed: 1,
    });
    expect(await t.admin.select().from(lateReminders)).toHaveLength(0);
    replies.mockImplementation(async () => Response.json({ ok: true }));
    expect(await (await cron(TELEGRAM.cronSecret)).json()).toMatchObject({
      sent: 1,
    });
  });

  it("does nothing while the bot is not set up", async () => {
    const off = await testApp(DIRECT_OVERRIDES);
    try {
      expect(await sendLateReminders(off.db, testConfig, Date.now())).toEqual({
        sent: 0,
        noChat: 0,
        failed: 0,
      });
    } finally {
      await off.close();
    }
  });
});
