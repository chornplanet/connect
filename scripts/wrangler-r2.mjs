import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseEnv } from "node:util";

const [mode, ...args] = process.argv.slice(2);
const commands = {
  dev: ["dev", "--local"],
  build: ["deploy", "--dry-run", "--outdir=dist"],
  deploy: ["deploy", "--keep-vars"],
};
if (!Object.hasOwn(commands, mode)) throw new Error("Expected dev, build, or deploy.");
if (args.some((arg) => /^(?:-c|--config|--remote|--env|-e)(?:=|$)/.test(arg))) {
  throw new Error("This command selects the Connect config and execution environment.");
}
let local = {};
try {
  local = parseEnv(readFileSync(".env", "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw new Error("Could not load the Connect .env file.");
}
function bucketName(variable, fallback) {
  const value = process.env[variable] ?? local[variable] ?? (mode.startsWith("deploy") ? "" : fallback);
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(value)) {
    throw new Error(`Set ${variable} to an existing R2 bucket name.`);
  }
  return value;
}
const dataBucket = bucketName("R2_DATA_BUCKET", "connect-local-test");
const assetBucket = bucketName("R2_ASSET_BUCKET", "connect-assets-local-test");
if (dataBucket === assetBucket) throw new Error("Use distinct R2 data and asset buckets.");

function localS3(kind) {
  if (mode !== "dev" || (process.env.LOCAL_R2_S3 ?? local.LOCAL_R2_S3) !== "1") return {};
  return {
    local_dev: { experimental_s3_credentials: { accessKeyId: `local-${kind}`, secretAccessKey: `local-${kind}-secret` } },
  };
}

const marker = '"r2_buckets": []';
const bindings = `"r2_buckets": ${JSON.stringify([
  { binding: "DRAMA_CONTENT_BUCKET", bucket_name: dataBucket, ...localS3("data") },
  { binding: "DRAMA_ASSET_BUCKET", bucket_name: assetBucket, ...localS3("asset") },
])}`;
const source = readFileSync("wrangler.jsonc", "utf8");
if (!source.includes(marker)) throw new Error("The R2 binding placeholder is missing from wrangler.jsonc.");
const config = `.wrangler-r2-${randomUUID()}.jsonc`;
writeFileSync(config, source.replace(marker, bindings), { mode: 0o600, flag: "wx" });

function run(binary, args, cwd) {
  const result = spawnSync(binary, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

try {
  if (mode === "deploy") {
    for (const name of [dataBucket, assetBucket]) {
      if (run("wrangler", ["r2", "bucket", "info", name, "--config", config]) !== 0) {
        throw new Error(`Could not verify existing R2 bucket ${name}.`);
      }
    }
  }
  process.exitCode = run("wrangler", [...commands[mode], ...args, "--config", config]);
} finally {
  unlinkSync(config);
}
