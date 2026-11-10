import test from 'node:test';
import assert from 'node:assert/strict';
import { wifConfig, wifStsBody } from '../lib/wif.mts';

const provider = 'projects/1022729857331/locations/global/workloadIdentityPools/vercel/providers/vercel';
const account = 'joshbox-instance-control@project-1c4c68c8-0b14-481a-80a.iam.gserviceaccount.com';

test('a complete, well-formed federation config is accepted', () => {
  const config = wifConfig({ GCP_WIF_PROVIDER: provider, GCP_WIF_SERVICE_ACCOUNT: account, VERCEL_OIDC_TOKEN: 'token' });
  assert.deepEqual(config, { provider, account, oidc: 'token' });
  assert.equal(wifStsBody(config).audience, '//iam.googleapis.com/' + provider);
});

test('partial or malformed federation configs are refused', () => {
  assert.equal(wifConfig({ GCP_WIF_PROVIDER: provider }), null);
  assert.equal(wifConfig({ GCP_WIF_PROVIDER: provider, GCP_WIF_SERVICE_ACCOUNT: account }), null);
  assert.equal(wifConfig({ GCP_WIF_PROVIDER: 'projects/1/evil', GCP_WIF_SERVICE_ACCOUNT: account, VERCEL_OIDC_TOKEN: 't' }), null);
  assert.equal(wifConfig({ GCP_WIF_PROVIDER: provider, GCP_WIF_SERVICE_ACCOUNT: 'not-a-service-account', VERCEL_OIDC_TOKEN: 't' }), null);
});
