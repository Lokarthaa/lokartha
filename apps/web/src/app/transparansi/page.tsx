import { HalamanPolos } from "@/components/d/polos";
import { PoolDashboard } from "@/components/transparency/pool-dashboard";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Transparansi pool koperasi", "Cooperative pool transparency");

export default function TransparencyPage() {
  return (
    <HalamanPolos
      judul={{
        id: "Transparansi pool koperasi",
        en: "Cooperative pool transparency",
      }}
      sub={{
        id: "Dana tiap koperasi di jaringan uji coba, dicocokkan dengan pembukuan Lokartha.",
        en: "Each cooperative's funds on the test network, matched against Lokartha's books.",
      }}
      lebar
    >
      <PoolDashboard />
    </HalamanPolos>
  );
}
