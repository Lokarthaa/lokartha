"use client";

import {
  MIN_PAYOUT,
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
} from "@lokartha/shared";
import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { type Terjemah, useBahasa, useT } from "@/components/d/bahasa";
import {
  type BarisBukti,
  TransaksiBerhasil,
  type WarnaBukti,
} from "@/components/d/berhasil";
import { Ikon, type NamaIkon } from "@/components/d/ikon";
import { KantongDompet, type KartuKantong } from "@/components/d/kantong";
import { keBody } from "@/components/d/ke-body";
import { useIzinSaldo } from "@/components/saldo-wallet-bind";
import type { Bahasa } from "@/lib/bahasa";
import { hashShort, type OnchainTransaction, txUrl } from "@/lib/direct";
import { formatDay, formatRupiah } from "@/lib/loan";
import { useNamaPendek } from "@/lib/nama-pendek";
import { useApi } from "@/lib/use-api";
import { TOPUP, transferTitle, type WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";
import { BayarQris } from "./bayar-qris";
import { ISI_TERAKHIR } from "./isi-saldo";
import {
  type ItemBayar,
  type JenisLembar,
  LembarUang,
  type TujuanTarik,
  tujuanTersimpan,
} from "./lembar-uang";

/** One line of the activity list. */
interface Gerak {
  id: string;
  judul: string;
  status: string;
  masuk: boolean;
  amount: number;
  ikon: NamaIkon;
  createdAt: string;
  /** The chain transaction behind it, when there is one. */
  txHash: string | null;
  /** Where the money went or came from, in words. */
  lewat: string;
  /** Set for a saldo movement of a loan, to find its chain transaction. */
  loanId?: string | null;
  kind: string;
}

/** Entries that are not a transfer of their own, in words. */
function judulEntri(kind: string, amount: number, t: Terjemah): string | null {
  switch (kind) {
    case "fund":
      return t("Mendanai usaha", "Funded a business");
    case "refund":
      return t("Dana kembali", "Refund");
    case "disburse":
      return t("Pinjaman cair", "Loan paid out");
    case "repay":
      return amount > 0
        ? t("Cicilan diterima", "Repayment received")
        : t("Bayar cicilan", "Installment paid");
    case "return":
      return t("Uang dikembalikan", "Money returned");
    default:
      return null;
  }
}

/** Transfers and the other saldo movements, newest first. */
export function daftarGerak(
  wallet: WalletView,
  t: Terjemah,
  bahasa: Bahasa,
): Gerak[] {
  const rows: Gerak[] = wallet.transfers.map((row) => ({
    id: row.id,
    judul: transferTitle(row, bahasa),
    status:
      row.status === "succeeded"
        ? ""
        : row.status === "failed"
          ? t("Gagal", "Failed")
          : t("Menunggu", "Pending"),
    masuk: row.kind === "topup",
    amount: row.amount,
    txHash: row.txHash ?? null,
    kind: row.kind,
    lewat:
      row.bank === "IDRX"
        ? t("Wallet (IDRX)", "Wallet (IDRX)")
        : row.bank === "USDC"
          ? t("Wallet (USDC)", "Wallet (USDC)")
          : row.bank === "QRIS_SIMULASI"
            ? "QRIS"
            : row.kind === "topup"
              ? t("Payment gateway", "Payment gateway")
              : row.bank
                ? `${row.bank}${row.accountLast4 ? ` ·· ${row.accountLast4}` : ""}`
                : t("Rekening bank", "Bank account"),
    ikon:
      row.kind === "topup"
        ? row.forLoan
          ? "kalender"
          : "tambah"
        : row.bank === "QRIS_SIMULASI"
          ? "qris"
          : "bank",
    createdAt: row.createdAt,
  }));
  for (const entry of wallet.entries) {
    const judul = judulEntri(entry.kind, entry.amount, t);
    if (!judul) continue;
    rows.push({
      id: entry.id,
      judul,
      status: "",
      masuk: entry.amount > 0,
      amount: Math.abs(entry.amount),
      txHash: null,
      kind: entry.kind,
      loanId: entry.loanId ?? null,
      lewat: t("Saldo Lokartha", "Lokartha balance"),
      ikon:
        entry.kind === "repay" && entry.amount < 0
          ? "kalender"
          : entry.amount > 0
            ? "unduh"
            : "kirim",
      createdAt: entry.createdAt,
    });
  }
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Saldo shares match custody's chain transaction by loan, amount and time. */
const ENTRI_ONCHAIN: Record<string, OnchainTransaction["kind"]> = {
  fund: "fund",
};
function hashEntri(row: Gerak, onchain: OnchainTransaction[]): string | null {
  const kind = ENTRI_ONCHAIN[row.kind];
  if (!kind || !row.loanId) return null;
  const waktu = Date.parse(row.createdAt);
  return (
    onchain.find(
      (tx) =>
        tx.kind === kind &&
        tx.loanId === row.loanId &&
        tx.amount === row.amount &&
        Math.abs(Date.parse(tx.createdAt) - waktu) < 5_000,
    )?.txHash ?? null
  );
}

/** One activity line opened: what it was, and its proof on the chain. */
function DetailGerak({
  gerak,
  awam,
  onTutup,
}: {
  gerak: Gerak;
  awam: boolean;
  onTutup: () => void;
}) {
  const t = useT();
  const { bahasa } = useBahasa();
  const [disalin, setDisalin] = useState(false);
  const url = txUrl(gerak.txHash);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onTutup();
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [onTutup]);
  const salin = async () => {
    if (!gerak.txHash) return;
    try {
      await navigator.clipboard.writeText(gerak.txHash);
      setDisalin(true);
    } catch {}
  };
  return keBody(
    <div
      className="sh-lapis"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gerak-j"
    >
      <div className="sh-tirai" onClick={onTutup} aria-hidden="true" />
      <div className="sh-panel gerak-panel">
        <div className="sh-grip" aria-hidden="true" />
        <div className="sh-kepala">
          <button
            type="button"
            className="sh-bk"
            onClick={onTutup}
            aria-label={t("Tutup", "Close")}
          >
            <Ikon nama="kembali" />
          </button>
          <h2 id="gerak-j">{t("Rincian transaksi", "Transaction details")}</h2>
          <span style={{ width: 40 }} />
        </div>
        <div className="gerak-atas">
          <span className={gerak.masuk ? "bul masuk" : "bul"}>
            <Ikon nama={gerak.ikon} />
          </span>
          <b>{gerak.judul}</b>
          <span className={gerak.masuk ? "v masuk" : "v keluar"}>
            {`${gerak.masuk ? "+" : "−"}${formatRupiah(gerak.amount)}`}
          </span>
        </div>
        <div className="sh-rinci">
          <div>
            <span>{t("Status", "Status")}</span>
            <span>{gerak.status || t("Berhasil", "Done")}</span>
          </div>
          <div>
            <span>{t("Waktu", "Time")}</span>
            <span>
              {formatDay(gerak.createdAt, bahasa)} ·{" "}
              {jam(gerak.createdAt, bahasa)}
            </span>
          </div>
          <div>
            <span>{t("Lewat", "Via")}</span>
            <span>{gerak.lewat}</span>
          </div>
          <div>
            <span>{t("Kode", "Reference")}</span>
            <span>
              <code>{kodePendek(gerak.id)}</code>
            </span>
          </div>
        </div>
        {url && gerak.txHash ? (
          awam ? (
            <a
              className="gerak-bukti-link"
              href={url}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Ikon nama="tautan" />
              {t("Lihat bukti transaksi", "See the transaction proof")}
            </a>
          ) : (
            <div className="gerak-bukti">
              <span className="kk b redup">
                {t(
                  "Bukti onchain · Base Sepolia",
                  "On-chain proof · Base Sepolia",
                )}
              </span>
              <code className="gerak-hash">{gerak.txHash}</code>
              <div className="gerak-tombol">
                <button type="button" className="sx-btn garis" onClick={salin}>
                  <Ikon nama="tautan" />
                  {disalin
                    ? t("Hash disalin", "Hash copied")
                    : t("Salin hash", "Copy hash")}
                </button>
                <a
                  className="sx-btn utama"
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t("Buka di BaseScan", "Open on BaseScan")}
                  <Ikon nama="kanan" />
                </a>
              </div>
            </div>
          )
        ) : awam ? null : (
          <p className="k redup gerak-catatan">
            {gerak.kind === "topup" || gerak.kind === "withdraw"
              ? gerak.status
                ? t(
                    "Bukti onchain dibuat setelah transaksinya berhasil.",
                    "The on-chain proof is made once this succeeds.",
                  )
                : t(
                    "Bukti onchain sedang dibuat. Biasanya muncul dalam semenit; buka lagi nanti.",
                    "The on-chain proof is being made. It usually shows within a minute; check back soon.",
                  )
              : t(
                  "Belum ada transaksi onchain untuk ini. Kalau pengajuannya tercatat di buku publik, buktinya muncul di sini setelah diproses.",
                  "No on-chain transaction for this yet. If the request is on the public book, its proof shows here once processed.",
                )}
          </p>
        )}
      </div>
    </div>,
  );
}

const jam = (iso: string, bahasa: Bahasa): string =>
  new Date(iso).toLocaleTimeString(bahasa === "en" ? "en-GB" : "id-ID", {
    hour: "2-digit",
    minute: "2-digit",
  });

const kodePendek = (id: string): string =>
  `TRX${id.replace(/-/g, "").slice(0, 8).toUpperCase()}`;

/** The activity as a CSV file, the wallet's statement. */
function unduhMutasi(rows: Gerak[], t: Terjemah): void {
  const kepala = [
    t("Tanggal", "Date"),
    t("Keterangan", "Description"),
    t("Status", "Status"),
    t("Nominal", "Amount"),
    t("Kode", "Reference"),
  ];
  const sel = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const isi = rows.map((r) =>
    [
      r.createdAt,
      r.judul,
      r.status || t("Berhasil", "Done"),
      String(r.masuk ? r.amount : -r.amount),
      kodePendek(r.id),
    ]
      .map(sel)
      .join(","),
  );
  const blob = new Blob([[kepala.map(sel).join(","), ...isi].join("\n")], {
    type: "text/csv",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `mutasi-lokartha-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

interface Rekening {
  bank: string;
  akhir: string;
  pemilik: string;
}

/** The three cards in the wallet pocket, filled with this account's details. */
function kartuDompet(
  t: Terjemah,
  rekening: Rekening | null,
  nama: string,
  idDompet: string,
  ketSaldo?: string,
): [KartuKantong, KartuKantong, KartuKantong] {
  return [
    {
      judul: t("Rekening", "Linked bank"),
      kecil: t("TARIK", "WITHDRAWALS"),
      merek: rekening?.bank ?? "—",
      nomor: rekening
        ? `•••• •••• ${rekening.akhir} · ${rekening.pemilik}`
        : t("Diatur saat pertama tarik", "Set on your first withdrawal"),
      label: rekening
        ? t(
            `Rekening ${rekening.bank} akhiran ${rekening.akhir}`,
            `Linked bank account ${rekening.bank} ending ${rekening.akhir}`,
          )
        : t("Rekening untuk tarik", "Bank account for withdrawals"),
      ket: rekening
        ? t(
            `${rekening.bank} ••••${rekening.akhir} tujuan penarikanmu.`,
            `${rekening.bank} ••••${rekening.akhir} is where withdrawals land.`,
          )
        : t(
            "Pilih rekening tujuan saat pertama kali tarik.",
            "Pick the account on your first withdrawal.",
          ),
    },
    {
      judul: t("QRIS & dompet digital", "QRIS & e-wallet"),
      kecil: t("ISI", "TOP UP"),
      merek: "QRIS",
      nomor: t(
        "Aplikasi bank apa pun · dompet digital apa pun",
        "Any bank app · any e-wallet",
      ),
      label: t("Isi saldo lewat QRIS", "QRIS and e-wallet top up"),
      ket: t(
        "Isi saldo dari aplikasi bank atau dompet digital lewat QRIS.",
        "Top up from any bank app or e-wallet via QRIS.",
      ),
    },
    {
      judul: "Lokartha",
      merek: nama,
      nomor: `${t("ID Dompet", "Balance ID")} •••• ${idDompet}`,
      label: t("Kartu saldo Lokartha", "Lokartha balance card"),
      ket:
        ketSaldo ??
        t(
          "Siap untuk mendanai usaha atau bayar cicilan.",
          "Ready to fund businesses or pay installments.",
        ),
    },
  ];
}

interface Bukti {
  judul: string;
  pesan: string;
  label: string;
  cap: string;
  warna: WarnaBukti;
  jumlah: number;
  nomor?: string;
  rincian: BarisBukti[];
  catatan?: string;
}

/**
 * The wallet, from the design's Wallet frames: the pocket with the balance,
 * four quick actions, the activity with its filter, and a sheet for topping
 * up, withdrawing or paying. Top-ups are paid on the payment gateway's page.
 */
export function WalletPanel({
  wallet,
  busy: _busy,
  run,
  demoTools = false,
  awal = null,
  tarikLabel,
  bayarItems = [],
  ketSaldo,
  awam = false,
}: {
  /** Plain words for a borrower: the proof is a link, never a hash. */
  awam?: boolean;
  /** The sheet open at first: none, so the wallet card leads. */
  awal?: "isi" | "tarik" | null;
  wallet: WalletView | null;
  busy: string | null;
  run: Run;
  /** Test mode: QRIS payments from the saldo can be simulated. */
  demoTools?: boolean;
  tarikLabel?: string;
  /** What the Bayar sheet offers to pay from the saldo. */
  bayarItems?: ItemBayar[];
  /** The line under the balance on the Lokartha card. */
  ketSaldo?: string;
}) {
  const { bahasa } = useBahasa();
  const t = useT();
  const call = useApi();
  const izin = useIzinSaldo();
  /** The saldo wallet's signature, when the saldo is on chain; nothing otherwise. */
  const izinKeluar = async (action: "redeem" | "transfer", amount: number) => {
    const authorization = await izin(action, amount);
    return authorization ? { authorization } : {};
  };
  const { user } = usePrivy();
  const saya = useNamaPendek();
  const nama = saya?.nama || t("Kamu", "You");
  const idDompet = (user?.id ?? "").slice(-4).toUpperCase() || "••••";
  const [lembar, setLembar] = useState<JenisLembar | null>(awal);
  const [qris, setQris] = useState(false);
  const [sembunyi, setSembunyi] = useState(false);
  const [filter, setFilter] = useState<"semua" | "masuk" | "keluar">("semua");
  const [toast, setToast] = useState<string | null>(null);
  const [bukti, setBukti] = useState<Bukti | null>(null);
  const [tujuan, setTujuan] = useState<TujuanTarik | null>(null);
  const [detail, setDetail] = useState<Gerak | null>(null);
  const [onchain, setOnchain] = useState<OnchainTransaction[]>([]);
  const balance = wallet?.balance ?? 0;

  // The chain transactions behind saldo movements (a share custody put in).
  useEffect(() => {
    if (!wallet) return;
    let aktif = true;
    call<OnchainTransaction[]>("/onchain-transactions")
      .then((rows) => {
        if (aktif) setOnchain(rows);
      })
      .catch(() => {});
    return () => {
      aktif = false;
    };
  }, [call, wallet]);

  useEffect(() => setTujuan(tujuanTersimpan()), []);
  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(id);
  }, [toast]);

  // Back from the payment page: once the top-up we sent them to has gone
  // through, show it as done.
  useEffect(() => {
    const id = window.sessionStorage.getItem(ISI_TERAKHIR);
    if (!id || !wallet) return;
    const row = wallet.transfers.find((r) => r.id === id);
    if (!row || row.status === "pending") return;
    window.sessionStorage.removeItem(ISI_TERAKHIR);
    if (row.status !== "succeeded") return;
    setBukti({
      judul: t("Saldo berhasil diisi", "Top-up successful"),
      pesan: t("Saldomu siap dipakai.", "Your balance is ready to use."),
      label: t("Masuk ke saldo", "Added to balance"),
      cap: t("BERHASIL", "SUCCESS"),
      warna: "hijau",
      jumlah: row.amount,
      nomor: row.id,
      rincian: [
        [t("Cara", "Method"), t("Halaman pembayaran", "Payment page")],
        [t("Biaya", "Fee"), "Rp0"],
        [t("Saldo baru", "New balance"), formatRupiah(wallet.balance)],
      ],
      catatan: t(
        "Simpan bukti ini untuk catatanmu.",
        "Keep this receipt for your records.",
      ),
    });
  }, [wallet, t]);

  const unpaid = wallet?.transfers.find(
    (row) => row.status === "pending" && row.paymentUrl,
  );
  const terakhirTarik = wallet?.transfers.find(
    (row) =>
      row.kind === "withdraw" && row.bank && row.bank in PAYOUT_DESTINATIONS,
  );
  const rekening = tujuan
    ? {
        bank: PAYOUT_DESTINATIONS[tujuan.bank].name,
        akhir: tujuan.accountNumber.slice(-4),
        pemilik: tujuan.accountHolder,
      }
    : terakhirTarik
      ? {
          bank: PAYOUT_DESTINATIONS[terakhirTarik.bank as PayoutDestination]
            .name,
          akhir: terakhirTarik.accountLast4?.replace(/\D/g, "") ?? "",
          pemilik: terakhirTarik.accountHolder ?? "",
        }
      : null;

  const kartu = kartuDompet(t, rekening, nama, idDompet, ketSaldo);

  // QRIS leads, as in an e-wallet; then what the page adds (installments,
  // funding), then paying a supplier's account.
  const items: ItemBayar[] = [
    {
      id: "qris",
      judul: t("Scan QRIS", "Scan QRIS"),
      sub: t(
        "Scan QRIS toko, bayar dari saldo",
        "Scan a shop's QRIS, pay from your balance",
      ),
      ikon: "qris",
      warna: "var(--daisy-muda)",
      onPilih: () => {
        setLembar(null);
        setQris(true);
      },
    },
    ...bayarItems.map((it): ItemBayar => {
      const c = it.cicilan;
      if (!c) return it;
      return {
        ...it,
        cicilan: {
          ...c,
          onSaldo: async () => {
            await c.onSaldo();
            setLembar(null);
            setBukti({
              judul: t("Cicilan terbayar", "Installment paid"),
              pesan: t(
                "Dibayar dari saldomu dan langsung diteruskan ke pendana.",
                "Paid from your balance and passed straight to the lenders.",
              ),
              label: t("Dibayar", "Paid"),
              cap: t("LUNAS", "PAID"),
              warna: "hijau",
              jumlah: c.amount,
              rincian: [
                [t("Untuk", "For"), it.judul],
                [
                  t("Dari", "Paid from"),
                  t("Saldo Lokartha", "Lokartha balance"),
                ],
                [t("Biaya", "Fee"), "Rp0"],
              ],
            });
            await run("pay", async () => {});
          },
        },
      };
    }),
    {
      id: "supplier",
      judul: t("Bayar supplier", "Pay a supplier"),
      sub: t(
        "Kirim ke rekening bank atau dompet digital",
        "Send to a bank account or e-wallet",
      ),
      ikon: "kirim",
      warna: "var(--rumput-muda)",
      kirim: true,
    },
  ];

  const gerak = useMemo(
    () =>
      wallet
        ? daftarGerak(wallet, t, bahasa).map((row) =>
            row.txHash ? row : { ...row, txHash: hashEntri(row, onchain) },
          )
        : [],
    [wallet, t, bahasa, onchain],
  );
  const tampil = gerak
    .filter((r) => filter === "semua" || (filter === "masuk") === r.masuk)
    .slice(0, 12);

  const buka = (jenis: JenisLembar) => {
    if (jenis === "isi" && wallet && !wallet.topupAvailable) {
      setToast(t("Isi saldo belum tersedia.", "Top-ups aren't available yet."));
      return;
    }
    setQris(false);
    setLembar(jenis);
  };
  const mutasi = () => {
    if (gerak.length === 0) {
      setToast(t("Belum ada mutasi.", "Nothing to download yet."));
      return;
    }
    unduhMutasi(gerak, t);
    setToast(t("Mutasi diunduh (CSV).", "Statement downloaded (CSV)."));
  };

  return (
    <section className="dompet-baru" aria-label={t("Dompet", "Balance")}>
      {bukti ? (
        <TransaksiBerhasil
          judul={bukti.judul}
          jumlah={bukti.jumlah}
          pesan={bukti.pesan}
          label={bukti.label}
          cap={bukti.cap}
          warna={bukti.warna}
          rincian={bukti.rincian}
          {...(bukti.nomor ? { nomor: bukti.nomor } : {})}
          catatan={bukti.catatan}
          tombol={t("Kembali ke dompet", "Back to balance")}
          onTutup={() => setBukti(null)}
        />
      ) : null}

      {detail ? (
        <DetailGerak
          gerak={detail}
          awam={awam}
          onTutup={() => setDetail(null)}
        />
      ) : null}
      <div className="dompet-wl">
        <KantongDompet
          kartu={kartu}
          saldo={balance}
          sembunyi={sembunyi}
          onSembunyi={() => setSembunyi((v) => !v)}
          onTarik={() => buka("tarik")}
        />
        <div className="dompet-qa">
          <div
            className="qa"
            style={
              items.length
                ? undefined
                : { gridTemplateColumns: "repeat(3,1fr)" }
            }
          >
            <button type="button" className="u" onClick={() => buka("isi")}>
              <span>
                <Ikon nama="tambah" />
              </span>
              {t("Isi saldo", "Top up")}
            </button>
            <button type="button" onClick={() => buka("tarik")}>
              <span>
                <Ikon nama="bank" />
              </span>
              {tarikLabel ?? t("Tarik", "Withdraw")}
            </button>
            {items.length ? (
              <button type="button" onClick={() => buka("bayar")}>
                <span>
                  <Ikon nama="qris" />
                </span>
                {t("Bayar", "Pay")}
              </button>
            ) : null}
            <button type="button" onClick={mutasi}>
              <span>
                <Ikon nama="mutasi" />
              </span>
              {t("Mutasi", "Statement")}
            </button>
          </div>
        </div>
      </div>

      {unpaid ? (
        <div className="info">
          <Ikon nama="info" />
          <p>
            {t(
              <>
                Pembayaran {formatRupiah(unpaid.amount)} belum diselesaikan.{" "}
                <a href={unpaid.paymentUrl as string}>Lanjutkan bayar</a>. Kalau
                sudah bayar, saldo masuk sendiri.
              </>,
              <>
                The {formatRupiah(unpaid.amount)} payment isn't finished.{" "}
                <a href={unpaid.paymentUrl as string}>Continue paying</a>. Once
                you've paid, your balance updates by itself.
              </>,
            )}
          </p>
        </div>
      ) : null}

      {qris ? (
        <BayarQris
          saldo={balance}
          onBatal={() => setQris(false)}
          onBayar={async ({ payload, amount, toko }) => {
            // With demo tools the server takes it off the saldo; without,
            // it is only shown as done and the saldo is left as it was.
            const paid = demoTools
              ? await call<{ id: string }>("/wallet/qris-simulasi", {
                  body: {
                    payload,
                    amount,
                    ...(await izinKeluar("redeem", amount)),
                  },
                })
              : await new Promise<{ id: string }>((selesai) =>
                  window.setTimeout(
                    () => selesai({ id: `SIM${Date.now().toString(36)}` }),
                    1500,
                  ),
                );
            setQris(false);
            setBukti({
              judul: t("Pembayaran QRIS berhasil", "QRIS payment done"),
              pesan: t(
                `Pembayaran ke ${toko.merchantName} selesai.`,
                `Your payment to ${toko.merchantName} is done.`,
              ),
              label: t("Jumlah dibayar", "Amount paid"),
              cap: t("LUNAS", "PAID"),
              warna: "hijau",
              jumlah: amount,
              nomor: paid.id,
              rincian: [
                [
                  t("Ke", "To"),
                  toko.merchantCity
                    ? `${toko.merchantName} · ${toko.merchantCity}`
                    : toko.merchantName,
                ],
                [
                  t("Dari", "Paid from"),
                  t("Saldo Lokartha", "Lokartha balance"),
                ],
                [t("Biaya", "Fee"), "Rp0"],
              ],
            });
            if (demoTools) await run("bayar-qris", async () => {});
          }}
        />
      ) : null}

      <div className="bag hp-saja">
        <h2>{t("Aktivitas", "Activity")}</h2>
        <button type="button" className="link" onClick={mutasi}>
          {t("Mutasi", "Statement")}
        </button>
      </div>
      <div className="kartu p dk-kartu dompet-aktivitas">
        <div className="dk-h dk-saja">
          <h2>{t("Aktivitas", "Activity")}</h2>
          <button
            type="button"
            className="btn btn-k btn-garis"
            onClick={mutasi}
          >
            <Ikon nama="unduh" /> {t("Mutasi", "Statement")}
          </button>
        </div>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would add its own frame */}
        <div
          className="wl-fl"
          role="group"
          aria-label={t("Saring transaksi", "Filter transactions")}
        >
          {(
            [
              ["semua", t("Semua", "All")],
              ["masuk", t("Uang masuk", "Money in")],
              ["keluar", t("Uang keluar", "Money out")],
            ] as const
          ).map(([k, lb]) => (
            <button
              key={k}
              type="button"
              className={filter === k ? "on" : undefined}
              aria-pressed={filter === k}
              onClick={() => setFilter(k)}
            >
              {lb}
            </button>
          ))}
        </div>
        <div style={{ marginTop: 6 }}>
          {tampil.map((x) => {
            const url = txUrl(x.txHash);
            return (
              // biome-ignore lint/a11y/useSemanticElements: holds a link, which a button may not
              <div
                key={x.id}
                role="button"
                tabIndex={0}
                className="tx tx-tombol"
                onClick={() => setDetail(x)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setDetail(x);
                  }
                }}
                aria-label={t(`Rincian ${x.judul}`, `Details of ${x.judul}`)}
              >
                <span className={x.masuk ? "bul masuk" : "bul"}>
                  <Ikon nama={x.ikon} />
                </span>
                <span className="t">
                  <b>{x.judul}</b>
                  <span>
                    {formatDay(x.createdAt, bahasa)}
                    {x.status ? ` · ${x.status}` : ""} ·{" "}
                    {url && x.txHash ? (
                      <a
                        className="tx-hash"
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                      >
                        {awam ? (
                          t("Lihat bukti", "See proof")
                        ) : (
                          <code>{hashShort(x.txHash)}</code>
                        )}{" "}
                        ↗
                      </a>
                    ) : (
                      <code>{kodePendek(x.id)}</code>
                    )}
                  </span>
                </span>
                <span className={x.masuk ? "v masuk" : "v keluar"}>
                  {sembunyi
                    ? "Rp••••"
                    : `${x.masuk ? "+" : "−"}${formatRupiah(x.amount)}`}
                  <span>{jam(x.createdAt, bahasa)}</span>
                </span>
              </div>
            );
          })}
          {tampil.length === 0 ? (
            <p
              className="k redup"
              style={{ textAlign: "center", padding: "16px 0" }}
            >
              {t("Belum ada apa-apa di sini.", "Nothing here yet.")}
            </p>
          ) : null}
        </div>
      </div>
      <div className="info hp-saja">
        <Ikon nama="aman" />
        <span>
          {t(
            "Isi saldo, tarik, dan bayar diproses mitra payment gateway berizin. Lokartha tidak pernah melihat PIN bank atau data kartumu.",
            "Top-ups, withdrawals and payments run through our licensed payment gateway partner. Lokartha never sees your bank PIN or card details.",
          )}
        </span>
      </div>

      {lembar ? (
        <LembarUang
          jenis={lembar}
          saldo={balance}
          nama={nama}
          idDompet={idDompet}
          items={items}
          onTutup={() => setLembar(null)}
          onIsi={async (amount) => {
            const { origin, pathname } = window.location;
            const created = await call<{ id: string; paymentUrl: string }>(
              "/wallet/topups",
              {
                body: {
                  amount,
                  method: "page",
                  returnUrl: `${origin}${pathname}`,
                },
              },
            );
            // Paid on the gateway's page; coming back shows the result.
            window.sessionStorage.setItem(ISI_TERAKHIR, created.id);
            window.location.assign(created.paymentUrl);
          }}
          onKirim={async (amount, ke, catatan) => {
            const sent = await call<{ id: string; status: string }>(
              "/wallet/withdrawals",
              {
                body: {
                  amount,
                  bank: ke.bank,
                  accountNumber: ke.accountNumber,
                  accountHolder: ke.accountHolder,
                  ...(catatan ? { note: catatan } : {}),
                  ...(await izinKeluar("redeem", amount)),
                },
              },
            );
            setLembar(null);
            const selesai = sent.status === "succeeded";
            setBukti({
              judul: selesai
                ? t("Pembayaran berhasil", "Payment successful")
                : t("Pembayaran dikirim", "Payment sent"),
              pesan: selesai
                ? t(
                    `Uangnya sudah masuk ke ${ke.accountHolder}.`,
                    `The money has reached ${ke.accountHolder}.`,
                  )
                : t(
                    `Biasanya sampai ke ${ke.accountHolder} dalam 1 hari kerja.`,
                    `It usually reaches ${ke.accountHolder} within 1 business day.`,
                  ),
              label: t("Dibayar", "Paid"),
              cap: t("TERKIRIM", "SENT"),
              warna: "hijau",
              jumlah: amount,
              nomor: sent.id,
              rincian: [
                [
                  t("Ke", "To"),
                  `${ke.accountHolder} · ${PAYOUT_DESTINATIONS[ke.bank].name} ••••${ke.accountNumber.slice(-4)}`,
                ],
                ...(catatan
                  ? ([[t("Catatan", "Note"), catatan]] as [string, string][])
                  : []),
                [
                  t("Dari", "Paid from"),
                  t("Saldo Lokartha", "Lokartha balance"),
                ],
                [t("Biaya", "Fee"), "Rp0"],
              ],
            });
            await run("kirim", async () => {});
          }}
          onTarik={async (amount, ke) => {
            const sent = await call<{ id: string; status: string }>(
              "/wallet/withdrawals",
              {
                body: {
                  amount,
                  bank: ke.bank,
                  accountNumber: ke.accountNumber,
                  accountHolder: ke.accountHolder,
                  ...(await izinKeluar("redeem", amount)),
                },
              },
            );
            setTujuan(ke);
            setLembar(null);
            const namaBank = PAYOUT_DESTINATIONS[ke.bank].name;
            const selesai = sent.status === "succeeded";
            setBukti({
              judul: selesai
                ? t("Penarikan berhasil", "Withdrawal successful")
                : t("Penarikan dikirim", "Withdrawal sent"),
              pesan: selesai
                ? t(
                    "Uangnya sudah dikirim ke rekeningmu.",
                    "The money has been sent to your account.",
                  )
                : t(
                    "Biasanya masuk ke rekeningmu dalam 1 hari kerja.",
                    "It usually lands in your bank within 1 business day.",
                  ),
              label: t("Ditarik", "Withdrawn"),
              cap: t("TERKIRIM", "SENT"),
              warna: "pink",
              jumlah: amount,
              nomor: sent.id,
              rincian: [
                [
                  t("Ke", "To"),
                  `${namaBank} ••••${ke.accountNumber.slice(-4)} · ${ke.accountHolder}`,
                ],
                [t("Biaya", "Fee"), "Rp0"],
              ],
              catatan: t(
                "Belum masuk dalam 2 hari kerja? Hubungi tim kami.",
                "Didn't arrive in 2 business days? Contact the team.",
              ),
            });
            await run("tarik", async () => {});
          }}
        />
      ) : null}

      {toast
        ? keBody(
            <div className="toast" role="status" style={{ zIndex: 400 }}>
              <Ikon nama="centang" />
              {toast}
            </div>,
          )
        : null}
    </section>
  );
}

/**
 * The wallet page's desktop column, from the design's Desktop · Wallet frame:
 * the linked accounts, the limits and the note on who handles the money.
 */
export function RailDompet() {
  const t = useT();
  const [tujuan, setTujuan] = useState<TujuanTarik | null>(null);
  useEffect(() => setTujuan(tujuanTersimpan()), []);
  return (
    <>
      <div className="dk-kartu" style={{ padding: "12px 20px" }}>
        <div className="dk-h" style={{ paddingTop: 8 }}>
          <h2>{t("Rekening tertaut", "Linked accounts")}</h2>
        </div>
        <div className="li">
          <span className="ico l">
            <Ikon nama="bank" />
          </span>
          <span className="t">
            <b>
              {tujuan
                ? `${PAYOUT_DESTINATIONS[tujuan.bank].name} ••••${tujuan.accountNumber.slice(-4)}`
                : t("Rekening bank", "Bank account")}
            </b>
            <span>
              {tujuan
                ? t(
                    `Tarik · ${tujuan.accountHolder}`,
                    `Withdrawals · ${tujuan.accountHolder}`,
                  )
                : t(
                    "Diatur saat pertama tarik",
                    "Set on your first withdrawal",
                  )}
            </span>
          </span>
          <span className={tujuan ? "chip c-r" : "chip"}>
            {tujuan ? t("Tersimpan", "Saved") : t("Belum", "Not yet")}
          </span>
        </div>
        <div className="li">
          <span className="ico n">
            <Ikon nama="qris" />
          </span>
          <span className="t">
            <b>QRIS</b>
            <span>
              {t("Isi dari aplikasi bank apa pun", "Top up from any bank app")}
            </span>
          </span>
          <span className="chip">{t("Siap", "Ready")}</span>
        </div>
        <div className="li">
          <span className="ico">
            <Ikon nama="dompet" />
          </span>
          <span className="t">
            <b>{t("Dompet digital", "E-wallet")}</b>
            <span>
              {t("Pilih di halaman pembayaran", "Pick it on the payment page")}
            </span>
          </span>
          <span className="chip">{t("Siap", "Ready")}</span>
        </div>
      </div>
      <div className="dk-kartu">
        <b>{t("Batas", "Limits")}</b>
        <div style={{ marginTop: 8 }}>
          <div className="dk-baris">
            <span>{t("Isi per transaksi", "Top up per transaction")}</span>
            <span>{formatRupiah(TOPUP.max)}</span>
          </div>
          <div className="dk-baris">
            <span>{t("Tarik paling sedikit", "Minimum withdrawal")}</span>
            <span>{formatRupiah(MIN_PAYOUT)}</span>
          </div>
          <div className="dk-baris">
            <span>{t("Biaya tarik", "Withdrawal fee")}</span>
            <span>Rp0</span>
          </div>
        </div>
      </div>
      <div className="info">
        <Ikon nama="aman" />
        <span>
          {t(
            "Isi saldo, tarik, dan bayar diproses mitra payment gateway berizin. Lokartha tidak pernah melihat PIN bank atau data kartumu.",
            "Top-ups, withdrawals and payments run through our licensed payment gateway partner. Lokartha never sees your bank PIN or card details.",
          )}
        </span>
      </div>
    </>
  );
}

/**
 * The small wallet pocket on the lender's Home (and its desktop column),
 * from the design's Lender home frames: balance, top up, open the wallet.
 */
export function KantongMini({ saldo }: { saldo: number }) {
  const t = useT();
  const { user } = usePrivy();
  const saya = useNamaPendek();
  const [sembunyi, setSembunyi] = useState(false);
  const [tujuan, setTujuan] = useState<TujuanTarik | null>(null);
  useEffect(() => setTujuan(tujuanTersimpan()), []);
  const rekening = tujuan
    ? {
        bank: PAYOUT_DESTINATIONS[tujuan.bank].name,
        akhir: tujuan.accountNumber.slice(-4),
        pemilik: tujuan.accountHolder,
      }
    : null;
  return (
    <KantongDompet
      mini
      kartu={kartuDompet(
        t,
        rekening,
        saya?.nama || t("Kamu", "You"),
        (user?.id ?? "").slice(-4).toUpperCase() || "••••",
        t("Siap untuk mendanai usaha.", "Ready to fund businesses."),
      )}
      saldo={saldo}
      sembunyi={sembunyi}
      onSembunyi={() => setSembunyi((v) => !v)}
      aksi={
        <>
          <Link
            className="wl-kaca bulat"
            href="/saldo"
            aria-label={t("Isi saldo", "Top up")}
            title={t("Isi saldo", "Top up")}
          >
            <Ikon nama="tambah" />
          </Link>
          <Link
            className="wl-kaca bulat"
            href="/saldo"
            aria-label={t("Buka dompet", "Open wallet")}
            title={t("Buka dompet", "Open wallet")}
          >
            <Ikon nama="dompet" />
          </Link>
        </>
      }
    />
  );
}
