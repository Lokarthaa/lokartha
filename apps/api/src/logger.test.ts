import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "./logger";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logger.info", () => {
  it("writes one JSON line with the event and fields", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    logger.info("thing_happened", { count: 2 });
    const line = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(line).toMatchObject({
      level: "info",
      event: "thing_happened",
      count: 2,
    });
  });

  it("does not let fields overwrite event or level", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    logger.info("real_event", { event: "fake", level: "debug" });
    const line = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(line.event).toBe("real_event");
    expect(line.level).toBe("info");
  });
});
