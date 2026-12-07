import { DirectBorrower } from "@/components/direct/borrower";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Pengajuan", "Your request");

/** The request being prepared or waiting for lenders: data, offer, funding. */
export default function PengajuanPage() {
  return <DirectBorrower halaman="pengajuan" />;
}
