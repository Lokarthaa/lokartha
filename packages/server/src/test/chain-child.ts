// Run by chain.test.ts under bun: starts a test chain, reports the anvil pid
// and waits to be killed, so the test can check that anvil goes with it.
import { testChain } from "./chain";

const chain = await testChain();
console.log(JSON.stringify({ pid: chain.pid }));
setInterval(() => {}, 1_000);
