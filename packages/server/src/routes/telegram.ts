import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { NotFound } from "../errors";
import { limitBody } from "../http";
import { sameToken } from "../integrations/reclaim";
import { messageOf, sendTelegramMessage } from "../integrations/telegram";
import { type Middleware, Router } from "../router";
import {
  handleTelegramStart,
  sendLateReminders,
  startTelegramLink,
  telegramStatus,
  unlinkTelegram,
} from "../services/reminders";

const BODY_LIMIT = 64 * 1024;

const bearer = (header: string | undefined) =>
  header?.replace(/^Bearer\s+/i, "");

/**
 * Called by Telegram and by a scheduler, not by a signed-in user: each is
 * checked by its own secret, so they are mounted before sign-in.
 */
export const telegramWebhooks = ({
  config,
  clock,
  send = sendTelegramMessage,
}: {
  config: ApiConfig;
  clock: Clock;
  send?: typeof sendTelegramMessage;
}): Router => {
  const handleRun: Middleware = async (c) => {
    const telegram = config.integrations.telegram;
    if (
      !telegram ||
      !sameToken(telegram.cronSecret, bearer(c.req.header("authorization")))
    ) {
      throw new NotFound();
    }
    return c.json(
      await sendLateReminders(c.var.db, config, clock.nowMs(), send),
    );
  };
  return (
    new Router()
      .post("/webhooks/telegram", limitBody(BODY_LIMIT), async (c) => {
        const telegram = config.integrations.telegram;
        if (
          !telegram ||
          !sameToken(
            telegram.webhookSecret,
            c.req.header("x-telegram-bot-api-secret-token"),
          )
        ) {
          throw new NotFound();
        }
        const message = messageOf(await c.req.json().catch(() => null));
        // Anything but a private text message gets no answer; Telegram must still see 200.
        if (message) {
          const reply = await handleTelegramStart(
            c.var.db,
            message,
            clock.nowMs(),
          );
          await send(telegram.botToken, message.chatId, reply).catch(() => {});
        }
        return c.json({ ok: true });
      })
      // A scheduler (Vercel cron sends GET) calls this at least once a day.
      .post("/cron/late-reminders", limitBody(), handleRun)
      .get("/cron/late-reminders", limitBody(), handleRun)
  );
};

/** The signed-in user's own Telegram link. */
export const telegramRoutes = ({
  config,
  clock,
}: {
  config: ApiConfig;
  clock: Clock;
}): Router =>
  new Router()
    .get("/me/telegram", limitBody(), async (c) => {
      return c.json({
        available: Boolean(config.integrations.telegram),
        ...(await telegramStatus(c.var.db, c.var.user.id)),
      });
    })
    .post("/me/telegram/link", limitBody(), async (c) => {
      if (!config.integrations.telegram) throw new NotFound();
      return c.json(
        await startTelegramLink(c.var.db, config, c.var.user.id, clock.nowMs()),
      );
    })
    .delete("/me/telegram", limitBody(), async (c) => {
      await unlinkTelegram(c.var.db, c.var.user.id);
      return c.json({ linked: false });
    });
