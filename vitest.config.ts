import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(root, "migrations"));
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          r2Buckets: ["DRAMA_CONTENT_BUCKET", "DRAMA_ASSET_BUCKET"],
          serviceBindings: { BUILD_WEBP: "webp-test-builder" },
          workers: [{
            name: "webp-test-builder",
            modules: true,
            scriptPath: path.join(root, "tests/fixtures/webp-test-builder.mjs"),
            r2Buckets: ["DRAMA_CONTENT_BUCKET", "DRAMA_ASSET_BUCKET"],
          }],
          bindings: {
            API_TOKEN: "test-token",
            MCP_DIAGNOSTICS: "off",
            TEST_MIGRATIONS: migrations,
          },
        },
      };
    }),
  ],
  test: {
    setupFiles: ["./tests/apply-migrations.ts"],
  },
});
