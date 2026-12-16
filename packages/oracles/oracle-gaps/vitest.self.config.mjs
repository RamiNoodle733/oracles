import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// A bounded starting point for self-checks. The full config includes the
// expensive end-to-end owner; use it explicitly when checking CLI orchestration.
export default defineConfig({
  test: {
    root: dirname(fileURLToPath(import.meta.url)),
    include: [
      `gap-report-path-spelling-oracle.property.test.mjs`,
      `gap-report-subprocess-oracle.property.test.mjs`,
      `gap-report-path-operations-oracle.property.test.mjs`,
      `gap-report-session-oracle.property.test.mjs`,
      `gap-report-schedule-oracle.property.test.mjs`,
      `gap-report-plan-oracle.property.test.mjs`,
      `gap-report-copies-oracle.property.test.mjs`,
    ],
    environment: `node`,
    coverage: { enabled: false },
    maxWorkers: 1,
  },
})
