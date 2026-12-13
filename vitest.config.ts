import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['.agents/**', 'node_modules/**', '.dist/**'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
})
