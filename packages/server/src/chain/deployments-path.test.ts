import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readDeployments } from "./deployments";

const ROOT = join(import.meta.dirname, "../../../..");
const FILE = "contracts/deployments/84532.json";

describe("a relative deployments path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is found from the repository root and from inside apps/web", () => {
    for (const cwd of [ROOT, join(ROOT, "apps/web")]) {
      vi.spyOn(process, "cwd").mockReturnValue(cwd);
      expect(readDeployments(FILE).chainId).toBe(84532);
    }
  });

  it("still fails by name when no such file exists", () => {
    expect(() => readDeployments("contracts/deployments/none.json")).toThrow(
      "contracts/deployments/none.json",
    );
  });
});
