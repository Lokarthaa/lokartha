"use client";

/**
 * The design's pill switch (`.pil`) with a sliding dark pill under the chosen
 * option. Adapted from hantui's SegmentedControl (MIT, see LICENSE.txt):
 * Radix radio group for arrow keys and screen readers, Motion for the slide.
 */
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { RadioGroup } from "radix-ui";
import { type ReactNode, useId } from "react";
import { spring } from "./motion";

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onValueChange,
  label,
  className,
}: {
  options: Array<SegmentedControlOption<T>>;
  value: T;
  onValueChange: (value: T) => void;
  /** The group's accessible name. */
  label: string;
  className?: string;
}) {
  const reduceMotion = useReducedMotion();
  const groupId = useId();
  return (
    <RadioGroup.Root
      orientation="horizontal"
      value={value}
      aria-label={label}
      onValueChange={(next) => onValueChange(next as T)}
      className={["pil", className].filter(Boolean).join(" ")}
    >
      <LayoutGroup id={groupId}>
        {options.map((option) => {
          const active = option.value === value;
          return (
            <RadioGroup.Item
              key={option.value}
              value={option.value}
              disabled={option.disabled}
              className={active ? "on" : undefined}
            >
              {active ? (
                <motion.span
                  layoutId="pil-latar"
                  aria-hidden="true"
                  className="pil-latar"
                  transition={reduceMotion ? { duration: 0 } : spring.snappy}
                />
              ) : null}
              <span className="pil-teks">{option.label}</span>
            </RadioGroup.Item>
          );
        })}
      </LayoutGroup>
    </RadioGroup.Root>
  );
}
