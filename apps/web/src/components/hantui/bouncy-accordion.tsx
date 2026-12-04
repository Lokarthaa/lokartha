"use client";

/**
 * FAQ list that opens one answer at a time with a soft spring. Adapted from
 * hantui's BouncyAccordion (MIT, see LICENSE.txt): design classes instead of
 * Tailwind and a "+" that turns into a cross, as in the design.
 */
import { motion, useReducedMotion } from "motion/react";
import {
  type KeyboardEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";
import { duration } from "./motion";

export interface AccordionSection {
  id: string;
  title: ReactNode;
  content: ReactNode;
}

const HEIGHT = {
  type: "spring",
  stiffness: 210,
  damping: 27,
  mass: 1.15,
} as const;
const SETTLE = {
  type: "spring",
  stiffness: 320,
  damping: 17,
  mass: 0.9,
} as const;

export function BouncyAccordion({
  items,
  defaultValue = null,
  headingLevel = 3,
  className,
}: {
  items: AccordionSection[];
  defaultValue?: string | null;
  headingLevel?: 2 | 3 | 4;
  className?: string;
}) {
  const reduceMotion = useReducedMotion();
  const [openId, setOpenId] = useState<string | null>(defaultValue);
  const baseId = useId();
  const headers = useRef<(HTMLButtonElement | null)[]>([]);
  const Heading = `h${headingLevel}` as const;

  // Arrow keys move between questions (WAI-ARIA accordion pattern).
  const onKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const n = items.length;
    const target = {
      ArrowDown: (index + 1) % n,
      ArrowUp: (index - 1 + n) % n,
      Home: 0,
      End: n - 1,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    headers.current[target]?.focus();
  };

  return (
    <div className={["tanya-daftar", className].filter(Boolean).join(" ")}>
      {items.map((item, index) => {
        const open = openId === item.id;
        const headerId = `${baseId}-h-${index}`;
        const panelId = `${baseId}-p-${index}`;
        return (
          <div
            key={item.id}
            className="tanya-item"
            data-open={open || undefined}
          >
            <Heading className="tanya-judul">
              <button
                ref={(node) => {
                  headers.current[index] = node;
                }}
                id={headerId}
                type="button"
                aria-expanded={open}
                aria-controls={panelId}
                onClick={() => setOpenId(open ? null : item.id)}
                onKeyDown={(event) => onKeyDown(event, index)}
              >
                <span>{item.title}</span>
                <motion.span
                  aria-hidden="true"
                  className="tanya-plus"
                  animate={{ rotate: open ? 45 : 0 }}
                  transition={reduceMotion ? { duration: 0 } : SETTLE}
                >
                  +
                </motion.span>
              </button>
            </Heading>
            <motion.div
              id={panelId}
              role="region"
              aria-labelledby={headerId}
              inert={!open}
              className="tanya-panel"
              initial={false}
              animate={{ gridTemplateRows: open ? "1fr" : "0fr" }}
              transition={reduceMotion ? { duration: 0 } : HEIGHT}
            >
              <div className="tanya-panel-dalam">
                <motion.div
                  className="tanya-jawab-isi redup"
                  initial={false}
                  animate={
                    open
                      ? { opacity: 1, y: 0 }
                      : { opacity: 0, y: reduceMotion ? 0 : -10 }
                  }
                  transition={
                    reduceMotion
                      ? { duration: duration.quick }
                      : {
                          ...SETTLE,
                          opacity: {
                            duration: open ? duration.slow : duration.quick,
                          },
                        }
                  }
                >
                  {item.content}
                </motion.div>
              </div>
            </motion.div>
          </div>
        );
      })}
    </div>
  );
}
