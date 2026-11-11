import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

export default defineConfig({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    miniflare: { bindings: {
      BRIDGE_SECRET: 'ab'.repeat(32),
      CONFIG_ENCRYPTION_KEY: 'cd'.repeat(32),
      FORUM_ORIGIN: 'https://forum.example',
    } },
  })],
  test: { include: ['runtime/*.spec.mjs'], fileParallelism: false },
});
