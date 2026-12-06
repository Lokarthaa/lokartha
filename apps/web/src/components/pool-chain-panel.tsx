"use client";

import { usePrivy, useSignTypedData } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { errorMessage } from "@/lib/api";
import { useApi } from "@/lib/use-api";

interface Slot {
  key: string;
  role: string;
  signed: boolean;
  typedData:
    | Parameters<ReturnType<typeof useSignTypedData>["signTypedData"]>[0]
    | null;
}

interface PoolChainView {
  enabled: boolean;
  state?: string;
  next?: string | null;
  blocker?: string | null;
  problem?: string | null;
  canRetry?: boolean;
  notes?: { code: string; amount?: number }[];
  onchain?: { totalDue: number; mirroredPaid: number } | null;
  request?: { id: string; kind: string; slots: Slot[] } | null;
}

const STATE: Record<string, string> = {
  waiting_ledger: "Menunggu keputusan di sistem.",
  unsupported: "Pinjaman ini tidak bisa disalin ke pool.",
  needs_signature: "Menunggu tanda tangan.",
  collecting: "Tanda tangan sedang dikumpulkan.",
  processing: "Sedang dikirim ke chain.",
  active: "Aktif di pool.",
  repaid: "Lunas di pool.",
  defaulted: "Macet di pool, menunggu penghapusan.",
  written_off: "Dihapusbukukan di pool.",
  error: "Chain menolak atau gagal.",
};
const NEXT: Record<string, string> = {
  approve: "Setujui di pool",
  restructure: "Salin jadwal ulang ke pool",
  default: "Catat gagal bayar di pool",
};
const ROLE: Record<string, string> = {
  koperasi_officer: "petugas",
  koperasi_manager: "manajer",
};
const BLOCKER: Record<string, string> = {
  BULLET_NOT_SUPPORTED:
    "Pool hanya mengenal cicilan mingguan untuk pinjaman mikro.",
  OUT_OF_CONTRACT_RANGE:
    "Pokok atau tenor di luar batas kontrak (Rp2-25 juta, 2-12 minggu).",
  POOL_NOT_READY: "Pool koperasi belum siap.",
  REJECTED_NOT_MIRRORED: "Pengajuan ditolak, tidak ada yang disalin.",
  DEFAULTED_BEFORE_MIRROR: "Macet sebelum sempat disalin ke pool.",
};
const NOTE: Record<string, string> = {
  RESTRUCTURE_NOT_EXPRESSIBLE:
    "Jadwal ulang ini tidak bisa dinyatakan di kontrak (tenor di luar 2-12 minggu atau sekali bayar).",
  WAIVER_NOT_EXPRESSIBLE:
    "Kontrak tidak punya keringanan cicilan; hanya jadwal baru yang disalin.",
  SCHEDULE_DIFFERS:
    "Jadwal di pool dihitung kontrak sendiri dan bisa beda dari pembukuan.",
  CHAIN_STILL_OWED: "Pool masih mencatat sisa tagihan (Rp, karena pembulatan).",
  PAID_ABOVE_CHAIN: "Pembayaran di atas tagihan pool tidak dikirim (Rp).",
};

/**
 * What the koperasi staff see of a loan's copy on its pool (POOL_ONCHAIN), and
 * where they sign it. Renders nothing while the feature is off.
 */
export function PoolChainPanel({ loanId }: { loanId: string }) {
  const call = useApi();
  const { user } = usePrivy();
  const { signTypedData } = useSignTypedData();
  const [view, setView] = useState<PoolChainView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/loans/${loanId}/pool-chain`;

  const load = useCallback(async () => {
    setView(await call<PoolChainView>(base));
  }, [call, base]);

  useEffect(() => {
    load().catch((cause) => setError(errorMessage(cause)));
  }, [load]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const sign = async (request: NonNullable<PoolChainView["request"]>) => {
    const signer = user?.wallet?.address;
    const signatures: { slot: string; signature: string }[] = [];
    for (const slot of request.slots) {
      if (slot.signed || !slot.typedData) continue;
      const { signature } = await signTypedData(slot.typedData, {
        ...(signer ? { address: signer } : {}),
        uiOptions: {
          title: "Setujui pinjaman di pool",
          description: `Tanda tangan sebagai ${ROLE[slot.role] ?? slot.role}. Gratis, tanpa transaksi.`,
          buttonText: "Tanda tangani",
        },
      });
      signatures.push({ slot: slot.key, signature });
    }
    if (signatures.length === 0) return;
    await call(`${base}/signatures`, {
      body: { requestId: request.id, signatures },
    });
  };

  if (!view?.enabled) {
    return error ? <p className="notice error">{error}</p> : null;
  }
  const request = view.request;
  const mine = request?.slots.filter((slot) => !slot.signed && slot.typedData);

  return (
    <section className="panel wide" aria-labelledby="pool-chain">
      <h2 id="pool-chain">Salinan di pool (chain)</h2>
      <p>
        <strong>{STATE[view.state ?? ""] ?? view.state}</strong>
        {view.onchain
          ? ` Tagihan di kontrak Rp${view.onchain.totalDue.toLocaleString("id-ID")}, tercatat dibayar Rp${view.onchain.mirroredPaid.toLocaleString("id-ID")}.`
          : null}
      </p>
      {view.blocker ? (
        <p className="muted">{BLOCKER[view.blocker] ?? view.blocker}</p>
      ) : null}
      {view.problem ? (
        <p className="notice error" role="alert">
          Ditolak chain: {view.problem}. Pembukuan tidak berubah.
        </p>
      ) : null}
      {(view.notes ?? []).map((note) => (
        <p className="muted" key={note.code}>
          {NOTE[note.code] ?? note.code}
          {note.amount ? ` Rp${note.amount.toLocaleString("id-ID")}.` : ""}
        </p>
      ))}
      {request ? (
        <ul>
          {request.slots.map((slot) => (
            <li key={slot.key}>
              {ROLE[slot.role] ?? slot.role}: {slot.signed ? "sudah" : "belum"}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="actions">
        {!request && view.next && !view.canRetry ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => call(`${base}/prepare`, { body: {} }))}
          >
            {NEXT[view.next] ?? "Siapkan"}
          </button>
        ) : null}
        {request && mine && mine.length > 0 ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => sign(request))}
          >
            Tanda tangani
          </button>
        ) : null}
        {view.canRetry ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => call(`${base}/retry`, { body: {} }))}
          >
            Coba lagi
          </button>
        ) : null}
      </div>
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
