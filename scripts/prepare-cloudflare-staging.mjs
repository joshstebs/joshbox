#!/usr/bin/env node
/**
 * Derive an intentionally READ-ONLY staging Worker config from the Vite/vinext build.
 * Never routes to a hostname, includes production bindings, or starts GPUs.
 *
 * Run after: pnpm run build:cloudflare
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = resolve('dist/server/wrangler.json');
const output = resolve('dist/server/wrangler.staging.json');
const config = JSON.parse(readFileSync(source, 'utf8'));
if (!config.main || !config.compatibility_date) {
  throw new Error('Missing entrypoint or compatibility date in generated Cloudflare config.');
}
const staging = {
  name: 'joshbox-studio-staging',
  main: config.main,
  compatibility_date: config.compatibility_date,
  compatibility_flags: config.compatibility_flags ?? [],
  workers_dev: false,
  preview_urls: false,
  vars: {
    JOSHBOX_RUNTIME_MODE: 'staging',
    JOSHBOX_PUBLIC_URL: 'https://joshbox-staging.syllabiq.ca',
  },
};
if (config.assets) staging.assets = config.assets;
writeFileSync(output, JSON.stringify(staging, null, 2) + '\n');
console.log('Created read-only staging config (no production storage, secrets, or routes).');
