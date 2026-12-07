import { DirectBorrower } from "@/components/direct/borrower";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Ajukan", "Apply");

export default function AjukanPage() {
  return <DirectBorrower halaman="ajukan" />;
}
