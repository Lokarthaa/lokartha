import type { SourceKind } from "@lokartha/shared";

/** What a Builder provider can prove: the scored sources, plus the e-Faktur invoice. */
export type ReclaimKind = SourceKind | "invoice";

/**
 * Third-party integrations. Each one is on only when its credentials are set;
 * otherwise the app keeps its demo stand-in (fixture eKYC, demo-sources
 * proofs, the mock neobank card).
 */
export interface IntegrationsConfig {
  /** Public base URL of the app, for redirects and webhook callbacks. */
  publicAppUrl: string | null;
  didit: { apiKey: string; workflowId: string; webhookSecret: string } | null;
  reclaim: {
    /** The Reclaim Builder organization token (`rorg_...`). */
    orgSecret: string;
    /** The Builder organization id; a result's audience must equal it. */
    orgId: string;
    /** Builder provider id per evidence source; a missing one stays on demo proofs. */
    providers: Partial<Record<ReclaimKind, string>>;
  } | null;
  /** Credentials of the zkFetch client that proves a pasted data link (dev.reclaimprotocol.org). */
  zkFetch?: { appId: string; appSecret: string } | null;
  xendit: { secretKey: string; webhookToken: string } | null;
  /** Late-payment reminders through a Telegram bot. */
  telegram?: {
    botToken: string;
    /** The bot's @name without the @, for the link the user opens. */
    botUsername: string;
    /** Telegram sends it back on every webhook call (`secret_token`). */
    webhookSecret: string;
    /** The bearer token a scheduler sends to run the reminders. */
    cronSecret: string;
  } | null;
  /** The bearer token a scheduler sends to run scheduled work (CRON_SECRET). */
  cronSecret?: string | null;
}

export const NO_INTEGRATIONS: IntegrationsConfig = {
  publicAppUrl: null,
  didit: null,
  reclaim: null,
  xendit: null,
  telegram: null,
};

const value = (env: Record<string, string | undefined>, name: string) => {
  const raw = env[name]?.trim();
  return raw ? raw : undefined;
};

/** Reads the integration variables. A half-configured integration is an error, not a silent fallback. */
export function loadIntegrations(
  env: Record<string, string | undefined>,
): IntegrationsConfig {
  const problems: string[] = [];
  const group = <K extends string>(names: Record<K, string>) => {
    const values = Object.fromEntries(
      Object.entries(names).map(([key, name]) => [
        key,
        value(env, name as string),
      ]),
    ) as Record<K, string | undefined>;
    const set = Object.values(values).filter(Boolean).length;
    if (set === 0) return null;
    const missing = Object.entries(names)
      .filter(([key]) => !values[key as K])
      .map(([, name]) => name as string);
    if (missing.length > 0) {
      problems.push(...missing);
      return null;
    }
    return values as Record<K, string>;
  };

  const didit = group({
    apiKey: "DIDIT_API_KEY",
    workflowId: "DIDIT_WORKFLOW_ID",
    webhookSecret: "DIDIT_WEBHOOK_SECRET",
  });
  const reclaimCore = group({
    orgSecret: "RECLAIM_ORG_SECRET",
    orgId: "RECLAIM_ORG_ID",
  });
  const zkFetch = group({
    appId: "RECLAIM_APP_ID",
    appSecret: "RECLAIM_APP_SECRET",
  });
  const xendit = group({
    secretKey: "XENDIT_SECRET_KEY",
    webhookToken: "XENDIT_WEBHOOK_TOKEN",
  });
  const telegram = group({
    botToken: "TELEGRAM_BOT_TOKEN",
    botUsername: "TELEGRAM_BOT_USERNAME",
    webhookSecret: "TELEGRAM_WEBHOOK_SECRET",
    cronSecret: "CRON_SECRET",
  });
  const providers: Partial<Record<ReclaimKind, string>> = {};
  for (const [kind, name] of [
    ["bank", "RECLAIM_PROVIDER_BANK"],
    ["qris", "RECLAIM_PROVIDER_QRIS"],
    ["payroll", "RECLAIM_PROVIDER_PAYROLL"],
    ["ideb", "RECLAIM_PROVIDER_IDEB"],
    ["invoice", "RECLAIM_PROVIDER_INVOICE"],
  ] as const) {
    const id = value(env, name);
    if (id) providers[kind] = id;
  }
  const publicAppUrl =
    value(env, "PUBLIC_APP_URL")?.replace(/\/+$/, "") ?? null;
  if ((didit || reclaimCore || xendit || telegram) && !publicAppUrl) {
    problems.push("PUBLIC_APP_URL");
  }
  if (problems.length > 0) {
    throw new Error(
      `Incomplete integration variables: ${[...new Set(problems)].join(", ")}`,
    );
  }
  return {
    publicAppUrl,
    didit,
    reclaim: reclaimCore ? { ...reclaimCore, providers } : null,
    zkFetch,
    xendit,
    cronSecret: value(env, "CRON_SECRET") ?? null,
    telegram: telegram
      ? {
          ...telegram,
          botUsername: telegram.botUsername.replace(/^@/, ""),
        }
      : null,
  };
}
