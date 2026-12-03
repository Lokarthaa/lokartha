import type { ReactNode } from "react";

/** Top of a late screen: the icon, plain words, one action. Does not blink. */
export function BannerTelat({
  judul,
  children,
  aksi,
}: {
  judul: string;
  children?: ReactNode;
  aksi?: ReactNode;
}) {
  return (
    <div className="banner-telat" role="alert">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M12 3l10 18H2z" />
        <path d="M12 10v5M12 18v.01" />
      </svg>
      <div>
        <p className="banner-judul">{judul}</p>
        {children ? <p>{children}</p> : null}
      </div>
      {aksi ? <div className="banner-aksi">{aksi}</div> : null}
    </div>
  );
}
