// Keyless Google Cloud auth: Vercel OIDC -> Google STS -> the instance-control
// service account. The organisation forbids service-account keys, so this is
// the only supported way to give the deployed app start/stop permission.
export type WifConfig = { provider: string; account: string; oidc: string } | null;
export type WifEnv = {
  GCP_WIF_PROVIDER?: string;
  GCP_WIF_SERVICE_ACCOUNT?: string;
  VERCEL_OIDC_TOKEN?: string;
};

const PROVIDER = /^projects\/\d+\/locations\/global\/workloadIdentityPools\/[\w-]+\/providers\/[\w-]+$/;
const ACCOUNT = /^[\w.-]+@[\w.-]+\.iam\.gserviceaccount\.com$/;

export function wifConfig(env: WifEnv): WifConfig {
  const provider = env.GCP_WIF_PROVIDER;
  const account = env.GCP_WIF_SERVICE_ACCOUNT;
  const oidc = env.VERCEL_OIDC_TOKEN;
  if (!provider || !account || !oidc) return null;
  if (!PROVIDER.test(provider) || !ACCOUNT.test(account)) return null;
  return { provider, account, oidc };
}

type RequestHeaders = { headers?: { get(name: string): string | null } };

/** Vercel supplies the runtime OIDC token on the incoming request, not in the
 *  process environment. Prefer the header, accept the build-time env fallback,
 *  and never return a blank value or expose the token. */
export function requestOidcToken(request?: RequestHeaders | null, fallback?: string | null): string | undefined {
  const header = request?.headers?.get('x-vercel-oidc-token');
  if (typeof header === 'string' && header.trim()) return header.trim();
  const env = typeof fallback === 'string' ? fallback.trim() : '';
  return env || undefined;
}

export const wifStsBody = (wif: NonNullable<WifConfig>) => ({
  grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
  audience: '//iam.googleapis.com/' + wif.provider,
  scope: 'https://www.googleapis.com/auth/cloud-platform',
  requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
  subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
  subject_token: wif.oidc,
});
