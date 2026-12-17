import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { getPlatformProxy, unstable_readConfig } from "wrangler";

const groups = { square: 1, desktop: 1, verticals: 10 };
const maxManifestBytes = 512 * 1024;
const assetSuffix = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;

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

async function stageTrailer(env, trailer, directory) {
  const manifest = JSON.parse(await readObject(env.DATA, `${directory}/image.json`, maxManifestBytes));
  const totals = { staged: 0, already_staged: 0, already_uploaded: 0, failed: 0 };
  for (const { group, index, source, variants } of buildPlan(manifest, trailer, directory)) {
    const missing = [];
    const uploaded = await Promise.all(variants.map(({ key }) => env.ASSETS.head(key)));
    for (const [position, { key, contentType }] of variants.entries()) {
      const target = uploaded[position];
      if (!target) missing.push(key);
      else if (target.size > 0 && target.httpMetadata?.contentType === contentType && !target.customMetadata?.deleted_at) {
        totals.already_uploaded++;
      } else {
        totals.failed++;
        console.error(`Invalid object already in R2: ${key}`);
      }
    }
    if (!missing.length) continue;
    try {
      const input = JSON.stringify({ manifest, directory, trailer, group, index, missing }) + "\n";
      const encoded = spawnSync("uv", ["run", "--project", "image-processing", "--locked", "python", "image-processing/build_webp.py"], {
        input, encoding: "utf8",
      });
      if (encoded.error) throw encoded.error;
      if (encoded.status !== 0) throw new Error(encoded.stderr.trim() || "The Python encoder failed.");
      const results = JSON.parse(encoded.stdout);
      for (const { key, status } of results) {
        totals[status]++;
        if (status === "failed") console.error(`Could not stage: ${key}`);
      }
    } catch (error) {
      totals.failed += missing.length;
      console.error(`${source}: ${error.message}`);
    }
  }
  console.log(JSON.stringify({ drama_trailer_id: trailer, ...totals }));
  return totals.failed === 0;
}

async function main() {
  if (process.argv.length !== 2) throw new Error("Run pnpm build:webp from the Connect repository root.");
  let local = {};
  try {
    local = parseEnv(readFileSync(".env", "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const data = process.env.R2_DATA_BUCKET ?? local.R2_DATA_BUCKET;
  const assets = process.env.R2_ASSET_BUCKET ?? local.R2_ASSET_BUCKET;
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
    d1_databases: [{ binding: "DB", database_id: db.database_id, database_name: db.database_name, remote: true }],
    r2_buckets: [
      { binding: "DATA", bucket_name: data, remote: true },
      { binding: "ASSETS", bucket_name: assets, remote: true },
    ],
  }), { flag: "wx", mode: 0o600 });
  let proxy;
  try {
    proxy = await getPlatformProxy({ configPath, persist: false });
    const { results } = await proxy.env.DB.prepare(`SELECT drama_trailer_id, year FROM drama_trailers
      WHERE deleted_at IS NULL AND is_base_png = 1 AND is_created_webp_open_graph = 0 ORDER BY id`).all();
    console.log(`Found ${results.length} eligible D1 trailer(s). Writing derived images under /mnt/g/My Drive/Chorn Planet/drama.`);
    for (const { drama_trailer_id: trailer, year } of results) {
      try {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trailer) || !Number.isInteger(year)) throw new Error("Invalid D1 trailer identity.");
        if (!await stageTrailer(proxy.env, trailer, `drama/life-story-${year + 543}/${trailer}`)) process.exitCode = 1;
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

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
