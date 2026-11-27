"use client";

import { PERSONA_IDS, type PersonaId } from "@lokartha/shared";
import { PERSONA_LABELS } from "@/lib/applications";
import { StepFrame } from "./step-frame";

export function IdentityScreen({
  status,
  didit,
  persona,
  onPersona,
  busy,
  onDidit,
  onDemo,
  onRefresh,
}: {
  status: string | undefined;
  /** Automatic KTP check is configured; without it only the demo works. */
  didit: boolean;
  persona: PersonaId;
  onPersona: (value: PersonaId) => void;
  busy: string | null;
  onDidit: () => void;
  onDemo: () => void;
  onRefresh: () => void;
}) {
  if (status === "pending") {
    return (
      <StepFrame
        step="identity"
        title="Identitas sedang dicek"
        hint="Selesaikan foto di halaman verifikasi. Hasilnya biasanya keluar dalam satu menit."
      >
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null}
          onClick={onRefresh}
        >
          {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
        </button>
      </StepFrame>
    );
  }

  return (
    <StepFrame
      step="identity"
      title="Cek identitas kamu"
      hint="Siapkan KTP. Kamu akan diminta memotret KTP dan wajah."
    >
      {status === "failed" ? (
        <p className="notice error" role="alert">
          Pengecekan belum berhasil. Coba lagi.
        </p>
      ) : null}
      {didit ? (
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null}
          onClick={onDidit}
        >
          {busy === "didit" ? "Membuka…" : "Foto KTP & wajah"}
        </button>
      ) : null}

      <details className="fold" open={!didit}>
        <summary>Mode demo</summary>
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            onDemo();
          }}
        >
          <label>
            Contoh usaha
            <select
              value={persona}
              onChange={(e) => onPersona(e.target.value as PersonaId)}
            >
              {PERSONA_IDS.map((id) => (
                <option key={id} value={id}>
                  {PERSONA_LABELS[id]}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className={didit ? "button block" : "button primary block"}
            disabled={busy !== null}
          >
            {busy === "kyc" ? "Memeriksa…" : "Pakai data contoh"}
          </button>
          <span className="muted">Tidak perlu KTP asli.</span>
        </form>
      </details>
    </StepFrame>
  );
}
