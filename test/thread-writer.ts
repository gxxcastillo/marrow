// Subprocess entry point for thread-store tests: creates one thread and prints the result.
// usage: bun test/thread-writer.ts <agents-path> <title>
import { createThread } from "../src/thread-store";

const [agentsPath, title] = process.argv.slice(2);
const result = await createThread({ agentsPath }, { title });
console.log(JSON.stringify(result));
process.exit(result.ok ? 0 : 1);
