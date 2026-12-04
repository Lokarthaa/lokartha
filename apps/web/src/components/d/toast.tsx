"use client";

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";
import { Ikon } from "./ikon";

type Jenis = "sukses" | "gagal";
type Tampil = (pesan: string, jenis?: Jenis) => void;

const KonteksToast = createContext<Tampil>(() => {});

/** Shows a short message at the bottom: "Nomor disalin", "Cicilan lunas". */
export const useToast = (): Tampil => useContext(KonteksToast);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<{
    id: number;
    pesan: string;
    jenis: Jenis;
  } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const reduceMotion = useReducedMotion();

  const tampil = useCallback<Tampil>((pesan, jenis = "sukses") => {
    window.clearTimeout(timer.current);
    setToast({ id: Date.now(), pesan, jenis });
    timer.current = window.setTimeout(() => setToast(null), 2800);
  }, []);

  return (
    <KonteksToast.Provider value={tampil}>
      {children}
      {/* Always in the page, so screen readers hear every new message. */}
      <div aria-live="polite" role="status" className="toast-wadah">
        <AnimatePresence>
          {toast ? (
            <motion.div
              key={toast.id}
              className={toast.jenis === "gagal" ? "toast gagal" : "toast"}
              initial={
                reduceMotion
                  ? { opacity: 0, x: "-50%" }
                  : { opacity: 0, x: "-50%", y: 20, scale: 0.9 }
              }
              animate={{ opacity: 1, x: "-50%", y: 0, scale: 1 }}
              exit={{ opacity: 0, x: "-50%", y: reduceMotion ? 0 : 12 }}
              transition={
                reduceMotion
                  ? { duration: 0 }
                  : { type: "spring", stiffness: 420, damping: 28 }
              }
            >
              <Ikon nama={toast.jenis === "gagal" ? "awas" : "centang"} />
              {toast.pesan}
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </KonteksToast.Provider>
  );
}
