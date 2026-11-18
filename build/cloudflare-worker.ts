import handler from "vinext/server/fetch-handler";

export default {
  fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
    // Only Vercel can attach trusted Vercel workload credentials. On this
    // host the same header would come from the caller.
    if (request.headers.has("x-vercel-oidc-token")) {
      const headers = new Headers(request.headers);
      headers.delete("x-vercel-oidc-token");
      request = new Request(request, { headers });
    }
    return handler.fetch(request, env, ctx);
  },
};
