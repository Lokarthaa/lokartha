import Link from "next/link";
import { Dekor } from "@/components/ui/dekor";

export const metadata = { title: "Halaman tidak ada · Lokartha" };

export default function NotFound() {
  return (
    <main id="isi">
      <section className="task">
        <Dekor name="semangka" size={80} className="dekor-ilustrasi" />
        <h1>Halaman ini tidak ada</h1>
        <p className="muted">
          Alamatnya mungkin salah ketik atau sudah pindah.
        </p>
        <Link className="button primary" href="/">
          Kembali ke beranda
        </Link>
      </section>
    </main>
  );
}
