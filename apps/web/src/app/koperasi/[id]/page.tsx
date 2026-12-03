import { ApplicationReview } from "@/components/application-review";

export const metadata = { title: "Review pengajuan · Lokartha" };

export default async function ApplicationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <main id="isi">
      <ApplicationReview id={id} />
    </main>
  );
}
