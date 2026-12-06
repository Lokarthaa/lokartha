import { SaldoPendana } from "@/components/direct/saldo";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Saldo", "Balance");

export default function SaldoPage() {
  return <SaldoPendana />;
}
