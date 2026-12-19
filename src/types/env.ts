import type { DramaWrites } from "../services/drama-writes";

export interface AppEnv {
  DB: D1Database;
  DRAMA_CONTENT_BUCKET?: R2Bucket;
  DRAMA_ASSET_BUCKET?: R2Bucket;
  DRAMA_WRITES: DurableObjectNamespace<DramaWrites>;
  API_TOKEN: string;
  HUB_URL?: string;
  HUB_JOB_TOKEN?: string;
  HUB_CALLBACK_TOKEN?: string;
  HUB_ACCESS_CLIENT_ID?: string;
  HUB_ACCESS_CLIENT_SECRET?: string;
  MCP_PUBLIC_ORIGIN?: string;
  MCP_DIAGNOSTICS?: string;
  OAUTH_KV: KVNamespace;
  OAUTH_RATE_LIMITER: RateLimit;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  WONDERGATE_GITHUB_CLIENT_ID?: string;
  WONDERGATE_GITHUB_CLIENT_SECRET?: string;
  MCP_GITHUB_ADMINS?: string;
  MCP_DOT_READ_TOKEN?: string;
  MCP_ALLOWED_ORIGINS?: string;
}

export interface AppVariables {
  requestId: string;
}

export type AppContext = {
  Bindings: AppEnv;
  Variables: AppVariables;
};

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {}
  }
}
