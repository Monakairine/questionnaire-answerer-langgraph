import { defineConfig } from "vitest/config";

// Tests are offline and free. The evaluation against the real API lives in evals/ (`npm run eval`).
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
  },
});
