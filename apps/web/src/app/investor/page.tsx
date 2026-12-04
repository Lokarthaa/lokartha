import { HalamanPolos } from "@/components/d/polos";
import { InvestorPanel } from "@/components/investor-panel";

export const metadata = { title: "Senior Pool · Lokartha" };

export default function InvestorPage() {
  return (
    <HalamanPolos judul="Senior Pool" lebar>
      <InvestorPanel />
    </HalamanPolos>
  );
}
