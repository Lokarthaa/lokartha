import { HalamanPolos } from "@/components/d/polos";
import { KoperasiDashboard } from "@/components/koperasi-dashboard";

export const metadata = { title: "Dashboard koperasi · Lokartha" };

export default function KoperasiPage() {
  return (
    <HalamanPolos judul="Dashboard koperasi" lebar>
      <KoperasiDashboard />
    </HalamanPolos>
  );
}
