import { DirectBorrower } from "@/components/direct/borrower";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Pinjam modal", "Borrow capital");

export default function ApplyPage() {
  return <DirectBorrower />;
}
