import { BuyerConfirm } from "@/components/direct/confirm";

export const metadata = { title: "Konfirmasi faktur · Lokartha" };

export default async function ConfirmPage({
  searchParams,
}: {
  searchParams: Promise<{ loan?: string; kode?: string }>;
}) {
  const { loan = "", kode = "" } = await searchParams;
  return (
    <main id="isi">
      <BuyerConfirm loanId={loan} token={kode} />
    </main>
  );
}
