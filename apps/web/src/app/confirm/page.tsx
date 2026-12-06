import { BuyerConfirm } from "@/components/direct/confirm";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Konfirmasi faktur", "Confirm invoice");

export default async function ConfirmPage({
  searchParams,
}: {
  searchParams: Promise<{ loan?: string; kode?: string }>;
}) {
  const { loan = "", kode = "" } = await searchParams;
  return <BuyerConfirm loanId={loan} token={kode} />;
}
