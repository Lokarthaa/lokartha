export function Loading({
  label = "Memuat…",
  lines = 3,
}: {
  label?: string;
  lines?: number;
}) {
  return (
    <div className="loading" role="status" aria-live="polite" aria-busy="true">
      <span className="loading-label">{label}</span>
      <div className="skeleton skeleton-title" />
      {["line-1", "line-2", "line-3", "line-4"].slice(0, lines).map((key) => (
        <div key={key} className="skeleton skeleton-line" />
      ))}
    </div>
  );
}
