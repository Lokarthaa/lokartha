import { ApplicationReview } from "@/components/application-review";
import { HalamanPolos } from "@/components/d/polos";

export const metadata = { title: "Review pengajuan · Lokartha" };

export default async function ApplicationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <HalamanPolos judul="Review pengajuan" lebar>
      <ApplicationReview id={id} />
    </HalamanPolos>
  );
}
