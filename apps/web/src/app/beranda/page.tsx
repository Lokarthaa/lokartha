import { DirectBorrower } from "@/components/direct/borrower";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Beranda", "Home");

export default function BerandaPage() {
  return <DirectBorrower />;
}
