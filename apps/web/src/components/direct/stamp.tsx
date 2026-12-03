/** A rubber stamp for the turns of a loan: agreed, paid out, paid off, failed. */
export function Stamp({
  children,
  tone = "ok",
}: {
  children: string;
  tone?: "ok" | "done" | "bad";
}) {
  return <p className={`stamp stamp-${tone}`}>{children}</p>;
}
