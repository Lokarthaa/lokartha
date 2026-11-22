import type { LoanView } from "@/lib/api";
import {
  ESCALATION_LABEL,
  EVENT_LABEL,
  formatDateIso,
  loanStatusLabel,
} from "@/lib/labels";
import { formatBps, formatDay, formatRupiah } from "@/lib/loan";

/** Terms, tranches, SFT, schedule and history of one financing. */
export function LoanDetail({ loan }: { loan: LoanView }) {
  const { tranches } = loan;
  return (
    <div className="stack">
      <dl className="facts">
        <dt>Status</dt>
        <dd>
          <strong>{loanStatusLabel(loan.status)}</strong>
          {loan.decisionMode === "auto" && loan.status !== "rejected"
            ? " · disetujui otomatis (Grade A)"
            : ""}
        </dd>
        <dt>Peringkat</dt>
        <dd>
          <span className={`grade grade-${loan.grade}`}>{loan.grade}</span>
        </dd>
        {loan.decisionNote ? (
          <>
            <dt>Catatan keputusan</dt>
            <dd>{loan.decisionNote}</dd>
          </>
        ) : null}
        <dt>Diminta</dt>
        <dd>{formatRupiah(loan.requested)}</dd>
        <dt>Plafon</dt>
        <dd>{formatRupiah(loan.creditLine)}</dd>
        <dt>Pokok pinjaman</dt>
        <dd>
          <strong>{formatRupiah(loan.principal)}</strong>
        </dd>
        <dt>Bunga</dt>
        <dd>{formatBps(loan.aprBps)} / tahun</dd>
        <dt>Tenor</dt>
        <dd>
          {loan.tenorDays} hari ·{" "}
          {loan.repayment === "weekly"
            ? "cicilan mingguan"
            : "lunas di akhir termin"}
        </dd>
        {loan.status === "active" ? (
          <>
            <dt>Sisa tagihan</dt>
            <dd>
              <strong>{formatRupiah(loan.outstanding)}</strong>
            </dd>
            <dt>Keterlambatan</dt>
            <dd className={loan.daysPastDue > 0 ? "error" : undefined}>
              {loan.daysPastDue} hari · {ESCALATION_LABEL[loan.escalationLevel]}
            </dd>
          </>
        ) : null}
      </dl>

      <section>
        <h3>Struktur pendanaan (tranche)</h3>
        <dl className="facts">
          <dt>Junior · koperasi</dt>
          <dd>
            {formatRupiah(tranches.junior)} ({formatBps(tranches.juniorBps)}) ·
            penyerap kerugian pertama
          </dd>
          <dt>Senior · Senior Pool</dt>
          <dd>
            {formatRupiah(tranches.senior)} · imbal hasil tetap{" "}
            {formatBps(tranches.seniorRateBps)}
          </dd>
          <dt>Hak Senior</dt>
          <dd>
            {formatRupiah(tranches.seniorPaid)} dari{" "}
            {formatRupiah(tranches.seniorOwed)} sudah dibayar
          </dd>
          <dt>Diterima Junior</dt>
          <dd>{formatRupiah(tranches.juniorPaid)}</dd>
        </dl>
      </section>

      {loan.sft ? (
        <section>
          <h3>Token SFT ERC-3525 #{loan.sft.tokenId}</h3>
          <dl className="facts">
            <dt>Jenis</dt>
            <dd>
              {loan.sft.kind === "invoice"
                ? "Faktur / PO"
                : "Arus kas masa depan"}
            </dd>
            <dt>Slot</dt>
            <dd>
              <code>{loan.sft.slot}</code>
            </dd>
            <dt>Value</dt>
            <dd>{formatRupiah(loan.sft.value)}</dd>
            <dt>Alokasi</dt>
            <dd>
              {loan.sft.allocations
                .map(
                  (a) =>
                    `${a.holder === "junior" ? "Junior" : "Senior Pool"} ${formatRupiah(a.value)}`,
                )
                .join(" · ")}
            </dd>
            <dt>Status</dt>
            <dd>{loan.sft.status}</dd>
          </dl>
          <p className="muted">
            Dicatat off-chain; kontrak LokarthaCreditSFT belum dideploy.
          </p>
        </section>
      ) : null}

      {loan.installments.length > 0 ? (
        <section>
          <h3>Jadwal pembayaran</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Jatuh tempo</th>
                  <th>Pokok</th>
                  <th>Bunga</th>
                  <th>Dibayar</th>
                  <th>Status</th>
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
                    <td>{formatDay(row.dueDate)}</td>
                    <td>{formatRupiah(row.principal)}</td>
                    <td>{formatRupiah(row.interest)}</td>
                    <td>{formatRupiah(row.paid)}</td>
                    <td>
                      {row.status === "paid"
                        ? "Lunas"
                        : row.status === "superseded"
                          ? "Diganti"
                          : "Belum"}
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
          <h3>Riwayat</h3>
          <ul className="reasons">
            {loan.events.map((event) => (
              <li key={`${event.kind}-${event.createdAt}`}>
                <strong>{EVENT_LABEL[event.kind] ?? event.kind}</strong> ·{" "}
                {formatDateIso(event.createdAt)}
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
