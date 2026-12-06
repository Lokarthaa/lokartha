import { Account } from "@/components/direct/account";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () => judulHalaman("Akun", "Account");

export default function AkunPage() {
  return <Account />;
}
