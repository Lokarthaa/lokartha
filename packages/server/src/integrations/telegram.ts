const BASE = "https://api.telegram.org";
const TIMEOUT_MS = 10_000;

export class TelegramError extends Error {
  constructor(
    readonly status: number,
    readonly description: string,
  ) {
    super(`telegram answered ${status}`);
    this.name = "TelegramError";
  }
}

/** Sends a plain text message. A chat that blocked the bot answers 403. */
export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
): Promise<void> {
  const response = await fetch(`${BASE}/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as {
      description?: string;
    } | null;
    throw new TelegramError(response.status, body?.description ?? "");
  }
}

/** What the bot needs from an update: a text message and the chat it came from. */
export function messageOf(
  update: unknown,
): { chatId: string; text: string } | null {
  const message = (update as { message?: unknown } | null)?.message as
    | { chat?: { id?: unknown; type?: unknown }; text?: unknown }
    | undefined;
  if (
    !message ||
    message.chat?.type !== "private" ||
    typeof message.chat.id !== "number" ||
    typeof message.text !== "string"
  ) {
    return null;
  }
  return { chatId: String(message.chat.id), text: message.text };
}
