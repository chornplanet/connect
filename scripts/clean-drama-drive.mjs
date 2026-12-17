import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { mkdtemp, readdir, realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { getPlatformProxy, unstable_readConfig } from "wrangler";

const driveRoot = "/mnt/g/My Drive/Chorn Planet/drama";
const trailerSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const contentTypes = { webp: "image/webp", open_graph: "image/png", video: "video/mp4" };

async function readDirectory(directory) {
  try {
    if (await realpath(directory) !== directory) throw new Error(`Directory resolves to a different path: ${directory}`);
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

export async function cleanTrailer(root, { drama_trailer_id: trailer, year }, apply, canRemove = async () => true) {
  if (!trailerSlug.test(trailer) || !Number.isInteger(year) || year < 1 || year > 9999) {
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
      if (!entry.isFile() || !kind || !await canRemove(path, kind)) {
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

async function postWebp(action, trailer, token) {
  const url = new URL(`https://connect.chornplanet.com/v1/build_webp/${action}/${encodeURIComponent(trailer)}`);
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`${action} returned HTTP ${response.status}. Drive files were not removed.`);
  const { data } = await response.json();
  const results = data?.results;
  if (!Array.isArray(results) || results.length > 1 || results.some((item) => item.drama_trailer_id !== trailer)) {
    throw new Error(`${action} returned an unexpected trailer result. Drive files were not removed.`);
  }
  return results[0];
}

async function matchesUploadedFile(assets, path, kind) {
  const key = `drama/${relative(driveRoot, path)}`;
  const object = await assets.head(key);
  if (!object?.size || object.customMetadata?.deleted_at || object.httpMetadata?.contentType !== contentTypes[kind] ||
      object.size !== (await stat(path)).size || !/^[0-9a-f]{32}$/.test(object.etag)) return false;
  const hash = createHash("md5");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex") === object.etag;
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  const [mode = "--dry-run", selector, trailer] = args;
  if (!["--dry-run", "--apply"].includes(mode) ||
      (args.length > 1 && (args.length !== 3 || selector !== "--trailer" || !trailerSlug.test(trailer)))) {
    throw new Error("Usage: pnpm clean:webp [--dry-run | --apply] [--trailer <trailer-slug>]");
  }
  const apply = mode === "--apply";
  const finalize = apply && trailer !== undefined;
  const token = process.env.API_TOKEN;
  let bucket;
  if (finalize) {
    if (!token) throw new Error("Set API_TOKEN to the production Connect Bearer token before applying scoped cleanup.");
    let local = {};
    try {
      local = parseEnv(readFileSync(".env", "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    bucket = process.env.R2_ASSET_BUCKET ?? local.R2_ASSET_BUCKET;
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? "")) throw new Error("Set R2_ASSET_BUCKET to the production asset bucket.");
  }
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
      ...(bucket && { r2_buckets: [{ binding: "ASSETS", bucket_name: bucket, remote: true }] }),
    }), { flag: "wx", mode: 0o600 });
    proxy = await getPlatformProxy({ configPath, persist: false });
    if (finalize) {
      const result = await postWebp("start", trailer, token);
      if (result && !result.is_created_webp_open_graph) {
        throw new Error(`Media finalization: ${result.error?.code ?? result.status}. Drive files were not removed.`);
      }
    }
    const select = `SELECT drama_trailer_id, year FROM drama_trailers
      WHERE deleted_at IS NULL AND is_created_webp_open_graph = 1`;
    const query = trailer === undefined ? proxy.env.DB.prepare(`${select} ORDER BY id`)
      : proxy.env.DB.prepare(`${select} AND drama_trailer_id = ?`).bind(trailer);
    const { results } = await query.all();
    if (finalize) {
      if (results.length !== 1) throw new Error("Trailer media is not marked complete. Drive files were not removed.");
      const result = await postWebp("clean_images", trailer, token);
      if (result?.status !== "cleaned" && result?.status !== "skipped") {
        throw new Error(`R2 cleanup: ${result?.error?.code ?? "no successful result"}. Drive files were not removed.`);
      }
    }
    console.log(`${apply ? "Apply" : "Dry run"}: ${results.length} completed D1 trailer(s) under ${driveRoot}.`);
    for (const row of results) {
      try {
        let retained = 0;
        const canRemove = finalize ? async (path, kind) => {
          const uploaded = await matchesUploadedFile(proxy.env.ASSETS, path, kind);
          if (!uploaded) retained++;
          return uploaded;
        } : undefined;
        const totals = await cleanTrailer(driveRoot, row, apply, canRemove);
        console.log(JSON.stringify(finalize ? { ...totals, retained_unverified: retained } : totals));
        if (retained) process.exitCode = 1;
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
