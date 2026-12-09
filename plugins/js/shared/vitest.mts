// The test setup every JavaScript plugin shares: the SDK from this repository
// (packages/sdk) stands in for the published sigil-memory, and the network is
// refused.

import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: { alias: [{ find: /^sigil-memory$/, replacement: here("../../../packages/sdk/src/index.ts") }] },
  test: { include: ["test/**/*.test.ts"], setupFiles: [here("./no-network.ts")], maxWorkers: 3 },
});
