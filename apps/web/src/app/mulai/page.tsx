import { PilihPeran } from "@/components/direct/pilih-peran";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Mulai", "Get started");

/** `?peran=borrower|lender` (or pinjam/danai) arrives from the landing's buttons. */
export default async function MulaiPage({
  searchParams,
}: {
  searchParams: Promise<{ peran?: string }>;
}) {
  const { peran } = await searchParams;
  const awal =
    peran === "borrower" || peran === "pinjam"
      ? "borrower"
      : peran === "lender" || peran === "danai"
        ? "lender"
        : null;
  return <PilihPeran awal={awal} />;
}
