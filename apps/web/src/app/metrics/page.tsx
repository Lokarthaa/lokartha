import { HalamanPolos } from "@/components/d/polos";
import { DirectMetrics } from "@/components/direct/metrics";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Ukuran kinerja", "Performance");

export default function MetricsPage() {
  return (
    <HalamanPolos judul={{ id: "Ukuran kinerja", en: "Performance" }} lebar>
      <DirectMetrics />
    </HalamanPolos>
  );
}
