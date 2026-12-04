import { PilihPeran } from "@/components/direct/pilih-peran";

export const metadata = { title: "Mulai · Lokartha" };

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
