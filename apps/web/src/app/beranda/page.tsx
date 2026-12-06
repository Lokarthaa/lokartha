import { Beranda } from "@/components/direct/beranda";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Beranda", "Home");

export default function BerandaPage() {
  return <Beranda />;
}
