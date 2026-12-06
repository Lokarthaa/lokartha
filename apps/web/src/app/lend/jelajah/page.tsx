import { DirectLender } from "@/components/direct/lender";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Cari pengajuan", "Find applications");

export default function JelajahPage() {
  return <DirectLender bagian="jelajah" />;
}
