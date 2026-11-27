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

const share = (part: number, whole: number): string =>
  whole === 0
    ? "belum ada data"
    : `${Math.round((part / whole) * 100)}% (${part} dari ${whole})`;

/** Measured first; targets come once there is data. */
export function MetricsView({ metrics }: { metrics: Metrics }) {
  const rows: Array<[string, string]> = [
    ["Lolos penilaian", share(metrics.passed, metrics.scored)],
    ["Terisi penuh dalam 7 hari", share(metrics.filledInTime, metrics.listed)],
    ["Gagal bayar", share(metrics.defaulted, metrics.disbursed)],
    ["Lunas tepat waktu", share(metrics.repaidOnTime, metrics.due)],
    [
      "Rata-rata waktu sampai cair",
      metrics.hoursToDisburse === null
        ? "belum ada data"
        : `${metrics.hoursToDisburse} jam`,
    ],
  ];
  return (
    <section className="task">
      <h1>Ukuran kinerja</h1>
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
