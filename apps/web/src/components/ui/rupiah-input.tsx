"use client";

import type { InputHTMLAttributes, ReactNode } from "react";

const dots = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });

/** Digits only, as typed or pasted. */
export const digitsOf = (text: string): string => text.replace(/\D/g, "");

/**
 * A money field: "Rp" in front, dots between thousands, 56px high. The value
 * is the plain digits; the dots are only drawn.
 */
export function RupiahInput({
  label,
  value,
  onChange,
  children,
  ...rest
}: {
  /** Always visible. */
  label: string;
  value: string;
  onChange: (digits: string) => void;
  /** A hint or an error under the field. */
  children?: ReactNode;
} & Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "type" | "inputMode"
>) {
  const digits = digitsOf(value);
  return (
    <label>
      {label}
      <span className="rp">
        <span aria-hidden="true">Rp</span>
        <input
          {...rest}
          inputMode="numeric"
          autoComplete="off"
          value={digits === "" ? "" : dots.format(Number(digits))}
          onChange={(event) => onChange(digitsOf(event.target.value))}
        />
      </span>
      {children}
    </label>
  );
}
