import { HalamanPolos } from "@/components/d/polos";
import { InvestorPanel } from "@/components/investor-panel";
import { judulHalaman } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Senior Pool", "Senior Pool");

export default function InvestorPage() {
  return (
    <HalamanPolos judul={{ id: "Senior Pool", en: "Senior Pool" }} lebar>
      <InvestorPanel />
    </HalamanPolos>
  );
}
