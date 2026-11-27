import { NotificationList, toUnits } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { koperasi, repayments } from "../../db/schema";
import { ensure, ensureEqual } from "../../devkit/ensure";
import { type Applied, CHAIN_STATUS, within } from "../../devkit/loan-flow";
import type { PersonaChoice } from "../../devkit/persona-time";
import { assertLedgerConsistent } from "../../fiat/ledger";
import { rupiah } from "../narrate";
import type { Figures, Scenario } from "../scenario";
import type { DemoStack } from "../stack";
import {
  ensureEscrowMatchesCash,
  payManually,
  read,
  runNextDay,
} from "../steps";

const NAME = "Pinjaman gagal bayar, dihapuskan sebagian";
const SLUG = "koperasi-gagal-bayar";
const DEPOSIT = 50_000_000;
const AMOUNT = 5_000_000;
const LATE_PAYMENT = 100_000;
/** Another bank account of the same kind of warung: the first one belongs to the happy path's borrower. */
const PERSONA: PersonaChoice = { id: "warung_qris_lancar", seed: 2 };
/** The loan is past due this long before it can be declared a default. */
const DEFAULT_AFTER_DAYS = 90;
/** Days to wait at the most: the first installment falls due after a week, then 90 days more. */
const MAX_DAYS = 130;

const STAGE_TEXT: Record<string, string> = {
  reminder: "pengingat pembayaran",
  field_visit: "kunjungan petugas ke warung",
  restructure_option: "tawaran keringanan cicilan",
  late: "keterlambatan berat",
  default_ready: "siap ditetapkan gagal bayar",
};

interface CollectionCases {
  cases: { applicationId: string; stage: string; daysPastDue: number }[];
}

/** What the borrower and the officer are told as the days pass, once per kind of message. */
async function tellNotices(
  stack: DemoStack,
  who: { did: string; label: string },
  told: Set<string>,
  day: number,
): Promise<void> {
  const { flow, narrator: say } = stack;
  const body = NotificationList.parse(
    await read(flow, who.did, "/me/notifications", "read the notices"),
  );
  for (const notice of [...body.notifications].reverse()) {
    const key = `${who.label}:${notice.kind}`;
    if (told.has(key) || !("message" in notice.payload)) continue;
    told.add(key);
    say.detail(
      `Hari ke-${day}: ${who.label} menerima pesan "${notice.payload.message}"`,
    );
  }
}

/** The days go by without a payment until the loan can be declared a default; returns the days it was past due. */
async function letDaysPass(
  stack: DemoStack,
  applied: Applied,
): Promise<number> {
  const { flow, narrator: say } = stack;
  const told = new Set<string>();
  let stage = "current";
  for (let day = 1; day <= MAX_DAYS; day++) {
    await runNextDay(flow);
    const { cases } = await read<CollectionCases>(
      flow,
      applied.officerDid,
      `/koperasi/${applied.koperasiId}/collections`,
      "read the collections",
    );
    const [late] = cases.filter(
      (c) => c.applicationId === applied.applicationId,
    );
    const current = late?.stage ?? "current";
    await tellNotices(
      stack,
      { did: applied.did, label: "peminjam" },
      told,
      day,
    );
    await tellNotices(
      stack,
      { did: applied.officerDid, label: "petugas" },
      told,
      day,
    );
    if (current !== stage) {
      stage = current;
      say.detail(
        `Hari ke-${day}: terlambat ${late?.daysPastDue ?? 0} hari, tahap penagihan ${STAGE_TEXT[current] ?? current}`,
      );
    }
    if (late && late.daysPastDue > DEFAULT_AFTER_DAYS) return late.daysPastDue;
  }
  throw new Error(
    `the loan was not ${DEFAULT_AFTER_DAYS} days past due after ${MAX_DAYS} days`,
  );
}

async function play(stack: DemoStack): Promise<Figures> {
  const { flow, narrator: say } = stack;
  const { t } = flow;
  stack.cast = { person: "Bu Ratna", warung: "Warung Bu Ratna" };

  say.step(
    "Admin membuat koperasi baru beserta kas pinjamannya; petugas, pengurus, dan pengawasnya mendaftarkan kunci tanda tangan mereka",
  );
  const setup = await flow.provision(SLUG);
  say.step(
    "Koperasi ini tidak memotong penjualan QRIS, dan Bu Ratna tidak akan membayar sama sekali",
  );
  await t.admin
    .update(koperasi)
    .set({ qrisSplitBps: 0 })
    .where(eq(koperasi.id, setup.koperasiId));
  say.step(
    `Pengurus mencatat setoran ${rupiah(DEPOSIT)}, lalu admin menyelesaikannya`,
  );
  await flow.deposit(setup, DEPOSIT, "BANK-DEMO-0003");

  const applied = await flow.apply(setup, SLUG, AMOUNT, PERSONA);
  const limit = await flow.scored(applied);
  await flow.reviewed(applied);
  const principal = within(limit);
  await flow.approve(applied, principal);
  say.detail(`Pinjaman disetujui: ${rupiah(principal)}`);

  say.step("Bu Ratna menyetujui syarat pinjaman; pinjaman dicairkan");
  await flow.confirmTerms(applied);
  ensureEqual(
    (await flow.loanOf(applied)).status,
    CHAIN_STATUS.Active,
    "the loan's status on chain",
  );
  ensureEqual(await flow.dbStatus(applied), "active", "the loan's status");

  say.step(
    "Hari demi hari berjalan tanpa satu pun pembayaran; koperasi menagih tahap demi tahap",
  );
  const daysPastDue = await letDaysPass(stack, applied);

  say.step(
    `Sudah terlambat ${daysPastDue} hari: petugas menetapkan pinjaman gagal bayar dengan tanda tangannya`,
  );
  await flow.recover(applied, "MarkDefault");
  ensureEqual(
    (await flow.loanOf(applied)).status,
    CHAIN_STATUS.Defaulted,
    "the loan's status on chain",
  );
  ensureEqual(await flow.dbStatus(applied), "defaulted", "the loan's status");

  const writtenOff = Math.floor(principal / 2);
  say.step(
    `Petugas menghapuskan sebagian pokok yang tidak tertagih: ${rupiah(writtenOff)} dari ${rupiah(principal)}`,
  );
  await flow.recover(applied, "WriteDown", { amount: writtenOff });
  const afterWriteDown = await flow.loanOf(applied);
  ensureEqual(afterWriteDown.status, CHAIN_STATUS.WrittenOff, "the status");
  ensureEqual(afterWriteDown.writtenDown, toUnits(writtenOff), "written off");
  ensureEqual(await flow.dbStatus(applied), "written_off", "the status");
  say.detail(
    `Sisa pokok yang masih ditagih: ${rupiah(principal - writtenOff)}`,
  );

  say.step(
    `Bu Ratna membayar ${rupiah(LATE_PAYMENT)} walaupun sudah dihapuskan sebagian; pembayarannya tetap dicatat`,
  );
  await payManually(flow, applied, LATE_PAYMENT);
  const final = await flow.loanOf(applied);
  ensureEqual(final.paid, afterWriteDown.paid + toUnits(LATE_PAYMENT), "paid");
  ensureEqual(final.status, CHAIN_STATUS.WrittenOff, "the status after paying");
  const payments = await t.db
    .select({ source: repayments.source, amount: repayments.amount })
    .from(repayments)
    .where(eq(repayments.applicationId, applied.applicationId));
  ensure(
    payments.some((p) => p.source === "va_manual" && p.amount === LATE_PAYMENT),
    "the payment was not recorded",
  );

  await assertLedgerConsistent(t.db);
  const cash = await ensureEscrowMatchesCash(flow, applied);
  say.detail(
    `Semua catatan cocok; kas pinjaman koperasi ${rupiah(cash)} (${rupiah(DEPOSIT)} dikurangi pokok yang dicairkan ${rupiah(principal)}, ditambah pembayaran ${rupiah(LATE_PAYMENT)})`,
  );
  ensureEqual(cash, DEPOSIT - principal + LATE_PAYMENT, "the pool's cash");

  return {
    "Hari terlambat saat ditetapkan gagal bayar": `${daysPastDue} hari`,
    "Pokok yang dihapuskan sebagian": rupiah(writtenOff),
    "Dibayar setelah penghapusan": rupiah(LATE_PAYMENT),
  };
}

/** A loan nobody pays: past due for more than 90 days, declared a default, partly written off. */
export const defaulted: Scenario = { name: NAME, run: play };
