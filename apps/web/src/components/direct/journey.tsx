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
  const steps = journeySteps(product, stage);
  if (!steps) return null;
  return (
    <ol className="journey" aria-label="Perjalanan pinjaman">
      {steps.map((step) => (
        <li
          key={step.label}
          className={step.state}
          aria-current={step.state === "now" ? "step" : undefined}
        >
          {step.label}
        </li>
      ))}
    </ol>
  );
}
