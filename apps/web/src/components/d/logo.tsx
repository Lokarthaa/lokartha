import Link from "next/link";

/** The folder mark: a sky-blue tab over a daisy-pink folder. */
export function LogoTanda({ ukuran = 24 }: { ukuran?: number }) {
  return (
    <svg
      width={ukuran}
      height={ukuran}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M10 6h16v32l-16 6z" fill="#407ADD" />
      <path d="M26 6h4l-4 4z" fill="#2F66C8" />
      <path
        d="M10 44l16-6h28v14a6 6 0 0 1-6 6H16a6 6 0 0 1-6-6z"
        fill="#DD88C1"
      />
      <path d="M10 44l16-6v20H16a6 6 0 0 1-6-6z" fill="#C46AA6" />
      <circle cx="47" cy="48" r="4" fill="#fff" opacity=".9" />
    </svg>
  );
}

/** Mark and name; a link home unless `href` is null. */
export function Logo({
  href = "/",
  besar = false,
  className,
}: {
  href?: string | null;
  besar?: boolean;
  className?: string;
}) {
  const isi = (
    <>
      <span
        className="logo-kotak"
        style={besar ? { width: 34, height: 34, borderRadius: 10 } : undefined}
      >
        <LogoTanda ukuran={besar ? 28 : 24} />
      </span>
      Lokartha
    </>
  );
  const kelas = ["logo", className].filter(Boolean).join(" ");
  const gaya = besar ? { fontSize: 24 } : undefined;
  return href === null ? (
    <span className={kelas} style={gaya}>
      {isi}
    </span>
  ) : (
    <Link href={href} className={kelas} style={gaya}>
      {isi}
    </Link>
  );
}
