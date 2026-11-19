import handler from "vinext/server/fetch-handler";
import { accessIdentity } from "../lib/access-auth.mts";
import { withMeteredMedia } from "../lib/storage";
import { AUTH_ONLY_PAGES, stagingApiResponse } from "./cloudflare-staging.mts";

export default {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
    const metered = env.JOSHBOX_RUNTIME_MODE === "metered" && env.MEDIA_BUDGET && env.MEDIA_BUCKET
      ? { budget: env.MEDIA_BUDGET, bucket: env.MEDIA_BUCKET }
      : null;
    // Without both metered bindings and an explicit opt-in, only pages reach the app.
    const { pathname } = new URL(request.url);
    if (!metered && (!AUTH_ONLY_PAGES.has(pathname) || !["GET", "HEAD"].includes(request.method))) {
      const identity = await accessIdentity(request.headers.get("cf-access-jwt-assertion"));
      return stagingApiResponse(Boolean(identity));
    }

    // Only Vercel can attach trusted Vercel workload credentials.
    if (request.headers.has("x-vercel-oidc-token")) {
      const headers = new Headers(request.headers);
      headers.delete("x-vercel-oidc-token");
      request = new Request(request, { headers });
    }
    if (metered) return withMeteredMedia(metered, () => handler.fetch(request, env, ctx));
    return handler.fetch(request, env, ctx);
  },
};
