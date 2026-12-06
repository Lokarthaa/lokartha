import { HalamanPolos } from "@/components/d/polos";
import { KoperasiDashboard } from "@/components/koperasi-dashboard";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Dashboard koperasi", "Cooperative dashboard");

export default function KoperasiPage() {
  return (
    <HalamanPolos
      judul={{ id: "Dashboard koperasi", en: "Cooperative dashboard" }}
      lebar
    >
      <KoperasiDashboard />
    </HalamanPolos>
  );
}
