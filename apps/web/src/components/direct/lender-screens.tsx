"use client";

import Link from "next/link";
import { type ReactNode, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { NumberTicker } from "@/components/hantui/number-ticker";
import { nextInstallment } from "@/lib/borrower";
import {
  contributionProblem,
  type DirectLoan,
  type DirectOverview,
  defaultContribution,
  expectedBack,
  fundedBadge,
  fundedStatus,
  lenderRateBps,
  lendingTotals,
  MIN_CONTRIBUTION,
} from "@/lib/direct";
import { FUNDING_DAYS } from "@/lib/landing";
import { formatBps, formatDay, formatRupiah } from "@/lib/loan";
import { AngkaUtama } from "../ui/angka-utama";
import { BarisPengajuan } from "../ui/baris-pengajuan";
import { MapSekat, skemaOf } from "../ui/map";
import { PernyataanRisiko } from "../ui/pernyataan-risiko";
import { RupiahInput } from "../ui/rupiah-input";
import { HitungMundur, SekatIsian } from "../ui/sekat";

/** One request opened: the map, what comes back, the risk, then the way to fund. */
function RequestDetail({
  loan,
  saldo,
  busy,
  onFund,
  onTopUp,
  verified,
}: {
  loan: DirectLoan;
  saldo: number;
  busy: string | null;
  onFund: (id: string, amount: number) => void;
  onTopUp: () => void;
  /** The lender's identity has been checked. */
  verified: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  // Until the lender types, the field follows the saldo and what is left.
  const [typed, setTyped] = useState<string | null>(null);
  const weeks = Math.round(loan.tenorDays / 7);
  const remaining = Math.max(0, loan.amount - loan.funded);
  const amount =
    typed === null
      ? defaultContribution(remaining, saldo)
      : Number(typed.replace(/\D/g, "")) || 0;
  const problem = contributionProblem(amount, remaining, saldo);
  const valid = problem === null;
  // The saldo cannot cover even the smallest share.
  const broke = saldo < Math.min(MIN_CONTRIBUTION, remaining);
  const share =
    loan.amount > 0 ? Math.round((loan.funded / loan.amount) * 100) : 0;
  return (
    <MapSekat skema={skemaOf(loan.product)} nama={loan.businessName} buka>
      <p className="muted">{loan.purpose}</p>
      <AngkaUtama
        label="Sisa yang perlu didanai"
        angka={formatRupiah(remaining)}
        catatan={`dari ${formatRupiah(loan.amount)}`}
      />
      <SekatIsian persen={share} />
      <p className="muted small">
        Terkumpul {formatRupiah(loan.funded)} dari {formatRupiah(loan.amount)}.
        {loan.fundingEndsAt ? ` Ditutup ${formatDay(loan.fundingEndsAt)}.` : ""}
      </p>
      {loan.fundingEndsAt ? (
        <HitungMundur
          sisaHari={Math.max(
            0,
            Math.ceil(
              (Date.parse(loan.fundingEndsAt) - Date.now()) / 86_400_000,
            ),
          )}
        />
      ) : null}
      <p className="small">
        Pendanaan semua atau tidak sama sekali: kalau dalam {FUNDING_DAYS} hari
        belum penuh, uangmu kembali otomatis.
      </p>
      {loan.invoice ? (
        <>
          <p>
            Kembali ke pendana {formatRupiah(loan.lenderDue)} sekali bayar pada{" "}
            {formatDay(loan.invoice.dueDate)} ({loan.tenorDays} hari), bunga{" "}
            {formatBps(lenderRateBps(loan))} per tahun untuk pendana.
          </p>
          <p className="verified">
            ✓ Faktur {formatRupiah(loan.invoice.amount)} ke{" "}
            {loan.invoice.buyerName}
            <span className="muted">
              {" "}
              · pembeli ini sudah {loan.invoice.buyerPayments}× membayar usaha
              ini
            </span>
          </p>
        </>
      ) : (
        <p>
          Kembali ke pendana {formatRupiah(loan.lenderDue)} dalam {weeks}{" "}
          minggu, bunga {formatBps(lenderRateBps(loan))} per tahun untuk
          pendana.
        </p>
      )}
      {loan.monthlyIncome !== null ? (
        <p className="verified">
          ✓ Uang masuk ± {formatRupiah(loan.monthlyIncome)} per bulan
          <span className="muted"> · dinilai dari mutasi bank 6 bulan</span>
        </p>
      ) : null}
      {!verified ? (
        <button
          type="button"
          className="button primary block"
          onClick={() =>
            document
              .getElementById("identitas")
              ?.scrollIntoView({ behavior: "smooth" })
          }
        >
          Cek identitas dulu
        </button>
      ) : broke ? (
        <button
          type="button"
          className="button primary block"
          onClick={onTopUp}
        >
          Isi saldo dulu
        </button>
      ) : confirming ? (
        <FundConfirm
          amount={amount}
          businessName={loan.businessName}
          busy={busy === `fund:${loan.id}`}
          locked={busy !== null || !valid}
          onConfirm={() => onFund(loan.id, amount)}
          onBack={() => setConfirming(false)}
        />
      ) : (
        <>
          <div className="form">
            <RupiahInput
              label="Nominal pendanaan"
              value={typed ?? String(amount)}
              onChange={setTyped}
              aria-invalid={problem !== null}
            >
              <span className={problem ? "error" : "muted"}>
                {problem === "short_saldo"
                  ? `Saldo kamu ${formatRupiah(saldo)}, kurang dari nominal ini.`
                  : problem === "too_much"
                    ? `Paling banyak ${formatRupiah(remaining)}.`
                    : `Minimal ${formatRupiah(MIN_CONTRIBUTION)}, sisa ${formatRupiah(remaining)}. Bisa patungan dengan pendana lain.`}
              </span>
            </RupiahInput>
          </div>
          {valid ? (
            <p className="serius">
              Kalau lancar, kembali ±{" "}
              {formatRupiah(expectedBack({ ...loan, myShare: amount }))} dalam{" "}
              {loan.invoice ? `${loan.tenorDays} hari` : `${weeks} minggu`}.
              Kalau gagal bayar, uangmu bisa berkurang sampai{" "}
              {formatRupiah(amount)}.
            </p>
          ) : null}
          <PernyataanRisiko />
          <button
            type="button"
            className="button primary block"
            disabled={busy !== null || !valid}
            onClick={() => setConfirming(true)}
          >
            {valid ? `Danai ${formatRupiah(amount)}` : "Danai"}
          </button>
        </>
      )}
    </MapSekat>
  );
}

function FundedRow({ loan }: { loan: DirectLoan }) {
  const back = loan.received;
  const expected = expectedBack(loan);
  const next = nextInstallment(loan.installments);
  const share = expected > 0 ? Math.round((back / expected) * 100) : 0;
  return (
    <li>
      <MapSekat skema={skemaOf(loan.product)} nama={loan.businessName}>
        <div className="funded-head">
          <span className="muted">Porsi kamu {formatRupiah(loan.myShare)}</span>
          <span className={fundedBadge(loan.status, loan.daysLate)}>
            {fundedStatus(loan.status, loan.daysLate)}
          </span>
        </div>
        <SekatIsian persen={share} />
        <p className="muted">
          Sudah kembali {formatRupiah(back)} dari ± {formatRupiah(expected)}{" "}
          (sudah dipotong bagian platform)
          {next && loan.status === "active"
            ? loan.invoice
              ? ` · dibayar sekaligus ${formatDay(next.dueDate)} oleh usaha ini, dari faktur ke ${loan.invoice.buyerName}`
              : ` · cicilan berikutnya ${formatDay(next.dueDate)}`
            : ""}
        </p>
      </MapSekat>
    </li>
  );
}

/** The last step before money moves: what can go wrong, agreed in words. */
export function FundConfirm({
  amount,
  businessName,
  busy,
  locked,
  onConfirm,
  onBack,
}: {
  amount: number;
  businessName: string;
  busy: boolean;
  /** Another action is running, or the amount is no longer valid. */
  locked: boolean;
  onConfirm: () => void;
  onBack: () => void;
}) {
  const [agreed, setAgreed] = useState(false);
  return (
    <div className="confirm">
      <p>
        Danai <strong>{formatRupiah(amount)}</strong> untuk {businessName}?
      </p>
      <PernyataanRisiko />
      <p className="small">Bunga yang tertulis bukan janji.</p>
      <label className="agree">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        <span>Aku paham uangku bisa berkurang.</span>
      </label>
      <div className="actions">
        <button
          type="button"
          className="button primary"
          disabled={locked || !agreed}
          onClick={onConfirm}
        >
          {busy ? "Memproses…" : `Danai ${formatRupiah(amount)}`}
        </button>
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={onBack}
        >
          Batal
        </button>
      </div>
    </div>
  );
}

export function LenderHome({
  overview,
  saldo,
  busy,
  onFund,
  onTopUp,
  verified = true,
  identity,
  bagian = "semua",
  children,
}: {
  overview: DirectOverview;
  saldo: number;
  busy: string | null;
  onFund: (id: string, amount: number) => void;
  onTopUp: () => void;
  /** The lender's identity has been checked. */
  verified?: boolean;
  /** The identity check, shown before the requests while it is not done. */
  identity?: ReactNode;
  /** The saldo box, after the requests it pays for. */
  children?: ReactNode;
  /**
   * Which part of the lender's side: "rak" is what they funded, "jelajah" the
   * requests to fund; "semua" shows both on one page.
   */
  bagian?: "semua" | "rak" | "jelajah";
}) {
  const { lent, back } = lendingTotals(overview.lending);
  const [pickedId, setPickedId] = useState<string | null>(null);
  // On a phone the list and the detail take turns; on a wide screen both show.
  const [view, setView] = useState<"list" | "detail">("list");
  const selected =
    overview.open.find((loan) => loan.id === pickedId) ?? overview.open[0];

  const rak = bagian !== "jelajah";
  const jelajah = bagian !== "rak";

  return (
    <div className="lender">
      {bagian === "rak" ? (
        <>
          <section
            className="kartu p inv plum saldo-pendana"
            aria-label="Saldo"
          >
            <p className="k">Saldo tersedia</p>
            <p className="n saldo-angka">
              <NumberTicker value={saldo} prefix="Rp" trigger="mount" />
            </p>
            <div className="saldo-tombol">
              <Link className="btn btn-putih btn-k" href="/saldo">
                Isi saldo
              </Link>
              <Link className="btn btn-kaca btn-k" href="/saldo">
                Tarik
              </Link>
            </div>
          </section>
          <div className="kisi2">
            <div className="kartu p">
              <p className="kk redup">Sedang dipinjamkan</p>
              <p className="n j4">
                <NumberTicker value={lent} prefix="Rp" trigger="mount" />
              </p>
            </div>
            <div className="kartu p">
              <p className="kk redup">Sudah kembali</p>
              <p className="n j4">
                <NumberTicker value={back} prefix="Rp" trigger="mount" />
              </p>
            </div>
          </div>
          {identity}
          <Link className="kartu p tautan-kartu" href="/lend/jelajah">
            <span className="ico d" aria-hidden="true">
              <Ikon nama="cari" />
            </span>
            <span className="t">
              <b>Cari pengajuan</b>
              <span className="k redup">
                {overview.open.length > 0
                  ? `${overview.open.length} usaha butuh pendana`
                  : "Belum ada pengajuan baru"}
              </span>
            </span>
            <Ikon nama="lanjut" />
          </Link>
        </>
      ) : null}
      {bagian === "semua" ? (
        <section className="task">
          <h1>Danai usaha</h1>
          <p className="muted">
            Pilih pengajuan, isi nominal yang mau kamu danai, lalu terima
            pembayarannya kembali beserta bunga. Beberapa pendana bisa berbagi
            satu pengajuan. Dari bunga peminjam, platform mengambil 1,5% per
            tahun.
          </p>
          {overview.lending.length > 0 ? (
            <AngkaUtama
              label="Porsi kamu yang sedang dipinjamkan"
              angka={formatRupiah(lent)}
              catatan={`Sudah kembali ${formatRupiah(back)}`}
            />
          ) : null}
        </section>
      ) : null}

      {bagian === "rak" ? null : identity}

      {jelajah ? (
        <section aria-labelledby="open-requests">
          <h2 id="open-requests">Butuh pendana</h2>
          {!selected ? (
            <p className="empty">
              Belum ada pengajuan yang bisa didanai. Halaman ini memeriksa
              sendiri tiap beberapa detik.
            </p>
          ) : (
            <div className="split" data-view={view}>
              <div className="split-list">
                <ul className="requests">
                  {overview.open.map((loan) => (
                    <BarisPengajuan
                      key={loan.id}
                      skema={skemaOf(loan.product)}
                      nama={loan.businessName}
                      nominal={formatRupiah(loan.amount)}
                      persen={
                        loan.amount > 0
                          ? Math.round((loan.funded / loan.amount) * 100)
                          : 0
                      }
                      dipilih={loan.id === selected.id}
                      keterangan={loan.purpose}
                    >
                      <button
                        type="button"
                        className="button small"
                        aria-pressed={loan.id === selected.id}
                        onClick={() => {
                          setPickedId(loan.id);
                          setView("detail");
                        }}
                      >
                        Lihat
                      </button>
                    </BarisPengajuan>
                  ))}
                </ul>
              </div>
              <div className="split-detail">
                <button
                  type="button"
                  className="link split-kembali"
                  onClick={() => setView("list")}
                >
                  Kembali ke daftar
                </button>
                <RequestDetail
                  key={selected.id}
                  loan={selected}
                  saldo={saldo}
                  busy={busy}
                  onFund={onFund}
                  onTopUp={onTopUp}
                  verified={verified}
                />
              </div>
            </div>
          )}
        </section>
      ) : null}

      {rak && overview.lending.length > 0 ? (
        <section aria-labelledby="my-funding">
          <h2 id="my-funding">Warung yang kamu danai</h2>
          <ul className="rak">
            {overview.lending.map((loan) => (
              <FundedRow key={loan.id} loan={loan} />
            ))}
          </ul>
        </section>
      ) : null}

      {bagian === "rak" && overview.lending.length === 0 ? (
        <p className="empty">
          Belum ada usaha yang kamu danai. Mulai dari{" "}
          {formatRupiah(MIN_CONTRIBUTION)} di halaman Jelajah.
        </p>
      ) : null}

      {children}
    </div>
  );
}
