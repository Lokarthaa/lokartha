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
  const last = pool.reconciliation;
  if (!pool.pool) {
    return (
      <p>
        <strong>Belum punya pool</strong>, jadi tidak ada yang dicocokkan.
      </p>
    );
  }
  if (!last) {
    return (
      <p>
        <strong>Belum pernah diperiksa.</strong>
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
        {STATUS_LABEL[last.status]} · diperiksa {waktuWib(last.checkedAt)}
        {last.blockNumber ? ` pada blok ${last.blockNumber}` : ""}
      </p>
      {last.reason ? <p>{REASON_TEXT[last.reason]}</p> : null}
      {last.checks.length > 0 ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Pemeriksaan</th>
                <th>Hasil</th>
                <th>Di jaringan</th>
                <th>Pembanding</th>
                <th>Selisih</th>
              </tr>
            </thead>
            <tbody>
              {last.checks.map((check) => (
                <tr key={check.key}>
                  <td className="wrap">{CHECK_LABEL[check.key]}</td>
                  <td>{check.matched ? "Cocok" : "Tidak cocok"}</td>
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
          <summary>{pool.history.length} pemeriksaan terakhir</summary>
          <ul>
            {pool.history.map((entry) => (
              <li key={entry.checkedAt}>
                {waktuWib(entry.checkedAt)}: {STATUS_LABEL[entry.status]}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

function PoolSection({ pool }: { pool: PublicPool }) {
  const { onChain, book } = pool;
  return (
    <section className="task">
      <h2>{pool.name}</h2>
      {pool.pool ? (
        <Facts
          rows={[
            [
              "Alamat pool",
              <Address
                key="pool"
                value={pool.pool.address}
                url={pool.pool.explorerUrl}
              />,
            ],
            [
              "Alamat tata kelola",
              <Address
                key="governance"
                value={pool.pool.governanceAddress}
                url={pool.pool.governanceExplorerUrl}
              />,
            ],
          ]}
        />
      ) : null}

      <h3>Pencocokan terakhir</h3>
      <LastCheck pool={pool} />

      {pool.onChainStatus === "unavailable" ? (
        <p className="notice" role="status">
          Angka jaringan belum bisa dibaca. Pembukuan tetap ditampilkan.
        </p>
      ) : null}
      {onChain ? (
        <>
          <h3>Angka di jaringan saat ini (blok {onChain.blockNumber})</h3>
          <Facts
            rows={[
              ["Saldo token pool", rupiahExact(onChain.tokenBalance)],
              ["Kas siap dipinjamkan", rupiahExact(onChain.idleCash)],
              [
                "Pokok sedang dipinjam",
                rupiahExact(onChain.outstandingPrincipal),
              ],
              [
                "Ditahan untuk penarikan",
                rupiahExact(onChain.pendingWithdrawals),
              ],
              ["Nilai pool", rupiahExact(onChain.poolValue)],
              ["Keadaan", onChain.paused ? "Dijeda" : "Berjalan"],
              [
                "Bunga per tahun (A, B, C)",
                onChain.params.aprBps.map(formatBps).join(", "),
              ],
              [
                "Batas satu persetujuan",
                rupiahExact(onChain.params.singleApprovalLimit),
              ],
              [
                "Jeda penarikan",
                `${onChain.params.withdrawDelaySeconds / 3600} jam`,
              ],
              [
                "Biaya layanan dari bunga",
                formatBps(onChain.params.serviceFeeBps),
              ],
            ]}
          />
        </>
      ) : null}

      <h3>Pembukuan aplikasi (angka gabungan)</h3>
      <Facts
        rows={[
          ["Kas modal koperasi", rupiahExact(book.cash)],
          ["Pokok pinjaman berjalan", rupiahExact(book.outstandingPrincipal)],
          ["Pokok yang pernah dicairkan", rupiahExact(book.disbursedPrincipal)],
          ["Cicilan yang sudah diterima", rupiahExact(book.repaidAmount)],
          [
            "Jumlah pinjaman",
            `${book.loans.awaitingFunding} menunggu dana, ${book.loans.active} berjalan, ${book.loans.repaid} lunas, ${book.loans.defaulted} gagal bayar`,
          ],
        ]}
      />
    </section>
  );
}

/** Every koperasi's pool: the network, the book and whether they agree. */
export function PoolsView({ data }: { data: PublicPools }) {
  return (
    <>
      <section className="task">
        <p>
          Ini uji coba: seluruh data sintetis dan token MockIDRX bukan uang.
          Halaman ini hanya memuat angka gabungan per koperasi, tanpa data
          perorangan.
        </p>
        <p>
          Pencairan dan cicilan pinjaman koperasi masih dicatat di basis data
          aplikasi dan belum seluruhnya lewat kontrak pool, jadi angka di
          jaringan bisa berbeda dari pembukuan. Selisihnya ditampilkan apa
          adanya. Pokok pinjaman di pembukuan mencakup porsi dana bersama
          (Senior Pool), sedangkan kas modal koperasi tidak.
        </p>
        <p className="muted">
          Data diambil {waktuWib(data.generatedAt)}. Pencocokan dijalankan
          berkala dan hasilnya disimpan.
        </p>
        <Facts
          rows={[
            [
              "Token (MockIDRX)",
              <Address
                key="token"
                value={data.network.tokenAddress}
                url={data.network.tokenExplorerUrl}
              />,
            ],
            ["ID jaringan", data.network.chainId],
          ]}
        />
      </section>
      {data.pools.length === 0 ? (
        <p className="notice">Belum ada koperasi yang terdaftar.</p>
      ) : (
        data.pools.map((pool) => <PoolSection key={pool.slug} pool={pool} />)
      )}
    </>
  );
}
