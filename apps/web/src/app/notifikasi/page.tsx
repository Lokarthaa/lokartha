import { Notifikasi } from "@/components/direct/notifikasi";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Notifikasi", "Notifications");

export default function NotifikasiPage() {
  return <Notifikasi />;
}
