"use client";

import {
  PAYOUT_DESTINATION_CODES,
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
  payoutLimit,
  validPayoutNumber,
} from "@lokartha/shared";
import Link from "next/link";
import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Ikon, type NamaIkon } from "@/components/d/ikon";
import { keBody } from "@/components/d/ke-body";
import { errorMessage } from "@/lib/api";
import { formatRupiah } from "@/lib/loan";
import { TOPUP } from "@/lib/wallet";

export type JenisLembar = "isi" | "tarik" | "bayar";

/** Where a withdrawal goes, remembered on this device after the first one. */
export interface TujuanTarik {
  bank: PayoutDestination;
  accountNumber: string;
  accountHolder: string;
}

const KUNCI_TUJUAN = "lokartha-rekening-tarik";

export function tujuanTersimpan(): TujuanTarik | null {
  try {
    const isi = JSON.parse(
      window.localStorage.getItem(KUNCI_TUJUAN) ?? "null",
    ) as TujuanTarik | null;
    return isi && isi.bank in PAYOUT_DESTINATIONS ? isi : null;
  } catch {
    return null;
  }
}

function simpanTujuan(tujuan: TujuanTarik): void {
  try {
    window.localStorage.setItem(KUNCI_TUJUAN, JSON.stringify(tujuan));
  } catch {
    // Private mode: asked again next time.
  }
}

/** Something to pay from the saldo, listed on the Bayar sheet. */
export interface ItemBayar {
  id: string;
  judul: string;
  sub: string;
  ikon: NamaIkon;
  warna: string;
  /** A fixed amount shown on the right. */
  nominal?: number;
  href?: string;
  onPilih?: () => void;
  /** Shown but not usable yet; `sub` says why. */
  mati?: boolean;
  /** Pays someone's bank account or e-wallet from the saldo (a supplier). */
  kirim?: boolean;
  /** An installment: paid from the saldo, or on the payment gateway's page. */
  cicilan?: {
    amount: number;
    onSaldo: () => Promise<void>;
    /** Opens the payment page; does not come back on success. */
    onHalaman: () => Promise<void>;
  };
}

const SEKALI_TAHAN = 900;

/**
 * The money sheet from the design's Wallet frames: a card saying where the
 * money goes, the amount typed on a number pad, a bar against the limit,
 * quick amounts, and a button held down to confirm. Top-ups then open the
 * payment page; withdrawals are sent from here.
 */
export function LembarUang({
  jenis,
  saldo,
  nama,
  idDompet,
  items = [],
  onTutup,
  onIsi,
  onTarik,
  onKirim,
}: {
  jenis: JenisLembar;
  saldo: number;
  nama: string;
  /** The last digits shown as the wallet's number. */
  idDompet: string;
  items?: ItemBayar[];
  onTutup: () => void;
  /** Opens the payment page for this amount; does not come back on success. */
  onIsi: (amount: number) => Promise<void>;
  onTarik: (amount: number, tujuan: TujuanTarik) => Promise<void>;
  /** Pays a supplier's account from the saldo. */
  onKirim?: (
    amount: number,
    tujuan: TujuanTarik,
    catatan: string,
  ) => Promise<void>;
}) {
  const t = useT();
  const { bahasa } = useBahasa();
  const [tujuan, setTujuan] = useState<TujuanTarik | null>(null);
  /** What was picked on the Bayar list. */
  const [item, setItem] = useState<ItemBayar | null>(null);
  const [cara, setCara] = useState<"saldo" | "halaman">("saldo");
  const [catatan, setCatatan] = useState("");
  const [langkah, setLangkah] = useState<
    "pilih" | "tujuan" | "jumlah" | "proses"
  >(jenis === "bayar" ? "pilih" : "jumlah");
  const [amt, setAmt] = useState(
    jenis === "isi" ? "500000" : jenis === "tarik" ? String(saldo) : "",
  );
  const [tahan, setTahan] = useState(false);
  const [goyang, setGoyang] = useState(false);
  const [gagal, setGagal] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const tahanId = useRef(0);
  const turun = useRef(0);

  useEffect(() => {
    if (jenis !== "tarik") return;
    const ada = tujuanTersimpan();
    setTujuan(ada);
    if (!ada) setLangkah("tujuan");
  }, [jenis]);
  useEffect(() => {
    const id = window.setTimeout(
      () => panel.current?.focus({ preventScroll: true }),
      80,
    );
    return () => {
      window.clearTimeout(id);
      window.clearTimeout(tahanId.current);
    };
  }, []);

  /** What this sheet is doing now; Bayar turns into one of these once picked. */
  const mode: "isi" | "tarik" | "kirim" | "cicilan" | "bayar" =
    jenis !== "bayar"
      ? jenis
      : item?.cicilan
        ? "cicilan"
        : item?.kirim
          ? "kirim"
          : "bayar";
  const keluar = mode === "tarik" || mode === "kirim";
  const pilihItem = (it: ItemBayar) => {
    if (it.mati) return;
    if (it.kirim) {
      setItem(it);
      setTujuan(null);
      setAmt("");
      setCatatan("");
      setGagal(null);
      setLangkah("tujuan");
      return;
    }
    if (it.cicilan) {
      setItem(it);
      setAmt(String(it.cicilan.amount));
      setCara(saldo >= it.cicilan.amount ? "saldo" : "halaman");
      setGagal(null);
      setLangkah("jumlah");
      return;
    }
    it.onPilih?.();
  };
  const keDaftar = () => {
    setItem(null);
    setGagal(null);
    setLangkah("pilih");
  };
  const n = Number(amt || 0);
  const batasBank = tujuan ? payoutLimit(tujuan.bank, n) : null;
  const cek = (): string => {
    if (!n) return t("Isi nominal.", "Enter an amount.");
    if (jenis === "isi") {
      if (n < TOPUP.min)
        return t(
          `Isi saldo paling sedikit ${formatRupiah(TOPUP.min)}.`,
          `The minimum top-up is ${formatRupiah(TOPUP.min)}.`,
        );
      if (n > TOPUP.max)
        return t(
          `Paling banyak ${formatRupiah(TOPUP.max)} sekali isi.`,
          `The most you can top up at once is ${formatRupiah(TOPUP.max)}.`,
        );
    }
    if (mode === "cicilan") {
      if (cara === "saldo" && n > saldo)
        return t(
          "Saldo belum cukup. Pilih bayar lewat bank, QRIS, atau dompet digital.",
          "Your balance isn't enough. Pay by bank, QRIS, or e-wallet instead.",
        );
    }
    if (keluar) {
      if (batasBank && "min" in batasBank)
        return t(
          `Paling sedikit ${formatRupiah(batasBank.min)}.`,
          `The minimum is ${formatRupiah(batasBank.min)}.`,
        );
      if (batasBank && "max" in batasBank)
        return t(
          `Ke ${PAYOUT_DESTINATIONS[tujuan?.bank ?? "BCA"].name} paling banyak ${formatRupiah(batasBank.max)}.`,
          `At most ${formatRupiah(batasBank.max)} to ${PAYOUT_DESTINATIONS[tujuan?.bank ?? "BCA"].name}.`,
        );
      if (n > saldo)
        return t(
          `Lebih dari saldomu (${formatRupiah(saldo)}).`,
          `That's more than your balance (${formatRupiah(saldo)}).`,
        );
    }
    return "";
  };
  const salah = cek();

  const tekan = (d: string) => {
    if (langkah !== "jumlah" || mode === "cicilan") return;
    let a = amt;
    if (d === "del") a = a.slice(0, -1);
    else if (d === "000") a = a ? `${a}000` : "";
    else a += d;
    a = a.replace(/^0+/, "");
    if (a.length > 9) return;
    setAmt(a);
    setGagal(null);
  };

  const tolak = () => {
    setGoyang(true);
    window.setTimeout(() => setGoyang(false), 450);
  };

  const konfirmasi = async () => {
    if (salah) return tolak();
    setLangkah("proses");
    setGagal(null);
    try {
      if (mode === "isi") await onIsi(n);
      else if (mode === "tarik" && tujuan) await onTarik(n, tujuan);
      else if (mode === "kirim" && tujuan && onKirim)
        await onKirim(n, tujuan, catatan.trim());
      else if (mode === "cicilan" && item?.cicilan)
        await (cara === "saldo"
          ? item.cicilan.onSaldo()
          : item.cicilan.onHalaman());
    } catch (cause) {
      setGagal(
        bahasa === "en" ? errorMessage(cause, "en") : errorMessage(cause),
      );
      setLangkah("jumlah");
    }
  };

  const mulaiTahan = (e: PointerEvent<HTMLButtonElement>) => {
    turun.current = Date.now();
    if (salah) return tolak();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Older browsers: the hold still works while the pointer stays on it.
    }
    setTahan(true);
    window.clearTimeout(tahanId.current);
    tahanId.current = window.setTimeout(() => {
      setTahan(false);
      void konfirmasi();
    }, SEKALI_TAHAN);
  };
  const lepas = () => {
    if (!tahan) return;
    window.clearTimeout(tahanId.current);
    setTahan(false);
    setGagal(
      t(
        "Tahan terus sampai tombolnya penuh.",
        "Keep holding until the button fills up.",
      ),
    );
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") return onTutup();
    if (langkah !== "jumlah") return;
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    if (/^[0-9]$/.test(e.key)) tekan(e.key);
    else if (e.key === "Backspace") tekan("del");
  };

  const judul = {
    isi: t("Isi saldo", "Top up"),
    tarik: t("Tarik", "Withdraw"),
    bayar: t("Bayar", "Pay"),
    kirim: t("Bayar supplier", "Pay a supplier"),
    cicilan: t("Bayar cicilan", "Pay an installment"),
  }[mode];
  const bisaKembali =
    (langkah === "tujuan" && tujuan) ||
    (jenis === "bayar" && langkah !== "pilih" && langkah !== "proses");
  const kembali =
    langkah === "tujuan" && tujuan
      ? () => setLangkah("jumlah")
      : jenis === "bayar" && langkah !== "pilih"
        ? keDaftar
        : () => onTutup();
  const batas =
    mode === "isi"
      ? TOPUP.max
      : mode === "cicilan"
        ? n
        : Math.min(
            saldo,
            tujuan
              ? ((PAYOUT_DESTINATIONS[tujuan.bank] as { max?: number }).max ??
                  saldo)
              : saldo,
          );
  const persen = Math.max(0, Math.min(100, batas ? (n / batas) * 100 : 0));
  const cepat: [string, number][] = keluar
    ? [
        ["Rp100rb", 100_000],
        ["Rp250rb", 250_000],
        ["Rp500rb", 500_000],
        [t("Semua", "All"), saldo],
      ]
    : [
        ["Rp100rb", 100_000],
        ["Rp250rb", 250_000],
        ["Rp500rb", 500_000],
        ["Rp1jt", 1_000_000],
      ];
  const pesan =
    gagal ??
    (salah && n
      ? salah
      : mode === "isi"
        ? t(
            "Bayar di halaman pembayaran; saldo masuk otomatis.",
            "Pay on the payment page; your balance updates itself.",
          )
        : mode === "cicilan"
          ? cara === "saldo"
            ? t(
                "Langsung lunas dari saldomu, tanpa biaya.",
                "Paid at once from your balance, no fee.",
              )
            : t(
                "Kamu pilih QRIS, transfer bank, atau dompet digital di halaman pembayaran.",
                "Choose QRIS, bank transfer, or e-wallet on the payment page.",
              )
          : t(
              "Biasanya masuk dalam 1 hari kerja.",
              "Usually lands within 1 business day.",
            ));
  const pesanSalah = Boolean(gagal) || Boolean(salah && n);
  const kata =
    mode === "tarik"
      ? t("tarik", "withdraw")
      : mode === "isi"
        ? t("isi", "top up")
        : t("bayar", "pay");

  let dari: ReactNode = null;
  if (mode === "isi")
    dari = (
      <Dari
        kelas="sh-dari"
        ikon="dompet"
        kecil={t("Isi ke", "Top up to")}
        nama={t("Dompet Lokartha", "Lokartha balance")}
        sub={`${nama} · ID •••• ${idDompet}`}
        kanan={formatRupiah(saldo)}
      />
    );
  if (mode === "cicilan" && item)
    dari = (
      <Dari
        kelas="sh-dari ungu"
        ikon={item.ikon}
        kecil={t("Membayar", "Paying")}
        nama={item.judul}
        sub={item.sub}
        kanan={formatRupiah(saldo)}
      />
    );
  if (keluar && tujuan)
    dari = (
      <Dari
        kelas="sh-dari hijau"
        ikon="bank"
        kecil={
          mode === "kirim"
            ? t("Bayar ke", "Pay to")
            : t("Tarik ke", "Withdraw to")
        }
        nama={`${PAYOUT_DESTINATIONS[tujuan.bank].name} •••• ${tujuan.accountNumber.slice(-4)}`}
        sub={tujuan.accountHolder}
        kanan={
          <button
            type="button"
            className="kn"
            style={{ all: "unset", cursor: "pointer" }}
            onClick={() => setLangkah("tujuan")}
          >
            {t("Ganti", "Change")}
          </button>
        }
      />
    );

  return keBody(
    <div
      className="sh-lapis"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sh-j"
    >
      <div className="sh-tirai" onClick={onTutup} aria-hidden="true" />
      {/* biome-ignore lint/a11y/noStaticElementInteractions: typed digits go to the number pad */}
      <div className="sh-panel" tabIndex={-1} ref={panel} onKeyDown={onKey}>
        <div className="sh-grip" aria-hidden="true" />
        <div className="sh-kepala">
          <button
            type="button"
            className="sh-bk"
            onClick={kembali}
            aria-label={
              bisaKembali ? t("Kembali", "Back") : t("Tutup", "Close")
            }
          >
            <Ikon nama="kembali" />
          </button>
          <h2 id="sh-j">{judul}</h2>
          <span style={{ width: 40 }} />
        </div>
        <span className="sh-aman">
          <Ikon nama="gembok" />
          {t(
            "Diproses oleh mitra payment gateway",
            "Processed by our payment gateway partner",
          )}
        </span>

        {langkah === "pilih" ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 10,
              paddingBottom: 24,
            }}
          >
            <p className="k redup" style={{ margin: 0 }}>
              {t(
                "Mau bayar apa dari saldomu?",
                "What do you want to pay from your balance?",
              )}
            </p>
            {items.map((it) => {
              const isi = (
                <>
                  <span className="bul" style={{ background: it.warna }}>
                    <Ikon nama={it.ikon} />
                  </span>
                  <span className="t">
                    <b>{it.judul}</b>
                    <span>{it.sub}</span>
                  </span>
                  {it.nominal !== undefined ? (
                    <span className="n">{formatRupiah(it.nominal)}</span>
                  ) : (
                    <Ikon nama="lanjut" />
                  )}
                </>
              );
              return it.mati ? (
                <div
                  key={it.id}
                  className="sh-pilih"
                  aria-disabled="true"
                  style={{ opacity: 0.55, cursor: "default" }}
                >
                  {isi}
                </div>
              ) : it.href ? (
                <Link
                  key={it.id}
                  href={it.href}
                  className="sh-pilih"
                  onClick={onTutup}
                >
                  {isi}
                </Link>
              ) : (
                <button
                  key={it.id}
                  type="button"
                  className="sh-pilih"
                  onClick={() => pilihItem(it)}
                >
                  {isi}
                </button>
              );
            })}
            <div className="info">
              <Ikon nama="info" />
              <span>
                {t(
                  "Cicilan bisa dibayar dari saldo atau langsung lewat QRIS, transfer bank, dan dompet digital.",
                  "Installments can be paid from your balance or straight by QRIS, bank transfer, or e-wallet.",
                )}
              </span>
            </div>
          </div>
        ) : null}

        {langkah === "tujuan" ? (
          <FormTujuan
            awal={tujuan}
            supplier={mode === "kirim"}
            catatan={catatan}
            onCatatan={setCatatan}
            onSimpan={(baru) => {
              if (mode !== "kirim") simpanTujuan(baru);
              setTujuan(baru);
              setLangkah("jumlah");
            }}
          />
        ) : null}

        {langkah === "jumlah" ? (
          <>
            {dari}
            <div
              className={goyang ? "sh-angka goyang" : "sh-angka"}
              aria-live="polite"
            >
              <span>{formatRupiah(n)}</span>
              {mode === "cicilan" ? null : (
                <i className="sh-caret" aria-hidden="true" />
              )}
            </div>
            <p className={pesanSalah ? "sh-pesan salah" : "sh-pesan"}>
              {pesan}
            </p>
            {mode === "cicilan" ? null : (
              <div className="sh-lim">
                <div className="a">
                  <span>
                    {mode === "isi"
                      ? t(
                          "Batas isi per transaksi",
                          "Top-up limit per transaction",
                        )
                      : mode === "kirim"
                        ? t("Bisa dibayar", "Available to pay")
                        : t("Bisa ditarik", "Available to withdraw")}
                  </span>
                  <span>{formatRupiah(batas)}</span>
                </div>
                <div className="sh-bar">
                  <i style={{ width: `${persen}%` }} />
                  <b style={{ left: `${persen}%` }} />
                </div>
              </div>
            )}
            {mode === "cicilan" ? null : (
              <div className="sh-cepat">
                {cepat.map(([lb, x]) => (
                  <button
                    key={lb}
                    type="button"
                    className={n === x ? "on" : undefined}
                    onClick={() => {
                      setAmt(String(x));
                      setGagal(null);
                    }}
                  >
                    {lb}
                  </button>
                ))}
              </div>
            )}
            {mode === "cicilan" ? (
              <div
                className="sh-met"
                style={{ gridTemplateColumns: "repeat(2,1fr)" }}
              >
                <button
                  type="button"
                  className={cara === "saldo" ? "on" : undefined}
                  aria-pressed={cara === "saldo"}
                  onClick={() => {
                    setCara("saldo");
                    setGagal(null);
                  }}
                >
                  <b>{t("Saldo Lokartha", "Lokartha balance")}</b>
                  {formatRupiah(saldo)}
                </button>
                <button
                  type="button"
                  className={cara === "halaman" ? "on" : undefined}
                  aria-pressed={cara === "halaman"}
                  onClick={() => {
                    setCara("halaman");
                    setGagal(null);
                  }}
                >
                  <b>{t("QRIS / bank / e-wallet", "QRIS / bank / e-wallet")}</b>
                  {t("Lewat halaman pembayaran", "On the payment page")}
                </button>
              </div>
            ) : mode === "isi" ? (
              <div className="sh-met">
                <span>
                  <b>QRIS</b>
                  {t("Scan & bayar", "Scan & pay")}
                </span>
                <span>
                  <b>{t("Virtual account", "Virtual account")}</b>
                  {t("Transfer bank", "Bank transfer")}
                </span>
                <span>
                  <b>{t("Dompet digital", "E-wallet")}</b>
                  {t("Pilih di halaman bayar", "Pick on the pay page")}
                </span>
              </div>
            ) : (
              <div className="sh-rinci">
                <div>
                  <span>{t("Biaya", "Fee")}</span>
                  <span>Rp0</span>
                </div>
                <div>
                  <span>{t("Kamu terima", "You receive")}</span>
                  <span>{formatRupiah(n)}</span>
                </div>
              </div>
            )}
            {mode === "cicilan" ? null : (
              <div className="sh-pad">
                {[
                  "1",
                  "2",
                  "3",
                  "4",
                  "5",
                  "6",
                  "7",
                  "8",
                  "9",
                  "000",
                  "0",
                  "del",
                ].map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => tekan(k)}
                    aria-label={k === "del" ? t("Hapus", "Delete") : k}
                  >
                    {k === "del" ? <Ikon nama="kembali" /> : k}
                  </button>
                ))}
              </div>
            )}
            <div className="sh-bawah">
              <button
                type="button"
                className={`sh-tahan${tahan ? " on" : ""}${salah ? " mati" : ""}`}
                onPointerDown={mulaiTahan}
                onPointerUp={lepas}
                onPointerLeave={lepas}
                onPointerCancel={lepas}
                onContextMenu={(e) => e.preventDefault()}
                onClick={(e) => {
                  // A pointer press is the hold above; Enter or Space confirm at once.
                  if (e.detail > 0 && Date.now() - turun.current < 3000) return;
                  void konfirmasi();
                }}
              >
                <span className="sh-isi" aria-hidden="true" />
                <span className="sh-lbl">
                  {tahan
                    ? t(`Tahan terus… ${kata} `, `Keep holding… ${kata} `)
                    : t(`Tahan untuk ${kata} `, `Hold to ${kata} `)}
                  {formatRupiah(n)}
                </span>
              </button>
              <p className="sh-hint">
                {t(
                  "Tekan dan tahan untuk konfirmasi. Pakai keyboard? Tekan Enter.",
                  "Press and hold to confirm. Using a keyboard? Press Enter.",
                )}
              </p>
            </div>
          </>
        ) : null}

        {langkah === "proses" ? (
          <div className="sh-proses" role="status">
            <span className="sh-cincin" aria-hidden="true" />
            <b style={{ fontSize: 18 }}>
              {mode === "isi" || (mode === "cicilan" && cara === "halaman")
                ? t("Menyiapkan pembayaran", "Setting up your payment")
                : mode === "cicilan"
                  ? t("Membayar dari saldomu", "Paying from your balance")
                  : mode === "kirim"
                    ? t("Mengirim ke supplier", "Sending to the supplier")
                    : t("Mengirim ke rekeningmu", "Sending to your bank")}
            </b>
            <div className="sh-langkah">
              <div>
                <span>
                  <Ikon nama="centang" />
                </span>
                {t(
                  "Permintaan dikirim ke payment gateway",
                  "Request sent to payment gateway",
                )}
              </div>
              <div>
                <span>
                  <Ikon nama="centang" />
                </span>
                {mode === "isi" || (mode === "cicilan" && cara === "halaman")
                  ? t("Halaman pembayaran dibuat", "Payment page created")
                  : mode === "cicilan"
                    ? t("Pembayaran dicocokkan", "Payment matched")
                    : t("Transfer dibuat", "Transfer created")}
              </div>
              <div>
                <span>
                  <Ikon nama="centang" />
                </span>
                {mode === "isi" || (mode === "cicilan" && cara === "halaman")
                  ? t("Membuka halaman pembayaran", "Opening the payment page")
                  : t("Memperbarui saldomu", "Updating your balance")}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>,
  );
}

function Dari({
  kelas,
  ikon,
  kecil,
  nama,
  sub,
  kanan,
}: {
  kelas: string;
  ikon: NamaIkon;
  kecil: string;
  nama: string;
  sub: string;
  kanan: ReactNode;
}) {
  return (
    <div className={kelas}>
      <span className="ava">
        <Ikon nama={ikon} />
      </span>
      <span className="t">
        <small>{kecil}</small>
        <b>{nama}</b>
        <span>{sub}</span>
      </span>
      <span className="kn">{kanan}</span>
    </div>
  );
}

const GRUP = [
  { label: { id: "Bank", en: "Banks" }, wallet: false },
  { label: { id: "Dompet digital", en: "E-wallets" }, wallet: true },
];

/** The account a withdrawal goes to, asked once and remembered. */
function FormTujuan({
  awal,
  onSimpan,
  supplier = false,
  catatan = "",
  onCatatan,
}: {
  awal: TujuanTarik | null;
  onSimpan: (tujuan: TujuanTarik) => void;
  /** Paying someone else: not remembered, and a note goes with it. */
  supplier?: boolean;
  catatan?: string;
  onCatatan?: (catatan: string) => void;
}) {
  const t = useT();
  const [bank, setBank] = useState<PayoutDestination>(awal?.bank ?? "BCA");
  const [nomor, setNomor] = useState(awal?.accountNumber ?? "");
  const [pemilik, setPemilik] = useState(awal?.accountHolder ?? "");
  const bersih = nomor.replace(/[\s-]/g, "");
  const keDompet = PAYOUT_DESTINATIONS[bank].wallet;
  const sah = validPayoutNumber(bank, bersih) && pemilik.trim() !== "";
  return (
    <form
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 12,
        paddingBottom: 24,
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (sah)
          onSimpan({
            bank,
            accountNumber: bersih,
            accountHolder: pemilik.trim(),
          });
      }}
    >
      <p className="k redup" style={{ margin: 0 }}>
        {supplier
          ? t(
              "Bayar supplier atau siapa saja ke rekening bank atau dompet digitalnya, dari saldomu.",
              "Pay a supplier or anyone to their bank account or e-wallet, from your balance.",
            )
          : t(
              "Ke rekening mana uangnya dikirim? Kami ingat untuk penarikan berikutnya.",
              "Which account should it go to? We'll remember it for next time.",
            )}
      </p>
      <div>
        <label className="lbl" htmlFor="tarik-bank">
          {t("Tujuan", "Send to")}
        </label>
        <select
          id="tarik-bank"
          className="inp"
          value={bank}
          onChange={(e) => setBank(e.target.value as PayoutDestination)}
        >
          {GRUP.map((g) => (
            <optgroup key={g.label.id} label={t(g.label)}>
              {PAYOUT_DESTINATION_CODES.filter(
                (code) => PAYOUT_DESTINATIONS[code].wallet === g.wallet,
              ).map((code) => (
                <option key={code} value={code}>
                  {PAYOUT_DESTINATIONS[code].name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      <div>
        <label className="lbl" htmlFor="tarik-nomor">
          {keDompet
            ? t("Nomor HP", "Phone number")
            : t("Nomor rekening", "Account number")}
        </label>
        <input
          id="tarik-nomor"
          className="inp s"
          inputMode="numeric"
          autoComplete="off"
          value={nomor}
          onChange={(e) => setNomor(e.target.value)}
          placeholder={keDompet ? "081234567890" : "1234567890"}
        />
      </div>
      <div>
        <label className="lbl" htmlFor="tarik-nama">
          {t("Nama pemilik", "Account holder")}
        </label>
        <input
          id="tarik-nama"
          className="inp s"
          maxLength={120}
          value={pemilik}
          onChange={(e) => setPemilik(e.target.value)}
          placeholder={
            supplier
              ? t("Nama toko atau pemilik", "Shop or owner name")
              : t("Nama sesuai KTP", "Name as on your ID")
          }
        />
      </div>
      {supplier ? (
        <div>
          <label className="lbl" htmlFor="tarik-catatan">
            {t("Catatan (boleh kosong)", "Note (optional)")}
          </label>
          <input
            id="tarik-catatan"
            className="inp s"
            maxLength={60}
            value={catatan}
            onChange={(e) => onCatatan?.(e.target.value)}
            placeholder={t(
              "Mis. bahan baku minggu ini",
              "E.g. this week's stock",
            )}
          />
        </div>
      ) : null}
      <button type="submit" className="btn btn-lebar" disabled={!sah}>
        {t("Lanjut", "Continue")}
      </button>
    </form>
  );
}
