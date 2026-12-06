import { Riwayat } from "@/components/direct/riwayat";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Riwayat", "History");

export default function RiwayatPage() {
  return <Riwayat />;
}
