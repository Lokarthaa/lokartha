"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Layar } from "@/components/d/layar";
import { ApiError, demoProof, type LendingParams } from "@/lib/api";
import {
  bankConnectPath,
  borrowerStage,
  type DirectLoan,
  inProcess,
  running,
  showWallet,
} from "@/lib/direct";
import { formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import {
  ApplyForm,
  BankPicker,
  BingkaiCtx,
  BuyerWaitCard,
  ChooseProduct,
  DefaultedCard,
  ExpiredCard,
  HubungkanSumber,
  IdentityCard,
  InvoiceApplyForm,
  MembacaLink,
  MulaiLangkah,
  OfferCard,
  PengingatLangkah,
  RakRiwayat,
  RejectedCard,
  RepaidCard,
  RepayingCard,
  RingkasProses,
  ScoringCard,
  type SumberData,
  sedangDibaca,
  VerifyCard,
  WaitingCard,
} from "./borrower-screens";
import { Gerbang } from "./pilih-peran";
import { SaldoRingkas } from "./saldo-ringkas";
import type { Status as TelegramStatus } from "./telegram-panel";
import { useOverview } from "./use-overview";

/**
 * The borrower's three pages: `/beranda` (Home), `/ajukan` (a new request)
 * and `/pengajuan` (the request being prepared or waiting for lenders).
 */
export type HalamanPeminjam = "beranda" | "ajukan" | "pengajuan";

const JUDUL: Record<HalamanPeminjam, { id: string; en: string }> = {
  beranda: { id: "Home", en: "Home" },
  ajukan: { id: "Ajukan", en: "Apply" },
  pengajuan: { id: "Pengajuan", en: "Your request" },
};

/** Level 1, the business side: identity, ask, wait for lenders, repay. */
export function DirectBorrower({
  halaman = "beranda",
}: {
  halaman?: HalamanPeminjam;
}) {
  // Gerbang opens at once with the side seen before; Privy need not have loaded.
  return (
    <Gerbang peran="borrower">
      <Borrowing halaman={halaman} />
    </Gerbang>
  );
}

type IdentityStatus = "pending" | "verified" | "failed";

/** Skipping the reminder step lasts for this browser tab. */
const LEWATI_TG = "lokartha.lewati-pengingat";

/**
 * One component for the three pages, so a request moves between them without
 * reloading its data. `ajukan` goes straight to choosing a loan; a request
 * under way lives on `/pengajuan`; Home summarises and links to it.
 */
function Borrowing({ halaman }: { halaman: HalamanPeminjam }) {
  const ajukan = halaman === "ajukan";
  const lanjut = halaman === "pengajuan";
  const t = useT();
  const { getAccessToken } = usePrivy();
  const router = useRouter();
  const { overview, wallet, error, busy, run, call, clearError, reload } =
    useOverview();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [connect, setConnect] = useState(false);
  // Which requests the Reclaim Builder pages can prove: bank and QRIS for
  // working capital, bank and the e-Faktur invoice for an invoice.
  const [portal, setPortal] = useState({ cashflow: false, invoice: false });
  /** Each source that can also be connected on a verification page. */
  const [portalSumber, setPortalSumber] = useState<
    Partial<Record<"bank" | "qris" | "payroll" | "ideb", boolean>>
  >({});
  const [sumber, setSumber] = useState<SumberData>({
    bank: "none",
    qris: "none",
    invoice: "none",
  });
  const [sourceSites, setSourceSites] =
    useState<LendingParams["sourceSites"]>(null);
  const [identity, setIdentity] = useState<IdentityStatus | null>(null);
  const [demoTools, setDemoTools] = useState(false);
  const [demoIncome, setDemoIncome] = useState(false);
  const [chosen, setChosen] = useState<DirectLoan["product"] | null>(null);
  const [bankStep, setBankStep] = useState<"pick" | "reading" | null>(null);
  // An error belongs to the screen it happened on: moving on or back hides it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the steps are the trigger
  useEffect(() => {
    clearError();
  }, [bankStep, connect, chosen, clearError]);
  /** What the mock bank sent the browser back with, until it is used. */
  const [bankCode, setBankCode] = useState<string | null>(null);
  /** Telegram reminders: undefined while loading, null when not offered. */
  const [telegram, setTelegram] = useState<TelegramStatus | null | undefined>(
    undefined,
  );
  const [lewatiTg, setLewatiTg] = useState(false);
  /** On the welcome list: the borrower opened the identity step. */
  const [bukaIdentitas, setBukaIdentitas] = useState(false);
  const [tgBusy, setTgBusy] = useState(false);
  const [bukaTg, setBukaTg] = useState(false);
  useEffect(() => {
    setLewatiTg(window.sessionStorage.getItem(LEWATI_TG) === "1");
  }, []);

  const loadIdentity = useCallback(
    () =>
      call<{ status: IdentityStatus }>("/identity")
        .then((value) => setIdentity(value.status))
        .catch(() => setIdentity("pending")),
    [call],
  );

  useEffect(() => {
    loadIdentity();
    call<TelegramStatus>("/me/telegram")
      .then(setTelegram)
      .catch(() => setTelegram(null));
    // What can be offered depends on these settings: a failed read (a server
    // restarting, a dropped connection) is tried again instead of leaving
    // every source looking unavailable.
    let batal = false;
    let jeda: number | undefined;
    const baca = (coba: number) => {
      call<LendingParams>("/lending/params")
        .then((params) => {
          if (batal) return;
          // Builder pages are the way in; pasted links (zkFetch) stand in only
          // where no Builder provider is set up.
          const { reclaim } = params.integrations;
          setPortal({
            cashflow: reclaim.bank && reclaim.qris,
            invoice: reclaim.bank && reclaim.invoice === true,
          });
          setPortalSumber({
            bank: reclaim.bank,
            qris: reclaim.qris,
            payroll: reclaim.payroll,
            ideb: reclaim.ideb,
          });
          setConnect(params.sourceSites !== null);
          setSourceSites(params.sourceSites);
          setDemoTools(params.demoTools);
          setDemoIncome(params.demoIncome);
        })
        .catch(() => {
          if (batal || coba >= 6) return;
          jeda = window.setTimeout(() => baca(coba + 1), 1_000 * (coba + 1));
        });
    };
    baca(0);
    return () => {
      batal = true;
      window.clearTimeout(jeda);
    };
  }, [call, loadIdentity]);

  const verifyingId = overview?.borrowing.find(
    (loan) => loan.status === "verifying",
  )?.id;

  const loadSumber = useCallback(async () => {
    if (!(connect || portal.cashflow || portal.invoice) || !verifyingId) return;
    setSumber(await call<SumberData>(`/direct-loans/${verifyingId}/reclaim`));
  }, [call, connect, portal, verifyingId]);
  useEffect(() => {
    if (bankStep === "pick") loadSumber().catch(() => {});
  }, [bankStep, loadSumber]);
  // A read may be going on in the background (the page was left and opened
  // again): ask where the sources stand as soon as there is a request.
  useEffect(() => {
    if (verifyingId) loadSumber().catch(() => {});
  }, [verifyingId, loadSumber]);
  const dibaca = sedangDibaca(sumber).length > 0;
  const tadiDibaca = useRef(false);
  useEffect(() => {
    if (dibaca) {
      tadiDibaca.current = true;
      const id = window.setInterval(() => loadSumber().catch(() => {}), 3_000);
      return () => window.clearInterval(id);
    }
    if (tadiDibaca.current) {
      // Done: the loans move on to the offer by themselves (and tell it);
      // a failed read opens the links again with its reason.
      tadiDibaca.current = false;
      reload();
      if (sumber.failure) setBankStep("pick");
    }
  }, [dibaca, loadSumber, reload, sumber.failure]);

  const confirmingId = overview?.borrowing.find(
    (loan) => loan.status === "confirming",
  )?.id;
  const [buyerLink, setBuyerLink] = useState("");
  useEffect(() => {
    setBuyerLink("");
    if (!confirmingId) return;
    call<{ path: string }>(`/direct-loans/${confirmingId}/buyer-link`)
      .then(({ path }) => setBuyerLink(`${window.location.origin}${path}`))
      .catch(() => {});
  }, [confirmingId, call]);

  // Back from the mock bank: keep the code, and take it out of the address bar.
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("bank_code");
    if (!code) return;
    setBankCode(code);
    window.history.replaceState({}, "", window.location.pathname);
  }, []);

  // Once the request is loaded, collect what the bank allowed and score it.
  useEffect(() => {
    if (!bankCode || !verifyingId) return;
    setBankCode(null);
    setBankStep("reading");
    run("bank-data", async () => {
      const token = await getAccessToken();
      if (!token) throw new ApiError(401, "UNAUTHENTICATED");
      const proofs = await demoProof(token, {
        directLoanId: verifyingId,
        code: bankCode,
      });
      await call(`/direct-loans/${verifyingId}/demo/proof`, {
        // The bank can only be reached after agreeing on the bank list.
        body: { ...proofs, dataConsent: true },
      });
    }).finally(() => setBankStep(null));
  }, [bankCode, verifyingId, run, call, getAccessToken]);

  // Back from the KTP check: the result arrives by callback a moment later.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("kyc") !== "done") {
      return;
    }
    // Didit names the check it sends the browser back from; the server asks
    // Didit about it, in case its message never reached us.
    const sesi = new URLSearchParams(window.location.search).get(
      "verificationSessionId",
    );
    const alamat = sesi
      ? `/identity?session=${encodeURIComponent(sesi)}`
      : "/identity";
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      if (tries >= 15) window.clearInterval(timer);
      call<{ status: IdentityStatus }>(alamat)
        .then((value) => {
          setIdentity(value.status);
          if (value.status !== "pending") {
            window.clearInterval(timer);
            window.history.replaceState({}, "", window.location.pathname);
          }
        })
        .catch(() => {});
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [call]);

  // Ajukan only cares about a request still being prepared: a funded loan does
  // not stop the borrower from asking again. Pengajuan shows that request, or
  // how the last one ended.
  const untukStage = (loans: DirectLoan[]) =>
    ajukan || (lanjut && inProcess(loans).length > 0)
      ? inProcess(loans)
      : loans;
  const tahap = overview
    ? borrowerStage(untukStage(overview.borrowing), dismissed).stage
    : null;
  // Each page sends the borrower once to the page that holds what they have.
  const pindah =
    tahap === null
      ? null
      : ajukan && tahap !== "apply"
        ? "/pengajuan"
        : lanjut && tahap === "apply"
          ? "/ajukan"
          : lanjut &&
              (tahap === "repaying" ||
                tahap === "defaulted" ||
                tahap === "repaid")
            ? "/beranda"
            : null;
  useEffect(() => {
    if (pindah) router.replace(pindah);
  }, [pindah, router]);

  if (!overview || pindah) {
    return (
      <Layar peran="peminjam" judul={t(JUDUL[halaman])}>
        {error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : (
          <Loading label={t("Memuat…", "Loading…")} />
        )}
      </Layar>
    );
  }

  const current = borrowerStage(untukStage(overview.borrowing), dismissed);
  // Funded loans besides the one on screen, reached from the Bayar tab.
  const lainJalan = ajukan
    ? []
    : running(overview.borrowing).filter(
        (loan) => !("loan" in current) || loan.id !== current.loan.id,
      );
  const topUp = () =>
    document.getElementById("saldo")?.scrollIntoView({ behavior: "smooth" });
  const startOver = (loanId: string) => {
    setDismissed(loanId);
    setChosen(null);
  };
  // Nothing asked yet: show what is left to get ready (design Peminjam-Baru).
  const pertama = overview.borrowing.length === 0;
  const pengingat = telegram?.available ? telegram.linked : null;
  const lewati = () => {
    window.sessionStorage.setItem(LEWATI_TG, "1");
    setLewatiTg(true);
    setBukaTg(false);
  };
  const sambungTelegram = async () => {
    setTgBusy(true);
    try {
      const { url } = await call<{ url: string }>("/me/telegram/link", {
        method: "POST",
      });
      window.open(url, "_blank", "noopener");
      // Coming back from Telegram: check whether the link went through.
      const cek = () => {
        call<TelegramStatus>("/me/telegram")
          .then(setTelegram)
          .catch(() => {});
        window.removeEventListener("focus", cek);
      };
      window.addEventListener("focus", cek);
    } catch {
      // The welcome list still offers it; the account page explains errors.
    } finally {
      setTgBusy(false);
    }
  };
  let screen: React.ReactNode;
  if (
    !ajukan &&
    !lanjut &&
    bankStep !== "reading" &&
    (current.stage === "verify" ||
      current.stage === "offer" ||
      current.stage === "confirm" ||
      current.stage === "waiting")
  ) {
    screen = (
      <RingkasProses
        loan={current.loan}
        stage={current.stage}
        onLanjut={() => router.push("/pengajuan")}
      />
    );
  } else
    switch (current.stage) {
      case "apply":
        if (identity === null) {
          screen = <Loading label={t("Memuat…", "Loading…")} />;
        } else if (
          !ajukan &&
          bukaTg &&
          telegram?.available &&
          !telegram.linked
        ) {
          screen = (
            <PengingatLangkah
              busy={tgBusy}
              onSambung={sambungTelegram}
              onLewati={() => {
                setBukaTg(false);
                lewati();
              }}
            />
          );
        } else if (!ajukan && pertama && !bukaIdentitas) {
          // Home for someone with no loan yet (design New user home): the steps
          // stay here, and applying itself lives on the Ajukan tab.
          screen = (
            <MulaiLangkah
              identitas={identity}
              pengingat={pengingat}
              onPilih={(langkah) => {
                if (langkah === "identitas") setBukaIdentitas(true);
                if (langkah === "pengingat") setBukaTg(true);
                // Whatever the landing carried (amount, weeks) goes along.
                if (langkah === "rekening") {
                  router.push(`/ajukan${window.location.search}`);
                }
              }}
            />
          );
        } else if (identity !== "verified") {
          screen = (
            <IdentityCard
              status={identity}
              busy={busy}
              onStart={() =>
                run("identity", async () => {
                  const here = window.location.origin;
                  const session = await call<{ url: string }>(
                    "/identity/session",
                    {
                      // A local http address cannot receive the provider's redirect.
                      body: here.startsWith("https://")
                        ? {
                            returnUrl: `${here}${window.location.pathname}?kyc=done`,
                          }
                        : {},
                    },
                  );
                  window.location.assign(session.url);
                })
              }
              onRefresh={() => run("refresh-identity", loadIdentity)}
              {...(demoTools
                ? {
                    onDemo: () =>
                      run("identity-demo", async () => {
                        await call("/identity/demo", { body: {} });
                        await loadIdentity();
                      }),
                  }
                : {})}
            />
          );
        } else if (
          chosen === null &&
          !ajukan &&
          pertama &&
          telegram?.available &&
          !telegram.linked &&
          !lewatiTg
        ) {
          screen = (
            <PengingatLangkah
              busy={tgBusy}
              onSambung={sambungTelegram}
              onLewati={lewati}
            />
          );
        } else if (chosen === null) {
          screen = (
            <ChooseProduct
              loans={overview.borrowing}
              onLoan={() => setChosen("cashflow")}
              // Only demo mode can check an invoice so far.
              {...(demoIncome ? { onInvoice: () => setChosen("invoice") } : {})}
            />
          );
        } else {
          const send = (body: object) =>
            run("apply", async () => {
              await call("/direct-loans", { body });
              router.push("/pengajuan");
            });
          screen =
            chosen === "invoice" ? (
              <InvoiceApplyForm
                busy={busy}
                onSubmit={send}
                onKembali={() => setChosen(null)}
              />
            ) : (
              <ApplyForm
                busy={busy}
                onSubmit={send}
                onKembali={() => setChosen(null)}
              />
            );
        }
        break;
      case "verify": {
        const id = current.loan.id;
        const invoice = current.loan.product === "invoice";
        const lewatBuilder = invoice ? portal.invoice : portal.cashflow;
        const bukaPortal = (kind: keyof SumberData) => {
          // Opened on the press itself, or the browser blocks it.
          const tab = window.open("", "_blank");
          run("connect", async () => {
            try {
              const session = await call<{ requestUrl: string }>(
                `/direct-loans/${id}/reclaim`,
                { body: { dataConsent: true, kind } },
              );
              if (tab) {
                tab.opener = null;
                tab.location.href = session.requestUrl;
              } else {
                window.location.assign(session.requestUrl);
              }
            } catch (cause) {
              tab?.close();
              throw cause;
            }
            await loadSumber();
          });
        };
        screen =
          bankStep === "reading" ? (
            <ScoringCard invoice={invoice} />
          ) : dibaca && !invoice ? (
            <MembacaLink
              kinds={sedangDibaca(sumber)}
              sejak={sumber.readingSince as string}
            />
          ) : bankStep === "pick" && connect && !invoice ? (
            <HubungkanSumber
              busy={busy}
              sites={sourceSites}
              progress={sumber}
              portal={portalSumber}
              onPortal={bukaPortal}
              onBack={() => setBankStep(null)}
              onSend={(links, tanpaQris) =>
                run("connect", async () => {
                  const kirim = (kind: string, link: string, more = {}) =>
                    call(`/direct-loans/${id}/source-link`, {
                      body: { kind, link, dataConsent: true, ...more },
                    });
                  // Extras ride along with the bank or QRIS link: the server
                  // proves them all at once and counts the credit history.
                  const extras = Object.fromEntries(
                    (["ideb", "payroll"] as const)
                      .filter((kind) => links[kind])
                      .map((kind) => [kind, links[kind] as string]),
                  );
                  const ikut = Object.keys(extras).length > 0 ? { extras } : {};
                  if (links.bank && links.qris) {
                    await call(`/direct-loans/${id}/source-link`, {
                      body: {
                        link: links.bank,
                        qrisLink: links.qris,
                        dataConsent: true,
                        ...ikut,
                      },
                    });
                  } else if (links.bank) {
                    await kirim("bank", links.bank, {
                      ...(tanpaQris ? { withoutQris: true } : {}),
                      ...ikut,
                    });
                  } else if (links.qris) {
                    await kirim("qris", links.qris, ikut);
                  } else {
                    // Only extras: each is kept until the bank arrives.
                    await Promise.all(
                      Object.entries(extras).map(([kind, link]) =>
                        kirim(kind, link),
                      ),
                    );
                  }
                  // The screen moves to the offer by itself once scored.
                  await loadSumber();
                })
              }
            />
          ) : bankStep === "pick" ? (
            <BankPicker
              product={current.loan.product}
              demo={demoIncome}
              progress={sumber}
              {...(lewatBuilder
                ? {
                    portal: {
                      onOpen: bukaPortal,
                      onCheck: () => run("refresh", loadSumber),
                    },
                  }
                : {})}
              busy={busy}
              onSimulate={(bank) =>
                window.location.assign(
                  bankConnectPath({
                    bank,
                    product: current.loan.product,
                    origin: window.location.origin,
                  }),
                )
              }
              onBack={() => setBankStep(null)}
            />
          ) : (
            <VerifyCard
              loan={current.loan}
              available={demoIncome || lewatBuilder || (connect && !invoice)}
              connect={lewatBuilder || (connect && !invoice)}
              busy={busy}
              onPickBank={() => setBankStep("pick")}
              onRefresh={() => run("refresh", async () => {})}
              onCancel={() =>
                run("cancel", async () => {
                  await call(`/direct-loans/${id}/cancel`, { body: {} });
                  setChosen(null);
                  setBankStep(null);
                })
              }
            />
          );
        break;
      }
      case "offer": {
        const id = current.loan.id;
        screen = (
          <OfferCard
            loan={current.loan}
            busy={busy}
            onAccept={() =>
              run("accept", async () => {
                await call(`/direct-loans/${id}/accept`, {
                  body: { accept: true },
                });
              })
            }
            onDecline={() =>
              run("cancel", async () => {
                await call(`/direct-loans/${id}/cancel`, { body: {} });
                setChosen(null);
                setBankStep(null);
              })
            }
          />
        );
        break;
      }
      case "confirm": {
        const id = current.loan.id;
        screen = (
          <BuyerWaitCard
            loan={current.loan}
            link={buyerLink}
            busy={busy}
            onCopy={() => navigator.clipboard.writeText(buyerLink)}
            onRefresh={() => run("refresh", async () => {})}
            onCancel={() =>
              run("cancel", async () => {
                await call(`/direct-loans/${id}/cancel`, { body: {} });
                setChosen(null);
              })
            }
          />
        );
        break;
      }
      case "expired":
        screen = (
          <ExpiredCard
            loan={current.loan}
            onNew={() => startOver(current.loan.id)}
          />
        );
        break;
      case "waiting":
        screen = (
          <WaitingCard
            loan={current.loan}
            busy={busy}
            onCancel={() =>
              run("cancel", async () => {
                await call(`/direct-loans/${current.loan.id}/cancel`, {
                  body: {},
                });
                setChosen(null);
              })
            }
          />
        );
        break;
      case "repaying":
        screen = (
          <RepayingCard
            loan={current.loan}
            busy={busy}
            run={run}
            balance={wallet?.balance ?? null}
            onTopUp={topUp}
          />
        );
        break;
      case "defaulted":
        screen = (
          <DefaultedCard
            loan={current.loan}
            busy={busy}
            run={run}
            balance={wallet?.balance ?? null}
            onTopUp={topUp}
          />
        );
        break;
      case "repaid":
        screen = (
          <RepaidCard
            loan={current.loan}
            onNew={() => startOver(current.loan.id)}
          />
        );
        break;
      case "rejected":
        screen = (
          <RejectedCard
            loan={current.loan}
            onNew={() => startOver(current.loan.id)}
          />
        );
        break;
    }

  const atas = error ? (
    <p className="notice error" role="alert">
      {error}
    </p>
  ) : null;
  const adaBawah =
    (current.stage === "apply" && chosen !== null) ||
    (current.stage === "apply" &&
      overview.borrowing.some((loan) =>
        ["repaid", "rejected", "cancelled"].includes(loan.status),
      )) ||
    lainJalan.length > 0 ||
    (halaman === "beranda" && showWallet(wallet, current.stage));
  const bawah = adaBawah ? (
    <>
      {current.stage === "apply" && chosen !== null ? (
        <button type="button" className="link" onClick={() => setChosen(null)}>
          {t("Pilih yang lain", "Choose another")}
        </button>
      ) : null}
      {current.stage === "apply" ? (
        <RakRiwayat loans={overview.borrowing} />
      ) : null}
      {lainJalan.length > 0 ? (
        <Link className="kartu p lain-jalan" href="/bayar">
          <p className="b">
            {lainJalan.length === 1
              ? t(
                  "Kamu juga punya 1 pinjaman yang berjalan",
                  "You also have 1 loan running",
                )
              : t(
                  `Kamu juga punya ${lainJalan.length} pinjaman yang berjalan`,
                  `You also have ${lainJalan.length} loans running`,
                )}
          </p>
          <p className="kk redup">
            {t("Sisa", "Left to pay")}{" "}
            {formatRupiah(
              lainJalan.reduce((total, loan) => total + loan.outstanding, 0),
            )}
            .{" "}
            {t(
              "Lihat dan bayar cicilannya di tab Bayar.",
              "See and pay them in the Pay tab.",
            )}
          </p>
        </Link>
      ) : null}
      {wallet && halaman === "beranda" && showWallet(wallet, current.stage) ? (
        <SaldoRingkas wallet={wallet} />
      ) : null}
    </>
  ) : null;
  return (
    <BingkaiCtx.Provider value={{ atas, bawah }}>
      {bankStep === "reading" && current.stage !== "verify" ? (
        <ScoringCard invoice={chosen === "invoice"} />
      ) : identity === null && current.stage === "apply" ? (
        <Layar peran="peminjam" judul={t(JUDUL[halaman])}>
          {atas}
          <Loading label={t("Memuat…", "Loading…")} />
        </Layar>
      ) : (
        screen
      )}
    </BingkaiCtx.Provider>
  );
}
