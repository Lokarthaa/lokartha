"use client";

/**
 * A sheet that slides up from the bottom and can be dragged down to close.
 * Adapted from hantui's BottomSheet (MIT, see LICENSE.txt): one height that
 * fits its content, design classes instead of Tailwind, Indonesian labels.
 * On a wide screen it shows as a centered dialog.
 */
import {
  AnimatePresence,
  motion,
  type PanInfo,
  useDragControls,
  useReducedMotion,
} from "motion/react";
import { Dialog } from "radix-ui";
import type { ReactNode } from "react";

export interface BottomSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Heading; also the dialog's accessible name. */
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}

const SPRING = {
  type: "spring",
  stiffness: 420,
  damping: 40,
  mass: 0.9,
} as const;

export function BottomSheet({
  open,
  onOpenChange,
  title,
  description,
  children,
}: BottomSheetProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open ? (
          <Sheet
            key="sheet"
            title={title}
            description={description}
            onClose={() => onOpenChange(false)}
          >
            {children}
          </Sheet>
        ) : null}
      </AnimatePresence>
    </Dialog.Root>
  );
}

function Sheet({
  title,
  description,
  onClose,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  onClose: () => void;
  children?: ReactNode;
}) {
  const reduceMotion = useReducedMotion();
  const dragControls = useDragControls();

  function onDragEnd(_: unknown, info: PanInfo) {
    // A flick down, or a drag past a third of a phone screen, closes it.
    if (info.offset.y + info.velocity.y * 0.2 > 160) onClose();
  }

  return (
    <Dialog.Portal forceMount>
      <Dialog.Overlay asChild forceMount>
        <motion.div
          className="sheet-scrim"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        />
      </Dialog.Overlay>
      <Dialog.Content
        asChild
        forceMount
        {...(description ? {} : { "aria-describedby": undefined })}
      >
        <motion.div
          className="sheet"
          drag={reduceMotion ? false : "y"}
          dragListener={false}
          dragControls={dragControls}
          dragConstraints={{ top: 0, bottom: 0 }}
          dragElastic={{ top: 0.04, bottom: 0.6 }}
          onDragEnd={onDragEnd}
          initial={reduceMotion ? { opacity: 0 } : { y: "100%" }}
          animate={reduceMotion ? { opacity: 1 } : { y: 0 }}
          exit={reduceMotion ? { opacity: 0 } : { y: "100%" }}
          transition={reduceMotion ? { duration: 0 } : SPRING}
        >
          <div
            className="sheet-pegangan-area"
            onPointerDown={(event) => dragControls.start(event)}
          >
            <span className="pegangan" aria-hidden="true" />
          </div>
          <div className="sheet-kepala">
            <Dialog.Title className="j4 b">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <button type="button" className="tanya" aria-label="Tutup">
                <svg className="ik" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </Dialog.Close>
          </div>
          {description ? (
            <Dialog.Description className="k redup">
              {description}
            </Dialog.Description>
          ) : null}
          <div className="sheet-isi">{children}</div>
        </motion.div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}
