import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drain, type RelayerDeps } from "./drain";
import { startRelayerWorker } from "./worker";

vi.mock("./drain");

const deps = {} as RelayerDeps;
const idle = {
  confirmed: 0,
  reverted: 0,
  retried: 0,
  failed: 0,
  needsReconcile: 0,
};

describe("startRelayerWorker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(drain).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drains on every interval", async () => {
    vi.mocked(drain).mockResolvedValue(idle);
    const worker = startRelayerWorker(deps, 1000);
    await vi.advanceTimersByTimeAsync(3000);
    await worker.stop();
    expect(drain).toHaveBeenCalledTimes(3);
  });

  it("never starts a drain while the previous one is running", async () => {
    let release: () => void = () => {};
    vi.mocked(drain).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(idle);
        }),
    );
    const worker = startRelayerWorker(deps, 1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(drain).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(drain).toHaveBeenCalledTimes(2);
    release();
    await worker.stop();
  });

  it("survives a failing drain and keeps going", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(drain)
      .mockRejectedValueOnce(new Error("database is down"))
      .mockResolvedValue(idle);
    const worker = startRelayerWorker(deps, 1000);
    await vi.advanceTimersByTimeAsync(2000);
    await worker.stop();
    expect(drain).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).not.toContain("database is down");
    log.mockRestore();
  });

  it("stops scheduling after stop() and waits for a drain in progress", async () => {
    let release: () => void = () => {};
    vi.mocked(drain).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(idle);
        }),
    );
    const worker = startRelayerWorker(deps, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.mocked(drain).mock.calls[0]?.[0].signal?.aborted).toBe(false);
    let stopped = false;
    const stopping = worker.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(stopped).toBe(false);
    // The drain in progress is told to stop after its current job.
    const signal = vi.mocked(drain).mock.calls[0]?.[0].signal;
    expect(signal?.aborted).toBe(true);
    release();
    await stopping;
    expect(stopped).toBe(true);
    expect(drain).toHaveBeenCalledTimes(1);
  });
});
