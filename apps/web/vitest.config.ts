import { defineConfig } from 'vitest/config'
import viteReact from '@vitejs/plugin-react'

// Vitest gets its own config on purpose.
//
// The app's vite.config.ts loads the TanStack Start plugin, whose
// `configureVitest` hook calls `defineCacheKeyGenerator`. Vitest 4 renamed
// that hook argument to `experimental_defineCacheKeyGenerator`, so loading
// the full app config under Vitest throws
// "TypeError: defineCacheKeyGenerator is not a function" before any test runs.
//
// Unit tests here cover plain modules and components, which need neither the
// SSR environment nor the router plugin, so we keep this config minimal.
export default defineConfig({
  plugins: [viteReact()],
  resolve: { tsconfigPaths: true },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    globals: true,
  },
})
