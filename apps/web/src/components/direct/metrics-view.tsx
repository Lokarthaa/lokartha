import { type Terjemah, useT } from "@/components/d/bahasa";
/** What `GET /direct-metrics` answers: plain counts (PRD §10). */
export interface Metrics {
  scored: number;
  passed: number;
  listed: number;
  filledInTime: number;
  disbursed: number;
  defaulted: number;
  due: number;
  repaidOnTime: number;
  hoursToDisburse: number | null;
}

const share = (part: number, whole: number, t: Terjemah): string =>
  whole === 0
    ? t("belum ada data", "no data yet")
    : `${Math.round((part / whole) * 100)}% (${part} ${t("dari", "of")} ${whole})`;

/** Measured first; targets come once there is data. */
export function MetricsView({ metrics }: { metrics: Metrics }) {
  const t = useT();
  const rows: Array<[string, string]> = [
    [
      t("Lolos penilaian", "Passed the check"),
      share(metrics.passed, metrics.scored, t),
    ],
    [
      t("Terisi penuh dalam 7 hari", "Fully funded within 7 days"),
      share(metrics.filledInTime, metrics.listed, t),
    ],
    [t("Macet", "Defaulted"), share(metrics.defaulted, metrics.disbursed, t)],
    [
      t("Lunas tepat waktu", "Paid off on time"),
      share(metrics.repaidOnTime, metrics.due, t),
    ],
    [
      t("Rata-rata waktu sampai cair", "Average time to payout"),
      metrics.hoursToDisburse === null
        ? t("belum ada data", "no data yet")
        : t(
            `${metrics.hoursToDisburse} jam`,
            `${metrics.hoursToDisburse} hours`,
          ),
    ],
  ];
  return (
    <section className="task">
      <h2>{t("Ukuran kinerja", "Performance")}</h2>
      <dl className="facts">
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
