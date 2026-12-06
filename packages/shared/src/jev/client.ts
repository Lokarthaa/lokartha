import type { JevMessage, JevModel } from "./extractor";

export const JEV_DEFAULT_BASE_URL = "https://opencode.ai/zen/v1";
export const JEV_DEFAULT_TIMEOUT_MS = 20_000;

export interface JevConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
}

/**
 * Reads JEV_API_KEY, JEV_BASE_URL and JEV_MODEL. Returns null (JEV off, rules only) when no key is
 * set. A key without a model name is a configuration error: the model id is never guessed.
 */
export function jevConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): JevConfig | null {
  const apiKey = env.JEV_API_KEY?.trim();
  if (!apiKey) return null;
  const model = env.JEV_MODEL?.trim();
  if (!model) throw new Error("JEV_MODEL is required when JEV_API_KEY is set");
  const baseUrl = (env.JEV_BASE_URL?.trim() || JEV_DEFAULT_BASE_URL).replace(
    /\/+$/,
    "",
  );
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("JEV_BASE_URL is not a valid URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("JEV_BASE_URL must be https");
  }
  return { apiKey, baseUrl, model, timeoutMs: JEV_DEFAULT_TIMEOUT_MS };
}

/**
 * Minimal OpenAI-compatible chat completions client: one POST to `<baseUrl>/chat/completions`.
 * The key lives in a private field and is only ever sent as the Authorization header. Errors carry
 * a short code, never the request, response body or key.
 */
export class ChatCompletionsModel implements JevModel {
  readonly name: string;
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(config: JevConfig, fetchImpl: typeof fetch = fetch) {
    this.name = config.model;
    this.#apiKey = config.apiKey;
    this.#baseUrl = config.baseUrl;
    this.#timeoutMs = config.timeoutMs;
    this.#fetch = fetchImpl;
  }

  toJSON(): { name: string } {
    return { name: this.name };
  }

  async complete(messages: readonly JevMessage[]): Promise<string> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.#apiKey}`,
        },
        body: JSON.stringify({
          model: this.name,
          messages,
          temperature: 0,
          response_format: { type: "json_object" },
        }),
      });
    } catch {
      throw new Error("jev: request failed or timed out");
    }
    if (!res.ok) throw new Error(`jev: http ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new Error("jev: response is not json");
    }
    const content = (
      body as { choices?: { message?: { content?: unknown } }[] } | null
    )?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("jev: no message content");
    return content;
  }
}
