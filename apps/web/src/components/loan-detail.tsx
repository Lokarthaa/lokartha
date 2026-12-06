import { useBahasa, useT } from "@/components/d/bahasa";
import type { LoanView } from "@/lib/api";
import type { Teks } from "@/lib/bahasa";
import {
  ESCALATION_LABEL,
  EVENT_LABEL,
  formatDateIso,
  loanStatusLabel,
} from "@/lib/labels";
import { formatBps, formatDay, formatRupiah } from "@/lib/loan";

/** Terms, tranches, SFT, schedule and history of one financing. */
export function LoanDetail({ loan }: { loan: LoanView }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const { tranches } = loan;
  return (
    <div className="stack">
      <dl className="facts">
        <dt>{t("Status", "Status")}</dt>
        <dd>
          <strong>{loanStatusLabel(loan.status, t)}</strong>
          {loan.decisionMode === "auto" && loan.status !== "rejected"
            ? t(
                " · disetujui otomatis (Grade A)",
                " · approved automatically (Grade A)",
              )
            : ""}
        </dd>
        <dt>{t("Peringkat", "Grade")}</dt>
        <dd>
          <span className={`grade grade-${loan.grade}`}>{loan.grade}</span>
        </dd>
        {loan.decisionNote ? (
          <>
            <dt>{t("Catatan keputusan", "Decision notes")}</dt>
            <dd>{loan.decisionNote}</dd>
          </>
        ) : null}
        <dt>{t("Diminta", "Requested")}</dt>
        <dd>{formatRupiah(loan.requested)}</dd>
        <dt>{t("Plafon", "Limit")}</dt>
        <dd>{formatRupiah(loan.creditLine)}</dd>
        <dt>{t("Pokok pinjaman", "Principal")}</dt>
        <dd>
          <strong>{formatRupiah(loan.principal)}</strong>
        </dd>
        <dt>{t("Bunga", "Interest")}</dt>
        <dd>
          {formatBps(loan.aprBps)} / {t("tahun", "year")}
        </dd>
        <dt>{t("Tenor", "Term")}</dt>
        <dd>
          {loan.tenorDays} {t("hari", "days")} ·{" "}
          {loan.repayment === "weekly"
            ? t("cicilan mingguan", "weekly installments")
            : t("lunas di akhir termin", "paid off at the end of the term")}
        </dd>
        {loan.status === "active" ? (
          <>
            <dt>{t("Sisa tagihan", "Outstanding")}</dt>
            <dd>
              <strong>{formatRupiah(loan.outstanding)}</strong>
            </dd>
            <dt>{t("Keterlambatan", "Days late")}</dt>
            <dd className={loan.daysPastDue > 0 ? "error" : undefined}>
              {loan.daysPastDue} {t("hari", "days")} ·{" "}
              {ESCALATION_LABEL[loan.escalationLevel]
                ? t(ESCALATION_LABEL[loan.escalationLevel] as Teks)
                : null}
            </dd>
          </>
        ) : null}
      </dl>

      <section>
        <h3>
          {t("Struktur pendanaan (tranche)", "Funding structure (tranches)")}
        </h3>
        <dl className="facts">
          <dt>{t("Junior · koperasi", "Junior · cooperative")}</dt>
          <dd>
            {formatRupiah(tranches.junior)} ({formatBps(tranches.juniorBps)}) ·{" "}
            {t("penyerap kerugian pertama", "first-loss absorber")}
          </dd>
          <dt>{t("Senior · Senior Pool", "Senior · Senior Pool")}</dt>
          <dd>
            {formatRupiah(tranches.senior)} ·{" "}
            {t("imbal hasil tetap", "fixed yield")}{" "}
            {formatBps(tranches.seniorRateBps)}
          </dd>
          <dt>{t("Hak Senior", "Senior entitlement")}</dt>
          <dd>
            {t(
              `${formatRupiah(tranches.seniorPaid)} dari ${formatRupiah(tranches.seniorOwed)} sudah dibayar`,
              `${formatRupiah(tranches.seniorPaid)} of ${formatRupiah(tranches.seniorOwed)} paid`,
            )}
          </dd>
          <dt>{t("Diterima Junior", "Received by Junior")}</dt>
          <dd>{formatRupiah(tranches.juniorPaid)}</dd>
        </dl>
      </section>

      {loan.sft ? (
        <section>
          <h3>Token SFT ERC-3525 #{loan.sft.tokenId}</h3>
          <dl className="facts">
            <dt>{t("Jenis", "Type")}</dt>
            <dd>
              {loan.sft.kind === "invoice"
                ? t("Faktur / PO", "Invoice / PO")
                : t("Arus kas masa depan", "Future cash flow")}
            </dd>
            <dt>Slot</dt>
            <dd>
              <code>{loan.sft.slot}</code>
            </dd>
            <dt>Value</dt>
            <dd>{formatRupiah(loan.sft.value)}</dd>
            <dt>{t("Alokasi", "Allocation")}</dt>
            <dd>
              {loan.sft.allocations
                .map(
                  (a) =>
                    `${a.holder === "junior" ? "Junior" : "Senior Pool"} ${formatRupiah(a.value)}`,
                )
                .join(" · ")}
            </dd>
            <dt>{t("Status", "Status")}</dt>
            <dd>{loan.sft.status}</dd>
          </dl>
          <p className="muted">
            {t(
              "Dicatat off-chain; kontrak LokarthaCreditSFT belum dideploy.",
              "Recorded off-chain; the LokarthaCreditSFT contract isn't deployed yet.",
            )}
          </p>
        </section>
      ) : null}

      {loan.installments.length > 0 ? (
        <section>
          <h3>{t("Jadwal pembayaran", "Payment schedule")}</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>{t("Jatuh tempo", "Due")}</th>
                  <th>{t("Pokok", "Principal")}</th>
                  <th>{t("Bunga", "Interest")}</th>
                  <th>{t("Dibayar", "Paid")}</th>
                  <th>{t("Status", "Status")}</th>
                </tr>
              </thead>
              <tbody>
                {loan.installments.map((row) => (
                  <tr
                    key={row.seq}
                    className={
                      row.status === "superseded" ? "struck" : undefined
                    }
                  >
                    <td>{row.seq}</td>
                    <td>{formatDay(row.dueDate, bhs)}</td>
                    <td>{formatRupiah(row.principal)}</td>
                    <td>{formatRupiah(row.interest)}</td>
                    <td>{formatRupiah(row.paid)}</td>
                    <td>
                      {row.status === "paid"
                        ? t("Lunas", "Paid")
                        : row.status === "superseded"
                          ? t("Diganti", "Replaced")
                          : t("Belum", "Not yet")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {loan.events.length > 0 ? (
        <section>
          <h3>{t("Riwayat", "History")}</h3>
          <ul className="reasons">
            {loan.events.map((event) => (
              <li key={`${event.kind}-${event.createdAt}`}>
                <strong>
                  {t(
                    EVENT_LABEL[event.kind] ?? {
                      id: event.kind,
                      en: event.kind,
                    },
                  )}
                </strong>{" "}
                · {formatDateIso(event.createdAt)}
                {typeof event.params.amount === "number"
                  ? ` · ${formatRupiah(event.params.amount)}`
                  : ""}
                {typeof event.params.senior === "number" &&
                typeof event.params.junior === "number"
                  ? ` (Senior ${formatRupiah(event.params.senior)}, Junior ${formatRupiah(event.params.junior)})`
                  : ""}
                {event.note ? ` — ${event.note}` : ""}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
