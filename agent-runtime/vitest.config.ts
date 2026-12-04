import { defineConfig } from 'vitest/config'

// Standalone config so `vitest run` here does not pick up the repo-root
// frontend config (jsdom, React plugin, PostCSS) which this package does not install.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
  css: { postcss: { plugins: [] } },
})
