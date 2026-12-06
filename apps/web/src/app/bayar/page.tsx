import { Bayar } from "@/components/direct/bayar";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Bayar", "Pay");

export default function BayarPage() {
  return <Bayar />;
}
