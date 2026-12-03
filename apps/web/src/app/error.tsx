"use client";

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main id="isi">
      <section className="task">
        <h1>Ada yang salah di sisi kami</h1>
        <p className="muted">Coba lagi sebentar.</p>
        <button type="button" className="button primary" onClick={reset}>
          Muat ulang
        </button>
      </section>
    </main>
  );
}
