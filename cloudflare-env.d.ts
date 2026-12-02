declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    BUCKET?: R2Bucket;
    JOSHBOX_RUNTIME_MODE?: string;
    JOSHBOX_BACKGROUND_ARCHIVE?: string;
    MEDIA_BUDGET?: D1Database;
    MEDIA_BUCKET?: R2Bucket;
  }
}
