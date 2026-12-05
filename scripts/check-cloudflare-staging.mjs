#!/usr/bin/env node
/**
 * Fail closed if the staging deployment could touch production resources.
 * Staging is UI-only until dedicated test D1/R2, secrets, and tests are set up.
 */
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const conf = JSON.parse(readFileSync('dist/server/wrangler.staging.json', 'utf8'));
assert.equal(conf.name, 'joshbox-studio-staging');
assert.equal(conf.workers_dev, false);
assert.equal(conf.preview_urls, false);
assert.equal(conf.vars?.JOSHBOX_RUNTIME_MODE, 'staging');
assert.equal(conf.vars?.JOSHBOX_PUBLIC_URL, 'https://joshbox-staging.syllabiq.ca');
assert.ok(typeof conf.main === 'string' && conf.main.length);
const forbidden = ['route','routes','env','account_id','zone_id','d1_databases','r2_buckets',
  'kv_namespaces','services','durable_objects','queues','hyperdrive','vectorize','workflows',
  'triggers','tail_consumers','unsafe','secrets','secrets_store_secrets'];
for (const key of forbidden) assert.ok(!(key in conf), 'Forbidden staging config key: ' + key);
assert.deepEqual(Object.keys(conf.vars).sort(), ['JOSHBOX_PUBLIC_URL','JOSHBOX_RUNTIME_MODE']);
assert.ok(!JSON.stringify(conf).includes('joshbox-private-media'));
console.log('Verified isolated staging Worker config, no production bindings or routes.');
