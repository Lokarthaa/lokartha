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
import type { Bahasa } from "@/lib/bahasa";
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
}: {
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
  const balance = wallet?.balance ?? 0;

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
      judul: t("Scan QRIS (simulasi)", "Scan QRIS (simulation)"),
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
    () => (wallet ? daftarGerak(wallet, t, bahasa) : []),
    [wallet, t, bahasa],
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

      <div className="dompet-wl">
        <KantongDompet
          kartu={kartu}
          saldo={balance}
          sembunyi={sembunyi}
          onSembunyi={() => setSembunyi((v) => !v)}
          onIsi={() => buka("isi")}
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
          simulasi
          onBatal={() => setQris(false)}
          onBayar={async ({ payload, amount, toko }) => {
            // With demo tools the server takes it off the saldo; without,
            // it is only shown as done and the saldo is left as it was.
            const paid = demoTools
              ? await call<{ id: string }>("/wallet/qris-simulasi", {
                  body: { payload, amount },
                })
              : await new Promise<{ id: string }>((selesai) =>
                  window.setTimeout(
                    () => selesai({ id: `SIM${Date.now().toString(36)}` }),
                    1500,
                  ),
                );
            setQris(false);
            setBukti({
              judul: t(
                "Pembayaran QRIS berhasil (simulasi)",
                "QRIS payment done (simulation)",
              ),
              pesan: demoTools
                ? t(
                    "Ini simulasi: saldomu berkurang, tapi tidak ada uang yang dikirim ke toko.",
                    "This is a simulation: your balance went down, but no money was sent to the shop.",
                  )
                : t(
                    "Ini simulasi: tidak ada uang yang dikirim ke toko dan saldomu tidak berubah.",
                    "This is a simulation: no money was sent to the shop and your balance is unchanged.",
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
          {tampil.map((x) => (
            <div key={x.id} className="tx">
              <span className={x.masuk ? "bul masuk" : "bul"}>
                <Ikon nama={x.ikon} />
              </span>
              <span className="t">
                <b>{x.judul}</b>
                <span>
                  {formatDay(x.createdAt, bahasa)}
                  {x.status ? ` · ${x.status}` : ""} ·{" "}
                  <code>{kodePendek(x.id)}</code>
                </span>
              </span>
              <span className={x.masuk ? "v masuk" : "v keluar"}>
                {sembunyi
                  ? "Rp••••"
                  : `${x.masuk ? "+" : "−"}${formatRupiah(x.amount)}`}
                <span>{jam(x.createdAt, bahasa)}</span>
              </span>
            </div>
          ))}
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
