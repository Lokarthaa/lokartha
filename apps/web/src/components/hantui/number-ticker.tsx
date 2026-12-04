"use client";

/** Counts up to a number. Adapted from hantui's NumberTicker (MIT, see LICENSE.txt). */
import {
  animate,
  motion,
  useInView,
  useMotionValue,
  useReducedMotion,
  useTransform,
} from "motion/react";
import { type ComponentProps, useEffect, useRef } from "react";
import { ease } from "./motion";

export interface NumberTickerProps
  extends Omit<
    ComponentProps<"span">,
    "children" | "onAnimationStart" | "onDrag" | "onDragStart" | "onDragEnd"
  > {
  /** The number to count to. Changing it counts on from the number shown. */
  value: number;
  /** Where the first count starts. @default the value itself: only changes count. */
  from?: number;
  /** Seconds the count takes. @default 0.9 */
  duration?: number;
  /** Count once scrolled into view, or straight away. @default "inView" */
  trigger?: "inView" | "mount";
  prefix?: string;
  suffix?: string;
}

const rupiah = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });

export function NumberTicker({
  value,
  from,
  duration = 0.9,
  trigger = "inView",
  prefix = "",
  suffix = "",
  className,
  ...props
}: NumberTickerProps) {
  const reduceMotion = useReducedMotion();
  const ref = useRef<HTMLSpanElement>(null);
  const inView = useInView(ref, { once: true, amount: 0.6 });
  const count = useMotionValue(from ?? value);
  // Rendered straight into the DOM by Motion, so counting never re-renders React.
  const text = useTransform(
    count,
    (v) => `${prefix}${rupiah.format(Math.round(v))}${suffix}`,
  );
  const final = `${prefix}${rupiah.format(value)}${suffix}`;

  useEffect(() => {
    if (trigger === "inView" && !inView) return;
    if (reduceMotion || document.documentElement.dataset.gerak === "kurang") {
      count.set(value);
      return;
    }
    const controls = animate(count, value, { duration, ease: ease.out });
    return () => controls.stop();
  }, [value, inView, trigger, reduceMotion, duration, count]);

  return (
    <span
      className={["angka-ticker", className].filter(Boolean).join(" ")}
      {...props}
    >
      <span className="visually-hidden">{final}</span>
      {/* The final value reserves the width, so counting never nudges the layout. */}
      <span aria-hidden="true" className="angka-ticker-ruang">
        {final}
      </span>
      <motion.span ref={ref} aria-hidden="true" className="angka-ticker-jalan">
        {text}
      </motion.span>
    </span>
  );
}
