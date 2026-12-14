import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { populationNameSnapshotSql, prepareNameKeyBackfill } from "./src/lib/name-key-backfill.ts";

function loadSnapshot(json: string): unknown {
  let result: unknown;
  try {
    result = JSON.parse(json);
  } catch {
    throw new Error("The Wrangler D1 snapshot was not valid JSON.");
  }
  if (!Array.isArray(result) || result.length !== 1 || result[0]?.success !== true) {
    throw new Error("Expected JSON output from one successful Wrangler D1 snapshot query.");
  }
  return result[0].results;
}

function buildSql(json: string) {
  const { report, statements } = prepareNameKeyBackfill(loadSnapshot(json));
  console.log(JSON.stringify(report, null, 2));
  if (!statements) throw new Error("Name key cutover blocked; resolve the reported records explicitly.");
  return statements.map((statement) => `${statement};\n`).join("\n");
}

function applyLocal() {
  const args = ["exec", "wrangler", "d1", "execute", "chornplanet", "--local"];
  const json = execFileSync("pnpm", [...args, "--json", "--command", populationNameSnapshotSql], { encoding: "utf8" });
  const sql = buildSql(json);
  mkdirSync(".wrangler", { recursive: true });
  const directory = mkdtempSync(join(".wrangler", "name-keys-"));
  const file = join(directory, "cutover.sql");
  try {
    writeFileSync(file, sql, { flag: "wx", mode: 0o600 });
    execFileSync("pnpm", [...args, "--file", file], { stdio: ["ignore", "ignore", "ignore"] });
    console.log("Activated normalized name keys on local D1.");
  } finally {
    rmSync(file, { force: true });
    rmdirSync(directory);
  }
}

const [command, input, output, ...rest] = process.argv.slice(2);
try {
  if (command === "snapshot-sql" && !input) {
    console.log(populationNameSnapshotSql);
  } else if (command === "prepare" && input && output && rest.length === 0) {
    writeFileSync(output, buildSql(readFileSync(input, "utf8")), { flag: "wx", mode: 0o600 });
  } else if (command === "apply-local" && !input) {
    applyLocal();
  } else {
    throw new Error("Usage: node prepare_name_keys.ts snapshot-sql | prepare <snapshot.json> <cutover.sql> | apply-local");
  }
} catch (error) {
  // Do not print subprocess output or raw snapshot contents in diagnostics.
  console.error(error instanceof Error && !("status" in error) ? error.message : "Local D1 command failed.");
  process.exitCode = 1;
}
