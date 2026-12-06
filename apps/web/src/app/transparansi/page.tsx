import { HalamanPolos } from "@/components/d/polos";
import { PoolDashboard } from "@/components/transparency/pool-dashboard";

export const metadata = { title: "Transparansi pool koperasi · Lokartha" };

export default function TransparencyPage() {
  return (
    <HalamanPolos
      judul="Transparansi pool koperasi"
      sub="Dana tiap koperasi di jaringan uji coba, dicocokkan dengan pembukuan Lokartha."
      lebar
    >
      <PoolDashboard />
    </HalamanPolos>
  );
}
