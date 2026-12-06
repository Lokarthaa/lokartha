import { useBahasa, useT } from "@/components/d/bahasa";
import { formatBps } from "@/lib/loan";
import {
  CHECK_LABEL,
  type PublicPool,
  type PublicPools,
  REASON_TEXT,
  rupiahExact,
  STATUS_LABEL,
  waktuWib,
} from "@/lib/transparency";

function Address({ value, url }: { value: string; url: string | null }) {
  const code = <code style={{ overflowWrap: "anywhere" }}>{value}</code>;
  return url ? (
    <a className="link" href={url} target="_blank" rel="noreferrer">
      {code}
    </a>
  ) : (
    code
  );
}

function Facts({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="facts">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function LastCheck({ pool }: { pool: PublicPool }) {
  const t = useT();
  const { bahasa: bhs } = useBahasa();
  const last = pool.reconciliation;
  if (!pool.pool) {
    return (
      <p>
        {t(
          <>
            <strong>Belum punya pool</strong>, jadi tidak ada yang dicocokkan.
          </>,
          <>
            <strong>No pool yet</strong>, so there's nothing to match.
          </>,
        )}
      </p>
    );
  }
  if (!last) {
    return (
      <p>
        <strong>{t("Belum pernah diperiksa.", "Never checked.")}</strong>
      </p>
    );
  }
  return (
    <>
      <p
        className={
          last.status === "matched"
            ? "notice success"
            : last.status === "mismatched"
              ? "notice error"
              : "notice"
        }
      >
        {t(STATUS_LABEL[last.status])} · {t("diperiksa", "checked")}{" "}
        {waktuWib(last.checkedAt, bhs)}
        {last.blockNumber
          ? t(` pada blok ${last.blockNumber}`, ` at block ${last.blockNumber}`)
          : ""}
      </p>
      {last.reason ? <p>{t(REASON_TEXT[last.reason])}</p> : null}
      {last.checks.length > 0 ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{t("Pemeriksaan", "Check")}</th>
                <th>{t("Hasil", "Result")}</th>
                <th>{t("Di jaringan", "On network")}</th>
                <th>{t("Pembanding", "Compared with")}</th>
                <th>{t("Selisih", "Difference")}</th>
              </tr>
            </thead>
            <tbody>
              {last.checks.map((check) => (
                <tr key={check.key}>
                  <td className="wrap">{t(CHECK_LABEL[check.key])}</td>
                  <td>
                    {check.matched
                      ? t("Cocok", "Matched")
                      : t("Tidak cocok", "Mismatched")}
                  </td>
                  <td>{rupiahExact(check.actual)}</td>
                  <td>{rupiahExact(check.expected)}</td>
                  <td>{rupiahExact(check.difference)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {pool.history.length > 1 ? (
        <details>
          <summary>
            {t(
              `${pool.history.length} pemeriksaan terakhir`,
              `Last ${pool.history.length} checks`,
            )}
          </summary>
          <ul>
            {pool.history.map((entry) => (
              <li key={entry.checkedAt}>
                {waktuWib(entry.checkedAt, bhs)}:{" "}
                {t(STATUS_LABEL[entry.status])}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

function PoolSection({ pool }: { pool: PublicPool }) {
  const t = useT();
  const { onChain, book } = pool;
  return (
    <section className="task">
      <h2>{pool.name}</h2>
      {pool.pool ? (
        <Facts
          rows={[
            [
              t("Alamat pool", "Pool address"),
              <Address
                key="pool"
                value={pool.pool.address}
                url={pool.pool.explorerUrl}
              />,
            ],
            [
              t("Alamat tata kelola", "Governance address"),
              <Address
                key="governance"
                value={pool.pool.governanceAddress}
                url={pool.pool.governanceExplorerUrl}
              />,
            ],
          ]}
        />
      ) : null}

      <h3>{t("Pencocokan terakhir", "Last match")}</h3>
      <LastCheck pool={pool} />

      {pool.onChainStatus === "unavailable" ? (
        <p className="notice" role="status">
          {t(
            "Angka jaringan belum bisa dibaca. Pembukuan tetap ditampilkan.",
            "Network figures can't be read yet. The books are still shown.",
          )}
        </p>
      ) : null}
      {onChain ? (
        <>
          <h3>
            {t(
              `Angka di jaringan saat ini (blok ${onChain.blockNumber})`,
              `Current network figures (block ${onChain.blockNumber})`,
            )}
          </h3>
          <Facts
            rows={[
              [
                t("Saldo token pool", "Pool token balance"),
                rupiahExact(onChain.tokenBalance),
              ],
              [
                t("Kas siap dipinjamkan", "Cash ready to lend"),
                rupiahExact(onChain.idleCash),
              ],
              [
                t("Pokok sedang dipinjam", "Principal on loan"),
                rupiahExact(onChain.outstandingPrincipal),
              ],
              [
                t("Ditahan untuk penarikan", "Held for withdrawals"),
                rupiahExact(onChain.pendingWithdrawals),
              ],
              [t("Nilai pool", "Pool value"), rupiahExact(onChain.poolValue)],
              [
                t("Keadaan", "State"),
                onChain.paused
                  ? t("Dijeda", "Paused")
                  : t("Berjalan", "Running"),
              ],
              [
                t("Bunga per tahun (A, B, C)", "Annual rate (A, B, C)"),
                onChain.params.aprBps.map(formatBps).join(", "),
              ],
              [
                t("Batas satu persetujuan", "Single-approval limit"),
                rupiahExact(onChain.params.singleApprovalLimit),
              ],
              [
                t("Jeda penarikan", "Withdrawal delay"),
                t(
                  `${onChain.params.withdrawDelaySeconds / 3600} jam`,
                  `${onChain.params.withdrawDelaySeconds / 3600} hours`,
                ),
              ],
              [
                t("Biaya layanan dari bunga", "Service fee from interest"),
                formatBps(onChain.params.serviceFeeBps),
              ],
            ]}
          />
        </>
      ) : null}

      <h3>
        {t(
          "Pembukuan aplikasi (angka gabungan)",
          "App books (combined figures)",
        )}
      </h3>
      <Facts
        rows={[
          [
            t("Kas modal koperasi", "Cooperative capital cash"),
            rupiahExact(book.cash),
          ],
          [
            t("Pokok pinjaman berjalan", "Outstanding principal"),
            rupiahExact(book.outstandingPrincipal),
          ],
          [
            t("Pokok yang pernah dicairkan", "Principal paid out to date"),
            rupiahExact(book.disbursedPrincipal),
          ],
          [
            t("Cicilan yang sudah diterima", "Installments received"),
            rupiahExact(book.repaidAmount),
          ],
          [
            t("Jumlah pinjaman", "Loans"),
            t(
              `${book.loans.awaitingFunding} menunggu dana, ${book.loans.active} berjalan, ${book.loans.repaid} lunas, ${book.loans.defaulted} gagal bayar`,
              `${book.loans.awaitingFunding} awaiting funds, ${book.loans.active} active, ${book.loans.repaid} repaid, ${book.loans.defaulted} defaulted`,
            ),
          ],
        ]}
      />
    </section>
  );
}

/** Every koperasi's pool: the network, the book and whether they agree. */
export function PoolsView({ data }: { data: PublicPools }) {
  const t = useT();
  const { bahasa: bhs } = useBahasa();
  return (
    <>
      <section className="task">
        <p>
          {t(
            "Ini uji coba: seluruh data sintetis dan token MockIDRX bukan uang. Halaman ini hanya memuat angka gabungan per koperasi, tanpa data perorangan.",
            "This is a trial: all data is synthetic and the MockIDRX token isn't money. This page only shows combined figures per cooperative, with no personal data.",
          )}
        </p>
        <p>
          {t(
            "Pencairan dan cicilan pinjaman koperasi masih dicatat di basis data aplikasi dan belum seluruhnya lewat kontrak pool, jadi angka di jaringan bisa berbeda dari pembukuan. Selisihnya ditampilkan apa adanya. Pokok pinjaman di pembukuan mencakup porsi dana bersama (Senior Pool), sedangkan kas modal koperasi tidak.",
            "Cooperative loan payouts and installments are still recorded in the app's database and don't all go through the pool contract yet, so network figures can differ from the books. Differences are shown as they are. Outstanding principal in the books includes the shared fund's portion (Senior Pool); cooperative capital cash does not.",
          )}
        </p>
        <p className="muted">
          {t(
            `Data diambil ${waktuWib(data.generatedAt, bhs)}. Pencocokan dijalankan berkala dan hasilnya disimpan.`,
            `Data fetched ${waktuWib(data.generatedAt, bhs)}. Matching runs regularly and the results are kept.`,
          )}
        </p>
        <Facts
          rows={[
            [
              t("Token (MockIDRX)", "Token (MockIDRX)"),
              <Address
                key="token"
                value={data.network.tokenAddress}
                url={data.network.tokenExplorerUrl}
              />,
            ],
            [t("ID jaringan", "Network ID"), data.network.chainId],
          ]}
        />
      </section>
      {data.pools.length === 0 ? (
        <p className="notice">
          {t(
            "Belum ada koperasi yang terdaftar.",
            "No cooperatives registered yet.",
          )}
        </p>
      ) : (
        data.pools.map((pool) => <PoolSection key={pool.slug} pool={pool} />)
      )}
    </>
  );
}
