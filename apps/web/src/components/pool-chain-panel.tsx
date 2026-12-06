"use client";

import { usePrivy, useSignTypedData } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { type Terjemah, useT } from "@/components/d/bahasa";
import { errorMessage } from "@/lib/api";
import type { Teks } from "@/lib/bahasa";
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

const STATE: Record<string, Teks> = {
  waiting_ledger: {
    id: "Menunggu keputusan di sistem.",
    en: "Waiting for a decision in the system.",
  },
  unsupported: {
    id: "Pinjaman ini tidak bisa disalin ke pool.",
    en: "This loan can't be copied to the pool.",
  },
  needs_signature: {
    id: "Menunggu tanda tangan.",
    en: "Waiting for signatures.",
  },
  collecting: {
    id: "Tanda tangan sedang dikumpulkan.",
    en: "Collecting signatures.",
  },
  processing: {
    id: "Sedang dikirim ke chain.",
    en: "Being sent to the chain.",
  },
  active: { id: "Aktif di pool.", en: "Active in the pool." },
  repaid: { id: "Lunas di pool.", en: "Repaid in the pool." },
  defaulted: {
    id: "Macet di pool, menunggu penghapusan.",
    en: "Defaulted in the pool, waiting for write-off.",
  },
  written_off: {
    id: "Dihapusbukukan di pool.",
    en: "Written off in the pool.",
  },
  error: {
    id: "Chain menolak atau gagal.",
    en: "The chain refused or failed.",
  },
};
const NEXT: Record<string, Teks> = {
  approve: { id: "Setujui di pool", en: "Approve in the pool" },
  restructure: {
    id: "Salin jadwal ulang ke pool",
    en: "Copy the new schedule to the pool",
  },
  default: {
    id: "Catat gagal bayar di pool",
    en: "Record the default in the pool",
  },
};
const ROLE: Record<string, Teks> = {
  koperasi_officer: { id: "petugas", en: "officer" },
  koperasi_manager: { id: "manajer", en: "manager" },
};
const BLOCKER: Record<string, Teks> = {
  BULLET_NOT_SUPPORTED: {
    id: "Pool hanya mengenal cicilan mingguan untuk pinjaman mikro.",
    en: "The pool only supports weekly installments for micro loans.",
  },
  OUT_OF_CONTRACT_RANGE: {
    id: "Pokok atau tenor di luar batas kontrak (Rp2-25 juta, 2-12 minggu).",
    en: "Principal or term is outside the contract's limits (Rp2–25 million, 2–12 weeks).",
  },
  POOL_NOT_READY: {
    id: "Pool koperasi belum siap.",
    en: "The cooperative's pool isn't ready.",
  },
  REJECTED_NOT_MIRRORED: {
    id: "Pengajuan ditolak, tidak ada yang disalin.",
    en: "The application was rejected; nothing was copied.",
  },
  DEFAULTED_BEFORE_MIRROR: {
    id: "Macet sebelum sempat disalin ke pool.",
    en: "Defaulted before it could be copied to the pool.",
  },
};
const NOTE: Record<string, Teks> = {
  RESTRUCTURE_NOT_EXPRESSIBLE: {
    id: "Jadwal ulang ini tidak bisa dinyatakan di kontrak (tenor di luar 2-12 minggu atau sekali bayar).",
    en: "This new schedule can't be expressed in the contract (term outside 2–12 weeks, or a single payment).",
  },
  WAIVER_NOT_EXPRESSIBLE: {
    id: "Kontrak tidak punya keringanan cicilan; hanya jadwal baru yang disalin.",
    en: "The contract has no installment waivers; only the new schedule is copied.",
  },
  SCHEDULE_DIFFERS: {
    id: "Jadwal di pool dihitung kontrak sendiri dan bisa beda dari pembukuan.",
    en: "The pool's schedule is worked out by the contract and may differ from the books.",
  },
  CHAIN_STILL_OWED: {
    id: "Pool masih mencatat sisa tagihan (Rp, karena pembulatan).",
    en: "The pool still shows an amount owed (Rp, from rounding).",
  },
  PAID_ABOVE_CHAIN: {
    id: "Pembayaran di atas tagihan pool tidak dikirim (Rp).",
    en: "Payment above the pool's amount due wasn't sent (Rp).",
  },
};
const kata = (
  peta: Record<string, Teks>,
  kunci: string,
  t: Terjemah,
): string => {
  const isi = peta[kunci];
  return isi ? t(isi) : kunci;
};

/**
 * What the koperasi staff see of a loan's copy on its pool (POOL_ONCHAIN), and
 * where they sign it. Renders nothing while the feature is off.
 */
export function PoolChainPanel({ loanId }: { loanId: string }) {
  const t = useT();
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
          title: t("Setujui pinjaman di pool", "Approve the loan in the pool"),
          description: t(
            `Tanda tangan sebagai ${kata(ROLE, slot.role, t)}. Gratis, tanpa transaksi.`,
            `Signing as ${kata(ROLE, slot.role, t)}. Free, with no transaction.`,
          ),
          buttonText: t("Tanda tangani", "Sign"),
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
      <h2 id="pool-chain">
        {t("Salinan di pool (chain)", "Pool copy (chain)")}
      </h2>
      <p>
        <strong>{kata(STATE, view.state ?? "", t)}</strong>
        {view.onchain
          ? t(
              ` Tagihan di kontrak Rp${view.onchain.totalDue.toLocaleString("id-ID")}, tercatat dibayar Rp${view.onchain.mirroredPaid.toLocaleString("id-ID")}.`,
              ` Due in the contract Rp${view.onchain.totalDue.toLocaleString("id-ID")}, recorded paid Rp${view.onchain.mirroredPaid.toLocaleString("id-ID")}.`,
            )
          : null}
      </p>
      {view.blocker ? (
        <p className="muted">{kata(BLOCKER, view.blocker, t)}</p>
      ) : null}
      {view.problem ? (
        <p className="notice error" role="alert">
          {t(
            `Ditolak chain: ${view.problem}. Pembukuan tidak berubah.`,
            `Refused by the chain: ${view.problem}. The books didn't change.`,
          )}
        </p>
      ) : null}
      {(view.notes ?? []).map((note) => (
        <p className="muted" key={note.code}>
          {kata(NOTE, note.code, t)}
          {note.amount ? ` Rp${note.amount.toLocaleString("id-ID")}.` : ""}
        </p>
      ))}
      {request ? (
        <ul>
          {request.slots.map((slot) => (
            <li key={slot.key}>
              {kata(ROLE, slot.role, t)}:{" "}
              {slot.signed ? t("sudah", "signed") : t("belum", "not yet")}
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
            {NEXT[view.next]
              ? t(NEXT[view.next] as Teks)
              : t("Siapkan", "Prepare")}
          </button>
        ) : null}
        {request && mine && mine.length > 0 ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => sign(request))}
          >
            {t("Tanda tangani", "Sign")}
          </button>
        ) : null}
        {view.canRetry ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => run(() => call(`${base}/retry`, { body: {} }))}
          >
            {t("Coba lagi", "Try again")}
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
