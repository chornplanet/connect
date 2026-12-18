import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { openAsBlob, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { getPlatformProxy, unstable_readConfig } from "wrangler";

const groups = { square: 1, desktop: 1, verticals: 10 };
const maxManifestBytes = 512 * 1024;
const assetSuffix = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;
const trailerSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const driveRoot = "/mnt/g/My Drive/Chorn Planet";

function assetKey(src, directory, extension) {
  const prefix = `/assets/${directory}/`;
  if (typeof src !== "string" || !src.startsWith(prefix) || !assetSuffix.test(src.slice(prefix.length)) || !src.endsWith(extension)) {
    throw new Error("Invalid asset path in the R2 manifest.");
  }
  return src.slice("/assets/".length);
}

async function readObject(bucket, key, max) {
  const object = await bucket.get(key);
  if (object && object.size > 0 && object.size <= max && !object.customMetadata?.deleted_at) {
    return Buffer.from(await object.arrayBuffer());
  }
  await object?.body.cancel();
  throw new Error(`Object missing, deleted, empty or too large: ${key}`);
}

function buildPlan(manifest, trailer, directory) {
  if (manifest.drama_trailer_id !== trailer) throw new Error("R2 manifest identity does not match the D1 trailer.");
  const jobs = Object.entries(groups).flatMap(([group, count]) => {
    const images = manifest.image?.[group];
    if (!Array.isArray(images) || images.length !== count) throw new Error(`Invalid ${group} image group.`);
    return images.map((image, index) => ({
      group,
      index,
      source: assetKey(image.src, directory, ".png"),
      variants: (group === "desktop" ? ["mobile", "thumbnail", "desktop", "open_graph"] : ["mobile", "thumbnail", "desktop"])
        .map((name) => {
          const format = name === "open_graph" ? "png" : "webp";
          return { key: assetKey(image[name]?.src, directory, `.${format}`), contentType: `image/${format}` };
        }),
    }));
  });
  const sources = new Set(jobs.map(({ source }) => source));
  const targets = jobs.flatMap(({ variants }) => variants.map(({ key }) => key));
  if (new Set(targets).size !== targets.length || targets.some((key) => sources.has(key))) {
    throw new Error("Conflicting destinations in the R2 manifest.");
  }
  return jobs;
}

function validObject(object, contentType) {
  return object && object.size > 0 && object.httpMetadata?.contentType === contentType && !object.customMetadata?.deleted_at;
}

async function videoAsset(env, trailer, directory) {
  const manifest = JSON.parse(await readObject(env.DATA, `${directory}/video.json`, maxManifestBytes));
  const videos = manifest.vdo?.short;
  if (manifest.drama_trailer_id !== trailer || !Array.isArray(videos) || videos.length !== 1 ||
      videos[0]?.ratio !== "9:16" || videos[0]?.category !== "intro") {
    throw new Error("Invalid intro video in the R2 manifest.");
  }
  const key = assetKey(videos[0].src, directory, ".mp4");
  if (!key.startsWith(`${directory}/video/`)) throw new Error("Invalid intro video destination.");
  return { key, contentType: "video/mp4" };
}

async function localAsset(root, { key, contentType }) {
  const expected = join(root, key);
  let file;
  try {
    file = await realpath(expected);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    throw new Error(`Missing local file: ${key}`);
  }
  if (file !== expected || !(await stat(file)).isFile()) {
    throw new Error(`Invalid local file: ${key}`);
  }
  const body = await openAsBlob(file, { type: contentType });
  if (body.size === 0) throw new Error(`Empty local file: ${key}`);
  if (contentType === "video/mp4") {
    const header = Buffer.from(await body.slice(0, 12).arrayBuffer());
    if (header.length !== 12 || header.toString("ascii", 4, 8) !== "ftyp") {
      throw new Error(`Invalid MP4 file: ${key}`);
    }
  }
  return { key, contentType, body };
}

export async function uploadBatch(assets, root, batch, totals) {
  const files = [];
  for (const asset of batch) {
    try {
      files.push(await localAsset(root, asset));
    } catch (error) {
      totals.failed++;
      console.error(`${asset.key}: ${error.message}`);
    }
  }
  for (const [index, { key, contentType, body }] of files.entries()) {
    try {
      const saved = await assets.put(key, body, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType },
      });
      const verified = saved && await assets.head(key);
      if (!verified || verified.etag !== saved.etag || verified.size !== body.size || !validObject(verified, contentType)) {
        throw new Error(`Upload could not be verified: ${key}. Review the object and retry.`);
      }
      totals.uploaded++;
    } catch (error) {
      totals.failed += files.length - index;
      console.error(`${key}: ${error.message}`);
      return;
    }
  }
}

function encode(task) {
  const encoded = spawnSync("uv", ["run", "--project", "image-processing", "--locked", "python", "image-processing/build_webp.py"], {
    input: JSON.stringify(task) + "\n", encoding: "utf8", timeout: 120_000,
  });
  if (encoded.error) throw encoded.error;
  if (encoded.status !== 0) throw new Error(encoded.stderr.trim() || "The Python encoder failed.");
  const results = JSON.parse(encoded.stdout);
  if (!Array.isArray(results)) throw new Error("The Python encoder returned an unexpected result.");
  return results;
}

async function stageTrailer(env, trailer, directory, upload, requireSources = false) {
  const manifest = JSON.parse(await readObject(env.DATA, `${directory}/image.json`, maxManifestBytes));
  const jobs = buildPlan(manifest, trailer, directory);
  const task = { manifest, directory, trailer };
  let video;
  if (requireSources) {
    video = await videoAsset(env, trailer, directory);
    const missing = encode({ ...task, preflight: true });
    try {
      await localAsset(await realpath(driveRoot), video);
    } catch {
      missing.push(video.key);
    }
    if (missing.length) throw new Error(`Missing or invalid Drive sources: ${missing.join(", ")}`);
  }
  const totals = { staged: 0, already_staged: 0, already_uploaded: 0, failed: 0 };
  if (upload) totals.uploaded = 0;
  const batch = [];
  for (const { group, index, source, variants } of jobs) {
    const missing = [];
    const uploaded = await Promise.all(variants.map(({ key }) => env.ASSETS.head(key)));
    for (const [position, { key, contentType }] of variants.entries()) {
      const target = uploaded[position];
      if (!target) {
        missing.push({ key, contentType });
      } else if (validObject(target, contentType)) {
        totals.already_uploaded++;
      } else {
        totals.failed++;
        console.error(`Invalid object already in R2: ${key}`);
      }
    }
    if (!missing.length) continue;
    try {
      const results = encode({ ...task, group, index, missing: missing.map(({ key }) => key) });
      const staged = new Map(results.map(({ key, status }) => [key, status]));
      for (const { key, contentType } of missing) {
        const status = staged.get(key);
        if (status === "staged" || status === "already_staged") {
          totals[status]++;
          if (upload) batch.push({ key, contentType });
        } else {
          totals.failed++;
          console.error(`Could not stage: ${key}`);
        }
      }
    } catch (error) {
      totals.failed += missing.length;
      console.error(`${source}: ${error.message}`);
    }
  }
  if (upload) {
    try {
      video ??= await videoAsset(env, trailer, directory);
      const existing = await env.ASSETS.head(video.key);
      if (!existing) batch.push(video);
      else if (!validObject(existing, video.contentType)) throw new Error(`Invalid object already in R2: ${video.key}`);
      else totals.already_uploaded++;
    } catch (error) {
      totals.failed++;
      console.error(`${trailer}: ${error.message}`);
    }
    if (batch.length) {
      try {
        await uploadBatch(env.ASSETS, await realpath(driveRoot), batch, totals);
      } catch (error) {
        totals.failed += batch.length - totals.uploaded;
        console.error(`${trailer}: ${error.message}`);
      }
    }
  }
  console.log(JSON.stringify({ drama_trailer_id: trailer, ...totals }));
  return totals.failed === 0;
}

async function runJobs(env, local, token) {
  const origin = local ? "http://127.0.0.1:8787" : "https://connect.chornplanet.com";
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  async function post(path, body) {
    for (;;) {
      let response;
      try {
        response = await fetch(`${origin}/v1/build_webp/jobs/${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "ChornPlanetWebpRunner/1.0" },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(120_000)]),
        });
      } catch (error) {
        if (shutdown.signal.aborted) throw error;
      }
      if (response?.ok) return (await response.json()).data;
      if (response?.status === 409 && body) {
        await response.body?.cancel();
        return { status: "lease_expired" };
      }
      await response?.body?.cancel();
      const message = `Connect job request failed: ${response ? `HTTP ${response.status}` : "connection unavailable"} (${path}).`;
      if (response && response.status < 500 && response.status !== 429) throw new Error(message);
      console.error(message);
      await delay(15_000, undefined, { signal: shutdown.signal });
    }
  }
  console.log(`Watching Drive media jobs from ${origin}`);
  try {
    while (!shutdown.signal.aborted) {
      const drama = await stat(join(driveRoot, "drama")).catch(() => null);
      if (!drama?.isDirectory()) {
        console.error("Drama Drive mount is unavailable. Waiting before claiming a job.");
        await delay(15_000, undefined, { signal: shutdown.signal });
        continue;
      }
      const job = await post("claim");
      if (!job) {
        await delay(15_000, undefined, { signal: shutdown.signal });
        continue;
      }
      const { drama_trailer_id: trailer, year, lease_id } = job;
      if (!trailerSlug.test(trailer) || !Number.isInteger(year)) throw new Error("Invalid Connect job identity.");
      let detail;
      try {
        const directory = `drama/life-story-${year + 543}/${trailer}`;
        if (!await stageTrailer(env, trailer, directory, true, true)) detail = "Staging or upload failed. See the WSL runner output.";
      } catch (error) {
        console.error(`${trailer}: ${error.message}`);
        detail = error.message.startsWith("Missing or invalid Drive sources:") ? error.message.slice(0, 3000)
          : "Source preflight failed. See the WSL runner output.";
      }
      const result = await post(`${trailer}/report`, { lease_id, detail });
      console.log(JSON.stringify({ drama_trailer_id: trailer, ...result }));
    }
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

function readEnvFile(path) {
  try {
    return parseEnv(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return {};
  }
}

async function main() {
  const args = process.argv.slice(2);
  const watchLocal = args.length === 2 && args[0] === "--watch" && args[1] === "--local";
  const watch = watchLocal || (args.length === 1 && args[0] === "--watch");
  const upload = args.length === 3 && args[0] === "--upload" && args[1] === "--trailer" && trailerSlug.test(args[2]);
  if (args.length && !upload && !watch) {
    throw new Error("Use pnpm build:webp [--watch [--local] | --upload --trailer <trailer-slug>] from the Connect repository root.");
  }
  const local = readEnvFile(".env");
  const token = watchLocal ? readEnvFile(".dev.vars").API_TOKEN : process.env.API_TOKEN;
  if (watch && !token?.trim()) throw new Error(watchLocal ? "Set API_TOKEN in .dev.vars." : "Set the production Connect API_TOKEN in the runner environment.");
  const data = process.env.R2_DATA_BUCKET ?? local.R2_DATA_BUCKET ?? (watchLocal ? "connect-local-test" : undefined);
  const assets = process.env.R2_ASSET_BUCKET ?? local.R2_ASSET_BUCKET ?? (watchLocal ? "connect-assets-local-test" : undefined);
  if (data === assets || ![data, assets].every((name) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name ?? ""))) {
    throw new Error("Set distinct existing R2_DATA_BUCKET and R2_ASSET_BUCKET names.");
  }
  const worker = unstable_readConfig({ config: "wrangler.jsonc" });
  const db = worker.d1_databases.find(({ binding }) => binding === "DB");
  if (!db?.database_id) throw new Error("Connect's D1 database is not configured.");
  const configPath = `.wrangler-r2-${randomUUID()}.jsonc`;
  writeFileSync(configPath, JSON.stringify({
    name: "connect-webp-staging",
    compatibility_date: worker.compatibility_date,
    d1_databases: watch ? [] : [{ binding: "DB", database_id: db.database_id, database_name: db.database_name, remote: true }],
    r2_buckets: [
      { binding: "DATA", bucket_name: data, remote: !watchLocal },
      { binding: "ASSETS", bucket_name: assets, remote: !watchLocal },
    ],
  }), { flag: "wx", mode: 0o600 });
  let proxy;
  try {
    proxy = await getPlatformProxy({ configPath, persist: watchLocal });
    if (watch) {
      await runJobs(proxy.env, watchLocal, token);
      return;
    }
    const select = "SELECT drama_trailer_id, year FROM drama_trailers WHERE deleted_at IS NULL";
    const query = upload
      ? proxy.env.DB.prepare(`${select} AND drama_trailer_id = ? AND (is_base_png = 1 OR is_created_webp_open_graph = 1)`).bind(args[2])
      : proxy.env.DB.prepare(`${select} AND is_base_png = 1 AND is_created_webp_open_graph = 0 ORDER BY id`);
    const { results } = await query.all();
    if (upload && results.length !== 1) throw new Error("The selected active trailer is not ready for media upload.");
    console.log(`Found ${results.length} eligible D1 trailer(s). Writing derived images under ${driveRoot}/drama.`);
    for (const { drama_trailer_id: trailer, year } of results) {
      try {
        if (!trailerSlug.test(trailer) || !Number.isInteger(year)) throw new Error("Invalid D1 trailer identity.");
        if (!await stageTrailer(proxy.env, trailer, `drama/life-story-${year + 543}/${trailer}`, upload)) process.exitCode = 1;
      } catch (error) {
        console.error(`${trailer}: ${error.message}`);
        process.exitCode = 1;
      }
    }
  } finally {
    try {
      await proxy?.dispose();
    } finally {
      unlinkSync(configPath);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
