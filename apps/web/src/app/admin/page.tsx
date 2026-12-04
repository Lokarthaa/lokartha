import { AdminPanel } from "@/components/admin-panel";
import { HalamanPolos } from "@/components/d/polos";

export const metadata = { title: "Admin · Lokartha" };

export default function AdminPage() {
  return (
    <HalamanPolos
      judul="Kelola koperasi"
      sub="Buat koperasi beserta penanda tangannya."
      lebar
    >
      <AdminPanel />
    </HalamanPolos>
  );
}
