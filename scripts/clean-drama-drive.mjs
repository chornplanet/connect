import { mkdtemp, readdir, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPlatformProxy, unstable_readConfig } from "wrangler";

const driveRoot = "/mnt/g/My Drive/Chorn Planet/drama";

async function readDirectory(directory) {
  try {
    if (await realpath(directory) !== directory) throw new Error(`Directory resolves to a different path: ${directory}`);
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export async function cleanTrailer(root, { drama_trailer_id: trailer, year }, apply) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trailer) || !Number.isInteger(year) || year < 1 || year > 9999) {
    throw new Error("Invalid D1 trailer identity.");
  }
  const totals = { drama_trailer_id: trailer, webp: 0, open_graph: 0, video: 0, directories: 0 };
  async function cleanDirectory(directory, openGraph) {
    const entries = await readDirectory(directory);
    if (!entries) return true;
    let empty = true;
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = entry.name.toLowerCase();
      if (entry.isDirectory() && name !== "ep2") {
        if (!await cleanDirectory(path, openGraph || name === "open_graph")) empty = false;
        continue;
      }
      const extension = extname(name);
      const kind = { ".webp": "webp", ".mp4": "video" }[extension] ??
        (extension === ".png" && openGraph ? "open_graph" : null);
      if (!entry.isFile() || !kind) {
        empty = false;
        continue;
      }
      if (apply) await unlink(path);
      totals[kind]++;
    }
    if (empty) {
      if (apply) await rmdir(directory);
      totals.directories++;
    }
    return empty;
  }
  await cleanDirectory(join(root, `life-story-${year + 543}`, trailer), false);
  return totals;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const [mode = "--dry-run"] = args;
  if (args.length > 1 || !["--dry-run", "--apply"].includes(mode)) {
    throw new Error("Usage: pnpm clean:webp [--dry-run | --apply]");
  }
  const apply = mode === "--apply";
  if (!await readDirectory(driveRoot)) throw new Error(`Drama Drive directory is unavailable: ${driveRoot}`);
  const worker = unstable_readConfig({ config: "wrangler.jsonc" });
  const db = worker.d1_databases.find(({ binding }) => binding === "DB");
  if (!db?.database_id) throw new Error("Connect's D1 database is not configured.");
  const temporary = await mkdtemp(join(tmpdir(), "connect-clean-webp-"));
  const configPath = join(temporary, "wrangler.json");
  let proxy;
  try {
    await writeFile(configPath, JSON.stringify({
      name: "connect-webp-cleanup",
      compatibility_date: worker.compatibility_date,
      d1_databases: [{ binding: "DB", database_id: db.database_id, database_name: db.database_name, remote: true }],
    }), { flag: "wx", mode: 0o600 });
    proxy = await getPlatformProxy({ configPath, persist: false });
    const { results } = await proxy.env.DB.prepare(`SELECT drama_trailer_id, year FROM drama_trailers
      WHERE deleted_at IS NULL AND is_created_webp_open_graph = 1 ORDER BY id`).all();
    console.log(`${apply ? "Apply" : "Dry run"}: ${results.length} completed D1 trailer(s) under ${driveRoot}.`);
    for (const row of results) {
      try {
        console.log(JSON.stringify(await cleanTrailer(driveRoot, row, apply)));
      } catch (error) {
        console.error(`${row.drama_trailer_id}: ${error.message}`);
        process.exitCode = 1;
      }
    }
  } finally {
    try {
      await proxy?.dispose();
    } finally {
      try {
        await unlink(configPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await rmdir(temporary);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
