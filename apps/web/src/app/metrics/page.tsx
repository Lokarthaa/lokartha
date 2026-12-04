import { HalamanPolos } from "@/components/d/polos";
import { DirectMetrics } from "@/components/direct/metrics";

export const metadata = { title: "Ukuran kinerja · Lokartha" };

export default function MetricsPage() {
  return (
    <HalamanPolos judul="Ukuran kinerja" lebar>
      <DirectMetrics />
    </HalamanPolos>
  );
}
