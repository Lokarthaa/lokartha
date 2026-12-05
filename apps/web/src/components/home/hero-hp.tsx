"use client";

import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { Ikon } from "@/components/d/ikon";
import { LogoTanda } from "@/components/d/logo";

/**
 * The phone in the hero (design Main): a small Rak screen, tilting a little
 * toward the pointer. Decoration only; the cards around it come as children.
 */
export function HeroHp({
  cicilan,
  tanggal,
  sisa,
  children,
}: {
  cicilan: string;
  tanggal: string;
  sisa: string;
  children?: ReactNode;
}) {
  const wadah = useRef<HTMLDivElement>(null);
  const isi = useRef<HTMLDivElement>(null);
  const [miring, setMiring] = useState({ x: 0, y: 0 });
  const [skala, setSkala] = useState(1);

  // The phone and its cards are drawn at the design's size and scaled down to
  // whatever room the hero has left, so the whole hero fits one screen.
  useEffect(() => {
    const panggung = wadah.current;
    const dalam = isi.current;
    if (!panggung || !dalam) return;
    const ukur = () => {
      const w = dalam.offsetWidth || 1;
      const h = dalam.offsetHeight || 1;
      const s = Math.min(
        1,
        panggung.clientWidth / w,
        panggung.clientHeight / h,
      );
      setSkala(Math.max(0.3, Math.round(s * 1000) / 1000));
    };
    ukur();
    const amati = new ResizeObserver(ukur);
    amati.observe(panggung);
    return () => amati.disconnect();
  }, []);

  return (
    <div
      ref={wadah}
      className="lp-panggung"
      aria-hidden="true"
      onPointerMove={(event) => {
        if (event.pointerType !== "mouse") return;
        const kotak = wadah.current?.getBoundingClientRect();
        if (!kotak) return;
        setMiring({
          x: ((event.clientX - kotak.left) / kotak.width - 0.5) * 2,
          y: ((event.clientY - kotak.top) / kotak.height - 0.5) * 2,
        });
      }}
      onPointerLeave={() => setMiring({ x: 0, y: 0 })}
    >
      <div
        ref={isi}
        className="lp-panggung-isi"
        style={{ "--skala": skala } as CSSProperties}
      >
        <div
          className="lp-hp"
          style={
            {
              "--miring": `rotateY(${(miring.x * 8).toFixed(2)}deg) rotateX(${(-miring.y * 5).toFixed(2)}deg)`,
            } as CSSProperties
          }
        >
          <div className="lp-hp-layar">
            <div className="lp-hp-skala">
              <div className="langit lp-hp-langit">
                <img
                  className="awan"
                  src="/d/awan-2.svg"
                  alt=""
                  style={{ width: 230, right: -70, bottom: -24 }}
                />
                <div className="lp-hp-baris">
                  <span className="logo">
                    <span className="logo-kotak">
                      <LogoTanda />
                    </span>
                    Lokartha
                  </span>
                  <span className="bk">
                    <Ikon nama="lonceng" />
                  </span>
                </div>
                <div className="lp-hp-tj">
                  <p className="lp-hp-judul">Halo, Sari</p>
                  <p className="sub">Batas pinjamanmu Rp6.000.000</p>
                </div>
              </div>
              <div className="lp-hp-isi">
                <div className="lp-hp-inv">
                  <div className="lp-hp-inv-atas">
                    <span className="chip c-kaca">Cicilan terdekat</span>
                    <span className="k">{tanggal}</span>
                  </div>
                  <p className="n">{cicilan}</p>
                  <span className="btn btn-krem btn-lebar">Bayar sekarang</span>
                </div>
                <div className="berkas">
                  <div className="isi">
                    <div className="bag">
                      <b>Modal usaha</b>
                      <span className="chip c-r">Berjalan</span>
                    </div>
                    <p className="n lp-hp-sisa">{sisa}</p>
                    <div className="seg8 lp-hp-seg">
                      <i className="l" />
                      <i className="l" />
                      <i className="l" />
                      <i className="n" />
                      <i />
                      <i />
                      <i />
                      <i />
                    </div>
                  </div>
                </div>
                <div className="berkas d">
                  <div className="isi">
                    <div className="bag">
                      <b>Faktur CV Maju</b>
                      <span className="chip c-d">Menunggu</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <span className="lp-hp-poni" />
        </div>
        {children}
      </div>
    </div>
  );
}
