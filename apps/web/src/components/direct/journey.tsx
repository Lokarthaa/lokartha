import { useT } from "@/components/d/bahasa";
import {
  type BorrowerStage,
  type DirectLoan,
  journeySteps,
} from "@/lib/direct";

/** Where this loan stands, from asking to paid off. */
export function JourneyBar({
  product,
  stage,
}: {
  product: DirectLoan["product"];
  stage: BorrowerStage["stage"];
}) {
  const t = useT();
  const steps = journeySteps(product, stage);
  if (!steps) return null;
  return (
    <ol
      className="journey"
      aria-label={t("Perjalanan pinjaman", "Loan journey")}
    >
      {steps.map((step) => (
        <li
          key={step.label}
          className={step.state}
          aria-current={step.state === "now" ? "step" : undefined}
        >
          {t(step.label, step.en)}
        </li>
      ))}
    </ol>
  );
}
