import Link from "next/link";

const steps = [
  {
    title: "Usaha mengajukan",
    body: "Pilih jumlah dan lama cicilan. Cicilan per minggunya langsung kelihatan.",
  },
  {
    title: "Buktikan dan dinilai",
    body: "Hubungkan rekening bank. Pemasukan 6 bulan terakhir dinilai (syarat: QRIS minimal 6 bulan), hasilnya menentukan bunga dan batas pinjaman.",
  },
  {
    title: "Pendana memilih",
    body: "Siapa pun bisa jadi pendana: pilih usaha yang mau didanai, lalu danai sebagian atau seluruhnya.",
  },
  {
    title: "Dicicil tiap minggu",
    body: "Usaha membayar cicilan, pendana melihat uangnya kembali sampai lunas.",
  },
];

const terms = [
  ["Jumlah", "Rp2 juta – Rp25 juta"],
  ["Lama cicilan", "2 – 12 minggu"],
  ["Bunga", "9% – 12% per tahun"],
  ["Jaminan", "Tidak perlu"],
];

export default function Home() {
  return (
    <main className="home">
      <header className="hero">
        <h1>Modal usaha, langsung dari pendana.</h1>
        <p className="lead">
          Usaha kecil mengajukan pinjaman atau tagihan, dinilai dari
          pemasukannya, lalu pendana memilih yang mau didanai. Bunga 9–12% per
          tahun.
        </p>
        <div className="actions choose-side">
          <Link className="button primary" href="/apply">
            Saya butuh modal
          </Link>
          <Link className="button" href="/lend">
            Saya mau mendanai
          </Link>
        </div>
      </header>

      <section aria-labelledby="products">
        <h2 id="products">Dua cara dapat dana</h2>
        <div className="term-grid">
          <div>
            <h3>Pinjaman</h3>
            <p>
              Untuk menambah stok atau biaya usaha. Dicicil tiap minggu selama
              2–12 minggu, dari Rp2 juta sampai Rp25 juta.
            </p>
          </div>
          <div>
            <h3>Tagihan</h3>
            <p>
              Untuk usaha yang punya tagihan tempo dari pembeli. Tagihan
              dibuktikan dulu, lalu dicairkan sebagian dan dibayar sekali saat
              jatuh tempo.
            </p>
          </div>
        </div>
      </section>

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

      <section aria-labelledby="terms">
        <h2 id="terms">Ketentuan</h2>
        <dl className="term-grid">
          {terms.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <footer>
        <p>
          Dana disalurkan lewat rekening bank atas nama usaha. Baca syarat dan
          ketentuan sebelum mengajukan.
        </p>
      </footer>
    </main>
  );
}
