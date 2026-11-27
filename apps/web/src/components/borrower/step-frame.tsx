import type { ReactNode } from "react";
import type { BorrowerScreen } from "@/lib/borrower";

type Step = Exclude<BorrowerScreen, "status">;

const STEPS: Array<[Step, string]> = [
  ["membership", "Gabung koperasi"],
  ["identity", "Cek identitas"],
  ["consent", "Izin data"],
  ["choose", "Pilih pinjaman"],
  ["income", "Buktikan pemasukan"],
];

/** One onboarding step: where you are, the one task, and what is left. */
export function StepFrame({
  step,
  title,
  hint,
  children,
}: {
  step: Step;
  title: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  const current = STEPS.findIndex(([key]) => key === step);
  return (
    <section className="task" aria-labelledby="task-title">
      <p className="task-count">
        Langkah {current + 1} dari {STEPS.length}
      </p>
      <div className="task-progress" aria-hidden="true">
        {STEPS.map(([key], index) => (
          <span key={key} className={index <= current ? "on" : undefined} />
        ))}
      </div>
      <h1 id="task-title">{title}</h1>
      {hint ? <p className="muted">{hint}</p> : null}
      {children}
      <ol className="task-list">
        {STEPS.map(([key, label], index) => (
          <li
            key={key}
            className={
              index < current ? "done" : index === current ? "now" : undefined
            }
            aria-current={index === current ? "step" : undefined}
          >
            {label}
          </li>
        ))}
      </ol>
    </section>
  );
}
