"use client";

import { useEffect, useState } from "react";

const KEY = "lokartha-kurangi-dekorasi";

const apply = (on: boolean) => {
  if (on) document.documentElement.dataset.dekor = "kurang";
  else delete document.documentElement.dataset.dekor;
};

/** Applies the saved "Kurangi dekorasi" choice when any page opens. */
export function DekorPrefInit() {
  useEffect(() => {
    apply(localStorage.getItem(KEY) === "1");
  }, []);
  return null;
}

/** The switch in Akun: hides every drawing and the taplak, changes no function. */
export function KurangiDekorasi() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    setOn(localStorage.getItem(KEY) === "1");
  }, []);
  return (
    <label className="agree">
      <input
        type="checkbox"
        checked={on}
        onChange={(event) => {
          setOn(event.target.checked);
          localStorage.setItem(KEY, event.target.checked ? "1" : "0");
          apply(event.target.checked);
        }}
      />
      <span>Kurangi dekorasi. Gambar dan pola latar disembunyikan.</span>
    </label>
  );
}
