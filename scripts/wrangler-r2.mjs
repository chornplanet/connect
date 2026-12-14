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
const name = process.env.R2_DATA_BUCKET ?? local.R2_DATA_BUCKET ?? (mode === "deploy" ? "" : "connect-local-test");
if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) {
  throw new Error("Set R2_DATA_BUCKET to an existing R2 bucket name.");
}

const source = readFileSync("wrangler.jsonc", "utf8");
const marker = '"r2_buckets": []';
if (!source.includes(marker)) throw new Error("The R2 binding placeholder is missing from wrangler.jsonc.");
const config = `.wrangler-r2-${randomUUID()}.jsonc`;
writeFileSync(config, source.replace(marker, `"r2_buckets": ${JSON.stringify([
  { binding: "DRAMA_CONTENT_BUCKET", bucket_name: name },
])}`), { mode: 0o600, flag: "wx" });
try {
  if (mode === "deploy") {
    const check = spawnSync("wrangler", ["r2", "bucket", "info", name, "--config", config], { stdio: "inherit" });
    if (check.error || check.status !== 0) throw new Error("Could not verify the existing R2 deployment bucket.");
  }
  const result = spawnSync("wrangler", [...commands[mode], ...args, "--config", config], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  unlinkSync(config);
}
