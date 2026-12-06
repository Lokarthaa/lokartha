import { Bantuan } from "@/components/d/bantuan";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Bantuan", "Help");

export default function BantuanPage() {
  return <Bantuan />;
}
