/**
 * Runs `work` and logs how long it took as one JSON line
 * (`{"event":"step_timing","step":"prove:bank","ms":9812,"ok":true}`), so a
 * slow read can be traced to the step that holds it up, here and on Vercel.
 */
export async function timed<T>(
  step: string,
  work: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  let ok = false;
  try {
    const value = await work();
    ok = true;
    return value;
  } finally {
    console.info(
      JSON.stringify({
        event: "step_timing",
        step,
        ms: Math.round(performance.now() - start),
        ok,
      }),
    );
  }
}
