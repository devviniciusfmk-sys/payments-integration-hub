import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      graphql: fileURLToPath(
        new URL("./node_modules/graphql/index.mjs", import.meta.url),
      ),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    // The Docker suite needs independent pre-start proof for Mongo and Ryuk.
    exclude: ["tests/validators-mongo.test.ts"],
    fileParallelism: false,
  },
});
