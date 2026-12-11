import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.property.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 30000,
  },
})
