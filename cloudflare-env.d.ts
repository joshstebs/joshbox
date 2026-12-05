declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    BUCKET?: R2Bucket;
    JOSHBOX_RUNTIME_MODE?: string;
    MEDIA_BUDGET?: D1Database;
    MEDIA_BUCKET?: R2Bucket;
    GCP_INSTANCE_PROJECT?: string;
    GCP_INSTANCE_ZONE?: string;
    GCP_INSTANCE_NAME?: string;
    GCP_SERVICE_ACCOUNT_JSON?: string;
    GCP_MAX_RUNTIME_MINUTES?: string;
    GCP_HOURLY_USD?: string;
    GCP_BILLING_API_KEY?: string;
  }
}
