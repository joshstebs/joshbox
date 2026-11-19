export const AUTH_ONLY_PAGES = new Set([
  '/',
  '/signin-with-chatgpt',
  '/signout-with-chatgpt',
]);

export function stagingApiResponse(authenticated: boolean): Response {
  const error = authenticated
    ? 'Storage and GPU services are disabled in this staging build.'
    : 'Sign in to your private studio.';
  return Response.json({ error }, {
    status: authenticated ? 503 : 401,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
