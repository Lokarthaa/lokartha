import { ApplicationReview } from "@/components/application-review";
import { HalamanPolos } from "@/components/d/polos";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Review pengajuan", "Review application");

export default async function ApplicationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <HalamanPolos
      judul={{ id: "Review pengajuan", en: "Review application" }}
      lebar
    >
      <ApplicationReview id={id} />
    </HalamanPolos>
  );
}
