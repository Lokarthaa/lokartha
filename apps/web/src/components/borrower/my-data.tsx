"use client";

import type { ConsentView } from "@/lib/api";
import type { ConsentKind } from "@/lib/borrower";
import { formatDateIso } from "@/lib/labels";
import { useApi } from "@/lib/use-api";
import { CONSENT_TEXT } from "./consent";
import { BusinessLegal } from "./legal";
import { PayoutAccount } from "./payout";
import type { Run } from "./run";

/** Granted consents, each revocable at any time (UU PDP, §8.3). */
export function ConsentList({
  consents,
  busy,
  onRevoke,
}: {
  consents: Array<Pick<ConsentView, "id" | "kind" | "grantedAt">>;
  busy: string | null;
  onRevoke: (id: string) => void;
}) {
  return (
    <>
      <ul className="rows">
        {consents.map((consent) => (
          <li key={consent.id}>
            <span>
              {CONSENT_TEXT[consent.kind as ConsentKind]?.[0] ?? "Izin lain"}
              <span className="muted">
                Diberikan {formatDateIso(consent.grantedAt)}
              </span>
            </span>
            <button
              type="button"
              className="button small"
              disabled={busy !== null}
              onClick={() => onRevoke(consent.id)}
            >
              {busy === `revoke:${consent.id}` ? "Mencabut…" : "Cabut"}
            </button>
          </li>
        ))}
      </ul>
      <p className="muted small">
        Setelah dicabut, datamu tidak dipakai menilai pengajuan baru sampai kamu
        setuju lagi.
      </p>
    </>
  );
}

/** Everything about the member that is not the current task, folded away. */
export function MyData({
  koperasiName,
  koperasiId,
  payoutBanks,
  showPayout,
  consents,
  busy,
  run,
}: {
  koperasiName: string;
  koperasiId: string;
  payoutBanks: Array<{ code: string; name: string }>;
  showPayout: boolean;
  consents: ConsentView[];
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  return (
    <details className="my-data">
      <summary>Data saya</summary>
      <p className="muted">Anggota {koperasiName}</p>

      <h2>Data usaha</h2>
      <BusinessLegal koperasiId={koperasiId} busy={busy} run={run} />

      {showPayout ? (
        <>
          <h2>Rekening penerima</h2>
          <PayoutAccount
            koperasiId={koperasiId}
            banks={payoutBanks}
            busy={busy}
            run={run}
          />
        </>
      ) : null}

      {consents.length > 0 ? (
        <>
          <h2>Izin data</h2>
          <ConsentList
            consents={consents}
            busy={busy}
            onRevoke={(id) =>
              run(`revoke:${id}`, async () => {
                await call(`/consents/${id}`, { method: "DELETE" });
              })
            }
          />
        </>
      ) : null}
    </details>
  );
}
