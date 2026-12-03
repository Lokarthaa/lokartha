import { createTestIndexer, TestHelpers } from "envio";
import { describe, it } from "vitest";

const CHAIN_ID = 31337;

describe("indexer test harness", () => {
  it("processes a mock event without Docker", async (t) => {
    const indexer = createTestIndexer();
    const [pool, governance] = TestHelpers.Addresses.mockAddresses;
    if (!pool || !governance) throw new Error("mock addresses missing");

    await indexer.process({
      chains: {
        [CHAIN_ID]: {
          simulate: [
            {
              contract: "KoperasiPoolFactory",
              event: "PoolCreated",
              params: {
                koperasiRef: `0x${"11".repeat(32)}`,
                pool,
                governance,
              },
            },
          ],
        },
      },
    });

    t.expect(indexer.chains[CHAIN_ID]?.KoperasiPool.addresses).toContain(pool);
  });
});
