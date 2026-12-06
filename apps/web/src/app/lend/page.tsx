import { DirectLender } from "@/components/direct/lender";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Danai usaha", "Fund businesses");

export default function LendPage() {
  return <DirectLender bagian="rak" />;
}
