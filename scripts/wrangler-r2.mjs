import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseEnv } from "node:util";
import { resolve } from "node:path";

const [mode, ...args] = process.argv.slice(2);
const commands = {
  dev: ["dev", "--local"],
  build: ["deploy", "--dry-run", "--outdir=dist"],
  deploy: ["deploy", "--keep-vars"],
  "build-webp": ["deploy", "--dry-run", `--outdir=${resolve("dist/build-webp")}`],
  "deploy-webp": ["deploy", "--keep-vars"],
};
if (!Object.hasOwn(commands, mode)) throw new Error("Expected dev, build, deploy, build-webp, or deploy-webp.");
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

const marker = '"r2_buckets": []';
const bindings = `"r2_buckets": ${JSON.stringify([
  { binding: "DRAMA_CONTENT_BUCKET", bucket_name: dataBucket },
  { binding: "DRAMA_ASSET_BUCKET", bucket_name: assetBucket },
])}`;
const configs = [];
let pythonStage;
const pythonLinks = [];
function boundConfig(directory, destination = directory) {
  const source = readFileSync(resolve(directory, "wrangler.jsonc"), "utf8");
  if (!source.includes(marker)) throw new Error(`The R2 binding placeholder is missing from ${directory}/wrangler.jsonc.`);
  const config = resolve(destination, `.wrangler-r2-${randomUUID()}.jsonc`);
  writeFileSync(config, source.replace(marker, bindings), { mode: 0o600, flag: "wx" });
  configs.push(config);
  return config;
}

function run(binary, args, cwd) {
  const result = spawnSync(binary, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function pythonConfig() {
  const directory = resolve("image-processing");
  const synced = run("uv", ["run", "--locked", "pywrangler", "sync"], directory);
  if (synced !== 0) throw new Error("Could not prepare Python Worker dependencies.");
  // Wrangler recursively scans the entrypoint directory for Python files. Stage
  // only the entrypoint and vendored dependencies, excluding native virtualenvs.
  mkdirSync(".wrangler", { recursive: true });
  pythonStage = mkdtempSync(resolve(".wrangler", "build-webp-"));
  for (const name of ["build_webp.py", "python_modules"]) {
    const link = resolve(pythonStage, name);
    symlinkSync(resolve(directory, name), link);
    pythonLinks.push(link);
  }
  return boundConfig(directory, pythonStage);
}

try {
  const pythonOnly = mode.endsWith("-webp");
  const config = pythonOnly ? pythonConfig() : boundConfig(".");
  if (mode.startsWith("deploy")) {
    for (const name of [dataBucket, assetBucket]) {
      if (run("wrangler", ["r2", "bucket", "info", name, "--config", config]) !== 0) {
        throw new Error(`Could not verify existing R2 bucket ${name}.`);
      }
    }
  }
  const configArgs = ["--config", config];
  if (mode === "dev") configArgs.push("--config", pythonConfig());
  process.exitCode = run("wrangler", [...commands[mode], ...args, ...configArgs]);
} finally {
  for (const config of configs) unlinkSync(config);
  for (const link of pythonLinks) unlinkSync(link);
  if (pythonStage) rmdirSync(pythonStage);
}
