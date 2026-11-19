import handler from "vinext/server/fetch-handler";
import { accessIdentity } from "../lib/access-auth.mts";
import { AUTH_ONLY_PAGES, stagingApiResponse } from "./cloudflare-staging.mts";

export default {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
    // Wrangler serves built static assets separately. Only these page routes
    // reach Vinext until metered services have their own enforced budgets.
    const { pathname } = new URL(request.url);
    if (!AUTH_ONLY_PAGES.has(pathname) || !["GET", "HEAD"].includes(request.method)) {
      const identity = await accessIdentity(request.headers.get("cf-access-jwt-assertion"));
      return stagingApiResponse(Boolean(identity));
    }

    // Only Vercel can attach trusted Vercel workload credentials.
    if (request.headers.has("x-vercel-oidc-token")) {
      const headers = new Headers(request.headers);
      headers.delete("x-vercel-oidc-token");
      request = new Request(request, { headers });
    }
    return handler.fetch(request, env, ctx);
  },
};
