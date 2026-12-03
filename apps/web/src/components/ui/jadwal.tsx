import type { DirectLoan } from "@/lib/direct";
import { formatHari, formatRupiah } from "@/lib/loan";
import { Sekat, type SekatStatus } from "./sekat";

/** How many sekat are open and tidy; the rest stay closed and scroll. */
export const SEKAT_TERBUKA = 3;

/** The state of each installment today: paid, late, the next one, or still ahead. */
export function sekatStatuses(
  installments: DirectLoan["installments"],
  today: string,
): SekatStatus[] {
  const firstOpen = installments.findIndex((row) => row.status !== "paid");
  return installments.map((row, index) => {
    if (row.status === "paid") return "paid";
    if (row.dueDate < today) return "late";
    return index === firstOpen ? "next" : "due";
  });
}

/** A loan's schedule as sekat: the three nearest unpaid ones open. */
export function JadwalSekat({
  installments,
  today,
  sekali = false,
}: {
  installments: DirectLoan["installments"];
  today: string;
  /** An invoice is paid once, so it has no "installment n". */
  sekali?: boolean;
}) {
  const statuses = sekatStatuses(installments, today);
  let opened = 0;
  return (
    <ol
      className={`sekat-list${installments.length > 6 ? " sekat-scroll" : ""}`}
    >
      {installments.map((row, index) => {
        const status = statuses[index] ?? "due";
        const open = status !== "paid" && opened < SEKAT_TERBUKA;
        if (open) opened += 1;
        const amount = row.principal + row.interest;
        return (
          <Sekat
            key={row.seq}
            urut={index}
            tanggal={formatHari(row.dueDate)}
            jumlah={amount}
            status={status}
            terbuka={open}
          >
            <dl className="facts">
              <dt>{sekali ? "Yang dibayar" : `Cicilan ke-${row.seq}`}</dt>
              <dd>{formatRupiah(amount)}</dd>
              <dt>Pokok pinjaman</dt>
              <dd>{formatRupiah(row.principal)}</dd>
              <dt>Biaya pinjam</dt>
              <dd>{formatRupiah(row.interest)}</dd>
              {row.paid > 0 ? (
                <>
                  <dt>Sudah masuk</dt>
                  <dd>{formatRupiah(row.paid)}</dd>
                </>
              ) : null}
            </dl>
          </Sekat>
        );
      })}
    </ol>
  );
}
