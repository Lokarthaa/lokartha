import { AdminPanel } from "@/components/admin-panel";

export const metadata = { title: "Admin · Lokartha" };

export default function AdminPage() {
  return (
    <main>
      <header className="hero compact">
        <p className="eyebrow">Admin</p>
        <h1>Kelola koperasi</h1>
        <p className="lead">
          Buat koperasi beserta penanda tangannya, lalu buat pool dan kontrak
          governance-nya di chain.
        </p>
      </header>
      <AdminPanel />
    </main>
  );
}
