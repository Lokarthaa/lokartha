import { AdminPanel } from "@/components/admin-panel";
import { HalamanPolos } from "@/components/d/polos";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Admin", "Admin");

export default function AdminPage() {
  return (
    <HalamanPolos
      judul={{ id: "Kelola koperasi", en: "Manage cooperatives" }}
      sub={{
        id: "Buat koperasi beserta penanda tangannya.",
        en: "Create a cooperative and its signers.",
      }}
      lebar
    >
      <AdminPanel />
    </HalamanPolos>
  );
}
