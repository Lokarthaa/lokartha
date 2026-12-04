/** Grey shapes where the content will be, so the page does not jump when it arrives. */
export function Loading({
  label = "Memuat…",
  lines = 3,
}: {
  label?: string;
  lines?: number;
}) {
  return (
    <div className="loading" role="status" aria-live="polite" aria-busy="true">
      <span className="visually-hidden">{label}</span>
      <div className="skel skeleton-kartu" />
      {["line-1", "line-2", "line-3", "line-4"].slice(0, lines).map((key) => (
        <div key={key} className="skel skeleton-line" />
      ))}
    </div>
  );
}
