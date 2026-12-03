// `bun run demo`: the whole loan story on a throwaway local chain and database.
import { runDemo } from "../src/demo/run";
import { SCENARIOS } from "../src/demo/scenarios";
import { startDemoStack } from "../src/demo/stack";

try {
  const stack = await startDemoStack();
  try {
    const results = await runDemo(stack, SCENARIOS);
    process.exitCode = results.every((result) => result.ok) ? 0 : 1;
  } finally {
    await stack.stop();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
