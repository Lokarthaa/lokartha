"use client";

import { useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Layar } from "@/components/d/layar";
import type { LenderMandate, LenderMatch, MandateLimits } from "@/lib/direct";
import { formatBps, formatRupiah } from "@/lib/loan";

/** The platform's part of every rate (PLATFORM_FEE_BPS). */
const FEE_BPS = 150;
const JT = 1_000_000;
const GRADES = ["A", "B", "C"] as const;
type Grade = (typeof GRADES)[number];

const GRADE_KATA: Record<Grade, { id: string; en: string }> = {
  A: { id: "risiko paling rendah", en: "lowest risk" },
  B: { id: "risiko sedang", en: "medium risk" },
  C: { id: "risiko lebih tinggi", en: "higher risk" },
};

/** Shortest and longest terms to offer, in days; `null` is "any". */
const PALING_SINGKAT = [14, 30, 90, 180] as const;
const PALING_LAMA = [90, 180, 365, null] as const;

function lamaKata(days: number): { id: string; en: string } {
  if (days % 30 === 0 && days >= 30) {
    const bulan = days / 30;
    return {
      id: `${bulan} bulan`,
      en: `${bulan} month${bulan === 1 ? "" : "s"}`,
    };
  }
  const minggu = Math.round(days / 7);
  return {
    id: `${minggu} minggu`,
    en: `${minggu} week${minggu === 1 ? "" : "s"}`,
  };
}

const rupiahDari = (teks: string): number =>
  Number(teks.replace(/\D/g, "")) || 0;

export interface MandatIsian {
  minAprBps: number;
  grades: Grade[];
  maxPerLoan: number;
  minTenorDays: number;
  maxTenorDays: number;
  allocation: number;
  mode: "auto" | "manual";
  active: boolean;
  accepted: true;
}

/**
 * What a lender agrees to once: the lowest rate, which businesses, how much
 * and how. Requests that fit are matched to them from then on.
 */
export function MandatForm({
  awal,
  limits,
  saldoOnchain,
  busy,
  error,
  onSimpan,
  onBatal,
  onLewati,
}: {
  awal: LenderMandate | null;
  limits: MandateLimits;
  /** Auto mode then asks for one signature: the permission up to the allocation. */
  saldoOnchain: boolean;
  busy: string | null;
  error?: string | null;
  onSimpan: (isian: MandatIsian) => void;
  /** Back to the dashboard, without saving (editing). */
  onBatal?: () => void;
  /** Skip for now and pick requests by hand (first time). */
  onLewati?: () => void;
}) {
  const t = useT();
  const [bungaTeks, setBungaTeks] = useState(
    String((awal?.minAprBps ?? 900) / 100),
  );
  const bunga = Math.round(Number(bungaTeks.replace(",", ".")) * 100);
  const bungaOk =
    Number.isFinite(bunga) &&
    bunga >= limits.minAprBps.min &&
    bunga <= limits.minAprBps.max;
  const [grades, setGrades] = useState<Grade[]>(
    (awal?.grades.filter((g): g is Grade =>
      (GRADES as readonly string[]).includes(g),
    ) as Grade[]) ?? ["A", "B"],
  );
  const [perUsaha, setPerUsaha] = useState(awal?.maxPerLoan ?? 5 * JT);
  const [alokasi, setAlokasi] = useState(awal?.allocation ?? 20 * JT);
  const [singkat, setSingkat] = useState(
    Math.max(awal?.minTenorDays ?? 14, limits.tenorDays.min),
  );
  const [lama, setLama] = useState<number | null>(
    awal && awal.maxTenorDays < limits.tenorDays.max ? awal.maxTenorDays : null,
  );
  const [mode, setMode] = useState<"auto" | "manual">(awal?.mode ?? "auto");
  const [setuju, setSetuju] = useState(false);
  const lamaHari = lama ?? limits.tenorDays.max;
  const terpakai = awal?.used ?? 0;
  const salah = [
    bungaOk
      ? null
      : t(
          `Bunga minimal antara ${formatBps(limits.minAprBps.min)} dan ${formatBps(limits.minAprBps.max)}.`,
          `The minimum rate must be between ${formatBps(limits.minAprBps.min)} and ${formatBps(limits.minAprBps.max)}.`,
        ),
    grades.length > 0
      ? null
      : t("Pilih minimal satu peringkat.", "Pick at least one rating."),
    perUsaha >= limits.minShare
      ? null
      : t(
          `Per usaha minimal ${formatRupiah(limits.minShare)}.`,
          `At least ${formatRupiah(limits.minShare)} per business.`,
        ),
    alokasi >= perUsaha && alokasi > terpakai
      ? null
      : t(
          "Total dana harus lebih dari batas per usaha dan dari yang sudah terpakai.",
          "The total must be at least the cap per business, and above what is already used.",
        ),
    singkat <= lamaHari
      ? null
      : t(
          "Lama paling singkat tidak boleh lebih dari yang paling lama.",
          "The shortest term can't be longer than the longest.",
        ),
  ].filter((item): item is string => item !== null);
  const bisa = salah.length === 0 && setuju;

  return (
    <Layar
      peran="pendana"
      judul={
        awal
          ? t("Ubah cara mendanai", "Change how you fund")
          : t("Atur cara kamu mendanai", "Set how you fund")
      }
      sub={t(
        "Isi sekali. Pengajuan yang cocok langsung kami cocokkan denganmu, tanpa perlu memilih satu per satu.",
        "Fill this in once. Applications that fit are matched to you, without picking them one by one.",
      )}
      {...(onBatal ? { onKembali: onBatal } : {})}
      aksi={
        <>
          {salah.length > 0 ? (
            <p className="kk redup" role="status">
              {salah[0]}
            </p>
          ) : null}
          {error ? (
            <p className="notice error" role="alert">
              {error}
            </p>
          ) : null}
          <button
            type="submit"
            form="form-mandat"
            className="button primary btn btn-lebar"
            disabled={busy !== null || !bisa}
          >
            {busy === "mandat"
              ? t("Menyimpan…", "Saving…")
              : awal
                ? t("Simpan perubahan", "Save changes")
                : t("Simpan dan mulai", "Save and start")}
          </button>
          {onLewati ? (
            <button
              type="button"
              className="button btn btn-garis btn-lebar"
              disabled={busy !== null}
              onClick={onLewati}
            >
              {t("Nanti saja, aku pilih sendiri", "Later, I'll pick myself")}
            </button>
          ) : null}
        </>
      }
    >
      <form
        id="form-mandat"
        className="isi-tumpuk mandat-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!bisa) return;
          onSimpan({
            minAprBps: bunga,
            grades,
            maxPerLoan: perUsaha,
            minTenorDays: singkat,
            maxTenorDays: lamaHari,
            allocation: alokasi,
            mode,
            active: awal?.active ?? true,
            accepted: true,
          });
        }}
      >
        <div className="kartu p isi-tumpuk rapat">
          <fieldset className="kelompok">
            <legend className="lbl">
              {t("Bunga minimal yang kamu mau", "The lowest rate you accept")}
            </legend>
            <div className="isian-satuan">
              <input
                className="inp"
                inputMode="decimal"
                aria-label={t("Bunga minimal", "Lowest rate")}
                aria-invalid={!bungaOk}
                value={bungaTeks}
                onChange={(e) =>
                  setBungaTeks(
                    e.target.value.replace(/[^\d.,]/g, "").slice(0, 5),
                  )
                }
              />
              <span>{t("% per tahun", "% a year")}</span>
            </div>
            <div className="chip-baris cepat">
              {[800, 900, 1_000, 1_200].map((bps) => (
                <button
                  key={bps}
                  type="button"
                  className={bunga === bps ? "chip on" : "chip"}
                  aria-pressed={bunga === bps}
                  onClick={() => setBungaTeks(String(bps / 100))}
                >
                  {formatBps(bps)}
                </button>
              ))}
            </div>
            {bungaOk ? (
              <p className="bantu">
                {t(
                  `Kamu terima paling sedikit ${formatBps(bunga - FEE_BPS)} per tahun, setelah biaya layanan ${formatBps(FEE_BPS)}. Kalau dicocokkan bersama pendana lain yang minta lebih tinggi, kamu ikut dapat bunga yang lebih tinggi itu.`,
                  `You receive at least ${formatBps(bunga - FEE_BPS)} a year, after the ${formatBps(FEE_BPS)} service fee. If you're matched with lenders who ask more, you get that higher rate too.`,
                )}
              </p>
            ) : null}
          </fieldset>
        </div>

        <div className="kartu p isi-tumpuk rapat">
          <fieldset className="kelompok">
            <legend className="lbl">
              {t("Usaha dengan peringkat", "Businesses rated")}
            </legend>
            <div className="chip-baris cepat">
              {GRADES.map((grade) => {
                const on = grades.includes(grade);
                return (
                  <button
                    key={grade}
                    type="button"
                    className={on ? "chip on" : "chip"}
                    aria-pressed={on}
                    onClick={() =>
                      setGrades((now) =>
                        on ? now.filter((g) => g !== grade) : [...now, grade],
                      )
                    }
                  >
                    {grade} · {t(GRADE_KATA[grade])}
                  </button>
                );
              })}
            </div>
          </fieldset>
          <fieldset className="kelompok">
            <legend className="lbl">{t("Lama pinjaman", "Loan term")}</legend>
            <div className="isian-satuan">
              <span>{t("Dari", "From")}</span>
              <select
                className="inp"
                aria-label={t("Paling singkat", "Shortest")}
                value={singkat}
                onChange={(e) => setSingkat(Number(e.target.value))}
              >
                {PALING_SINGKAT.map((days) => (
                  <option key={days} value={days}>
                    {t(lamaKata(days))}
                  </option>
                ))}
              </select>
              <span>{t("sampai", "to")}</span>
              <select
                className="inp"
                aria-label={t("Paling lama", "Longest")}
                value={lama ?? "semua"}
                onChange={(e) =>
                  setLama(
                    e.target.value === "semua" ? null : Number(e.target.value),
                  )
                }
              >
                {PALING_LAMA.map((days) => (
                  <option key={days ?? "semua"} value={days ?? "semua"}>
                    {days === null
                      ? t("berapa saja", "any length")
                      : t(lamaKata(days))}
                  </option>
                ))}
              </select>
            </div>
          </fieldset>
        </div>

        <div className="kartu p isi-tumpuk rapat">
          <div>
            <label className="lbl" htmlFor="per-usaha">
              {t("Paling banyak per usaha", "At most per business")}
            </label>
            <input
              id="per-usaha"
              className="inp s"
              inputMode="numeric"
              value={formatRupiah(perUsaha)}
              onChange={(e) => setPerUsaha(rupiahDari(e.target.value))}
            />
            <div className="chip-baris cepat">
              {[2 * JT, 5 * JT, 10 * JT, 20 * JT].map((v) => (
                <button
                  key={v}
                  type="button"
                  className={perUsaha === v ? "chip on" : "chip"}
                  aria-pressed={perUsaha === v}
                  onClick={() => setPerUsaha(v)}
                >
                  {t(`${v / JT} juta`, `Rp${v / JT}M`)}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="lbl" htmlFor="alokasi">
              {t("Total dana untuk dicocokkan", "Total to be matched")}
            </label>
            <input
              id="alokasi"
              className="inp s"
              inputMode="numeric"
              value={formatRupiah(alokasi)}
              onChange={(e) => setAlokasi(rupiahDari(e.target.value))}
            />
            <div className="chip-baris cepat">
              {[10 * JT, 20 * JT, 50 * JT, 100 * JT].map((v) => (
                <button
                  key={v}
                  type="button"
                  className={alokasi === v ? "chip on" : "chip"}
                  aria-pressed={alokasi === v}
                  onClick={() => setAlokasi(v)}
                >
                  {t(`${v / JT} juta`, `Rp${v / JT}M`)}
                </button>
              ))}
            </div>
            <p className="bantu">
              {terpakai > 0
                ? t(
                    `Sudah terpakai ${formatRupiah(terpakai)}. Platform tidak pernah memakai lebih dari angka ini.`,
                    `${formatRupiah(terpakai)} is already used. The platform never uses more than this.`,
                  )
                : t(
                    "Platform tidak pernah memakai lebih dari angka ini. Dana diambil dari saldomu saat dicocokkan.",
                    "The platform never uses more than this. Money is taken from your balance when a match is made.",
                  )}
            </p>
          </div>
        </div>

        <div className="kartu p isi-tumpuk rapat">
          <fieldset className="kelompok sumber-dana">
            <legend className="lbl">
              {t("Kalau ada yang cocok", "When something fits")}
            </legend>
            <label className="sumber-opsi">
              <input
                type="radio"
                name="mode"
                checked={mode === "auto"}
                onChange={() => setMode("auto")}
              />
              <span>
                <b>{t("Danai otomatis", "Fund automatically")}</b>
                <span className="kk redup">
                  {" "}
                  {saldoOnchain
                    ? t(
                        `Langsung didanai sesuai aturan ini. Kamu tanda tangan sekali untuk izin sampai ${formatRupiah(Math.max(0, alokasi - terpakai))}.`,
                        `Funded at once within these rules. You sign once to allow up to ${formatRupiah(Math.max(0, alokasi - terpakai))}.`,
                      )
                    : t(
                        "Langsung didanai sesuai aturan ini, tanpa ditanya lagi.",
                        "Funded at once within these rules, without asking again.",
                      )}
                </span>
              </span>
            </label>
            <label className="sumber-opsi">
              <input
                type="radio"
                name="mode"
                checked={mode === "manual"}
                onChange={() => setMode("manual")}
              />
              <span>
                <b>{t("Tanya aku dulu", "Ask me first")}</b>
                <span className="kk redup">
                  {" "}
                  {t(
                    `Kamu punya ${limits.approvalHours} jam untuk setuju. Lewat dari itu, tawarannya pindah ke pendana lain.`,
                    `You have ${limits.approvalHours} hours to agree. After that, the offer goes to another lender.`,
                  )}
                </span>
              </span>
            </label>
          </fieldset>
        </div>

        <label className="cek">
          <input
            type="checkbox"
            checked={setuju}
            onChange={(event) => setSetuju(event.target.checked)}
          />
          {t(
            "Aku paham bunga ini batas minimal, bukan bunga tetap. Aku setuju didanai dengan bunga yang sama dengan pendana lain di pengajuan itu, dan paham uangku bisa tidak kembali utuh.",
            "I understand this rate is a minimum, not a fixed rate. I agree to fund at the same rate as the other lenders in that application, and that my money may not come back in full.",
          )}
        </label>
      </form>
    </Layar>
  );
}

const STATUS: Record<
  LenderMatch["status"],
  { id: string; en: string; kelas: string }
> = {
  pending: { id: "Menunggu jawabanmu", en: "Waiting for you", kelas: "c-d" },
  funding: { id: "Sedang dikirim", en: "On its way", kelas: "c-l" },
  funded: { id: "Didanai", en: "Funded", kelas: "c-r" },
  declined: { id: "Kamu tolak", en: "You declined", kelas: "" },
  expired: { id: "Lewat waktu", en: "Expired", kelas: "" },
  failed: { id: "Saldo tidak cukup", en: "Not enough balance", kelas: "" },
  void: { id: "Pengajuan ditutup", en: "Application closed", kelas: "" },
};

function sisaJam(iso: string, nowMs: number): number {
  return Math.max(0, Math.ceil((Date.parse(iso) - nowMs) / 3_600_000));
}

/** The mandate in force and what it matched, on the lender's dashboard. */
export function MandatPanel({
  mandat,
  matches,
  busy,
  onUbah,
  onJeda,
  onDanai,
  onTolak,
  onAtur,
}: {
  mandat: LenderMandate | null;
  matches: LenderMatch[];
  busy: string | null;
  onUbah: () => void;
  onJeda: (active: boolean) => void;
  onDanai: (match: LenderMatch) => void;
  onTolak: (match: LenderMatch) => void;
  /** No mandate yet: open the form. */
  onAtur: () => void;
}) {
  const t = useT();
  const nowMs = Date.now();
  if (!mandat) {
    return (
      <section className="kartu p isi-tumpuk rapat mandat-panel">
        <h2 className="b">{t("Pencocokan otomatis", "Automatic matching")}</h2>
        <p className="k redup">
          {t(
            "Atur bunga minimal dan usaha yang kamu mau. Pengajuan yang cocok datang sendiri.",
            "Set your lowest rate and the businesses you want. Applications that fit come to you.",
          )}
        </p>
        <button
          type="button"
          className="button primary btn"
          onClick={onAtur}
          disabled={busy !== null}
        >
          {t("Atur sekarang", "Set it up")}
        </button>
      </section>
    );
  }
  const persen = Math.min(
    100,
    Math.round((mandat.used / Math.max(1, mandat.allocation)) * 100),
  );
  const menunggu = matches.filter((m) => m.status === "pending");
  const lainnya = matches.filter((m) => m.status !== "pending").slice(0, 6);
  return (
    <section
      className="kartu p isi-tumpuk rapat mandat-panel"
      aria-labelledby="mandat-judul"
    >
      <div className="mandat-kepala">
        <h2 id="mandat-judul" className="b">
          {t("Cara kamu mendanai", "How you fund")}
        </h2>
        <span className={mandat.active ? "chip c-r" : "chip"}>
          {mandat.active
            ? mandat.mode === "auto"
              ? t("Otomatis", "Automatic")
              : t("Tanya dulu", "Ask first")
            : t("Dijeda", "Paused")}
        </span>
      </div>
      <dl className="perkiraan-rinci mandat-rinci">
        <div>
          <dt>{t("Bunga minimal", "Lowest rate")}</dt>
          <dd>
            {formatBps(mandat.minAprBps)}{" "}
            <span className="kk redup">
              ({t("kamu terima", "you get")} {formatBps(mandat.minNetBps)})
            </span>
          </dd>
        </div>
        <div>
          <dt>{t("Peringkat", "Ratings")}</dt>
          <dd>{mandat.grades.join(", ")}</dd>
        </div>
        <div>
          <dt>{t("Per usaha", "Per business")}</dt>
          <dd>{formatRupiah(mandat.maxPerLoan)}</dd>
        </div>
        <div>
          <dt>{t("Terpakai", "Used")}</dt>
          <dd>
            {formatRupiah(mandat.used)} / {formatRupiah(mandat.allocation)}
          </dd>
        </div>
      </dl>
      <div
        className="mandat-bar"
        role="progressbar"
        aria-valuenow={persen}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={t("Dana terpakai", "Funds used")}
      >
        <span style={{ width: `${persen}%` }} />
      </div>
      {mandat.mode === "auto" && mandat.permit === "pending" ? (
        <p className="kk redup">
          {t(
            "Izin danamu sedang dicatat. Pencocokan otomatis mulai sebentar lagi.",
            "Your permission is being recorded. Automatic matching starts shortly.",
          )}
        </p>
      ) : null}
      {mandat.mode === "auto" && mandat.permit === "failed" ? (
        <p className="notice error">
          {t(
            "Izin danamu gagal dicatat. Simpan ulang caramu mendanai.",
            "Your permission couldn't be recorded. Save your settings again.",
          )}
        </p>
      ) : null}
      <div className="chip-baris">
        <button
          type="button"
          className="button btn btn-garis"
          onClick={onUbah}
          disabled={busy !== null}
        >
          {t("Ubah", "Change")}
        </button>
        <button
          type="button"
          className="button btn btn-garis"
          onClick={() => onJeda(!mandat.active)}
          disabled={busy !== null}
        >
          {mandat.active ? t("Jeda", "Pause") : t("Lanjutkan", "Resume")}
        </button>
      </div>

      {menunggu.length > 0 ? (
        <div className="isi-tumpuk rapat">
          <h3 className="b">{t("Minta persetujuanmu", "Needs your yes")}</h3>
          {menunggu.map((m) => (
            <div key={m.id} className="kartu p isi-tumpuk rapat mandat-cocok">
              <p className="b">{m.businessName}</p>
              <p className="k">
                {formatRupiah(m.amount)} · {formatBps(m.aprBps)}{" "}
                <span className="kk redup">
                  ({t("kamu terima", "you get")} {formatBps(m.netBps)})
                </span>
                {m.grade ? ` · ${t("peringkat", "rating")} ${m.grade}` : ""}
              </p>
              {m.expiresAt ? (
                <p className="kk redup">
                  {t(
                    `Sisa ${sisaJam(m.expiresAt, nowMs)} jam untuk menjawab.`,
                    `${sisaJam(m.expiresAt, nowMs)} hours left to answer.`,
                  )}
                </p>
              ) : null}
              <div className="chip-baris">
                <button
                  type="button"
                  className="button primary btn"
                  disabled={busy !== null}
                  onClick={() => onDanai(m)}
                >
                  {busy === `cocok:${m.id}`
                    ? t("Mengirim…", "Sending…")
                    : t("Setuju, danai", "Agree and fund")}
                </button>
                <button
                  type="button"
                  className="button btn btn-garis"
                  disabled={busy !== null}
                  onClick={() => onTolak(m)}
                >
                  {t("Tolak", "Decline")}
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="isi-tumpuk rapat">
        <h3 className="b">{t("Hasil pencocokan", "Matches")}</h3>
        {lainnya.length === 0 && menunggu.length === 0 ? (
          <p className="k redup">
            {mandat.active
              ? t(
                  "Belum ada pengajuan yang cocok. Kami kabari begitu ada.",
                  "No application fits yet. We'll show it here as soon as one does.",
                )
              : t(
                  "Pencocokan dijeda. Pengajuan baru tidak dicocokkan denganmu.",
                  "Matching is paused. New applications aren't matched to you.",
                )}
          </p>
        ) : (
          <ul className="mandat-daftar">
            {lainnya.map((m) => (
              <li key={m.id}>
                <span>
                  <b>{m.businessName}</b>
                  <span className="kk redup">
                    {" "}
                    {formatRupiah(m.amount)} · {formatBps(m.aprBps)}
                  </span>
                </span>
                <span className={`chip ${STATUS[m.status].kelas}`}>
                  {t(STATUS[m.status])}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
