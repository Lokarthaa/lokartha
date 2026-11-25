import Link from "next/link";

const steps = [
  {
    title: "Masuk tanpa sandi",
    body: "Login dengan Google, email, atau SMS. Dompet ERC-4337 dibuat otomatis, tanpa frasa pemulihan dan tanpa biaya gas.",
  },
  {
    title: "Buktikan arus kas",
    body: "Hubungkan mutasi bank, kasir/QRIS, atau e-Faktur. Bukti zkTLS dibuat tanpa membagikan kata sandi.",
  },
  {
    title: "Dinilai & disetujui",
    body: "Mesin ICS memberi grade A–D. Grade A disetujui otomatis; B dan C diverifikasi lapangan oleh koperasi.",
  },
  {
    title: "Didanai bertingkat",
    body: "Koperasi menanggung 15–20% sebagai Junior first-loss, Senior Pool investor mendanai sisanya.",
  },
  {
    title: "Cair ke kartu Neobank",
    body: "Dana masuk ke kartu virtual dalam Rupiah. Cicilan bisa dipotong otomatis 10% dari penjualan QRIS.",
  },
];

const segments = [
  [
    "Usaha mikro",
    "Warung, pedagang pasar, kios, peternak",
    "Rp2–25 juta · 14–90 hari · cicilan mingguan",
  ],
  [
    "Usaha kecil",
    "Kafe, toko retail, distributor, bengkel",
    "Rp25–150 juta · 30–180 hari · 70% nilai faktur",
  ],
];

const grades = [
  ["A", "80–100", "9% / tahun", "Disetujui otomatis"],
  ["B", "65–79", "10,5% / tahun", "Validasi bukti tambahan"],
  [
    "C",
    "50–64",
    "12% / tahun",
    "Khusus mikro: tanggung renteng 3–5 anggota atau survei ulang",
  ],
  ["D", "< 50", "–", "Ditolak"],
];

export default function Home() {
  return (
    <main>
      <header className="hero">
        <h1>Modal kerja untuk usaha mikro.</h1>
        <p className="lead">
          Pembiayaan UMKM lewat koperasi, tanpa agunan fisik. Kelayakan dinilai
          dari arus kas terverifikasi; bunga 9–12% per tahun.
        </p>
        <p className="status-pill">Base Sepolia · testnet</p>
        <div className="actions">
          <Link className="button primary" href="/apply">
            Ajukan pinjaman
          </Link>
          <Link className="button" href="/koperasi">
            Untuk koperasi
          </Link>
          <Link className="button" href="/investor">
            Untuk investor
          </Link>
        </div>
      </header>

      <section aria-labelledby="how">
        <h2 id="how">Cara kerja</h2>
        <ol className="process">
          {steps.map((step) => (
            <li key={step.title}>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="segments">
        <h2 id="segments">Segmen</h2>
        <ul className="segments">
          {segments.map(([title, who, terms]) => (
            <li key={title}>
              <div>
                <h3>{title}</h3>
                <p className="muted">{who}</p>
              </div>
              <p className="terms">{terms}</p>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="grades">
        <h2 id="grades">Peringkat kredit</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Grade</th>
                <th>Skor</th>
                <th>Bunga</th>
                <th>Ketentuan</th>
              </tr>
            </thead>
            <tbody>
              {grades.map(([grade, score, rate, rule]) => (
                <tr key={grade}>
                  <td>
                    <span className={`grade grade-${grade}`}>{grade}</span>
                  </td>
                  <td className="text-left">{score}</td>
                  <td>{rate}</td>
                  <td className="text-left">{rule}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <footer>
        <p>
          Prototipe MVP dengan uang dan data sintetis. Bukan layanan keuangan
          yang berizin.
        </p>
      </footer>
    </main>
  );
}
