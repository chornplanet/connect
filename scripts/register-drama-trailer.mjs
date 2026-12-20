import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
class RegistrationError extends Error {}

async function register() {
  const [file, base = "http://127.0.0.1:8787"] = process.argv.slice(2);
  const token = process.env.API_TOKEN;
  if (!file || !token || process.argv.length > 4) {
    throw new RegistrationError("Set API_TOKEN and pass a trailer JSON file and optional Connect origin.");
  }
  const origin = new URL(base);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
  if ((origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
    origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new RegistrationError("Use an HTTPS Connect origin or a local loopback origin.");
  }
  const { id, ...input } = JSON.parse(await readFile(file, "utf8"));
  if (id !== undefined && id !== null) throw new RegistrationError("Input must omit id or provide the null placeholder.");
  if (typeof input.drama_trailer_id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.drama_trailer_id)) {
    throw new RegistrationError("The file must contain a lowercase kebab-case drama_trailer_id.");
  }
  const trailer = {
    ...input,
    parent_id: input.parent_id ?? input.drama_trailer_id,
    publish_date: input.publish_date ?? null,
    publish_plan_date: input.publish_plan_date ?? null,
  };
  const collection = "/v1/drama/trailers";
  const item = `${collection}/${encodeURIComponent(trailer.drama_trailer_id)}?include_deleted=true`;

  async function request(path, allowed, body) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(new URL(path, origin), {
      method: body === undefined ? "GET" : "POST", headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (!allowed.includes(response.status)) throw new RegistrationError(`Connect returned HTTP ${response.status} for ${path}.`);
    return { status: response.status, data: (await response.json()).data };
  }

  let result = await request(item, [200, 404]);
  let created = false;
  if (result.status === 404) {
    const { data } = await request(`${collection}/check-duplicate`, [200], { drama_trailer_id: trailer.drama_trailer_id });
    if (!data.duplicate) created = (await request(collection, [201, 409], trailer)).status === 201;
    result = await request(item, [200]);
  }
  const {
    id: assignedId, data_path, category, sub_category, ep, is_cdn_data, is_asset_image,
    is_asset_video, is_base_png, is_created_webp_open_graph, ...stored
  } = result.data.drama_trailer;
  const prefix = `/drama/life-story-${trailer.year + 543}/${trailer.drama_trailer_id}`;
  if (!Number.isSafeInteger(assignedId) || assignedId < 1 ||
    result.data.meta.deleted_at !== null || !isDeepStrictEqual(stored, trailer) ||
    !isDeepStrictEqual(data_path, {
      th: `${prefix}/th.json`,
      en: `${prefix}/en.json`,
      story: `${prefix}/story.txt`,
      image: `${prefix}/image.json`,
      video: `${prefix}/video.json`,
    })) {
    throw new RegistrationError("Existing trailer is deleted or differs from the supplied payload; review it before retrying.");
  }
  console.log(`${created ? "Created" : "Verified existing"} ${trailer.drama_trailer_id}: ID ${assignedId}, version ${result.data.meta.version}.`);
}

try {
  await register();
} catch (error) {
  // Only print messages we produced here. Fetch and file errors may include input details.
  console.error(error instanceof RegistrationError ? error.message : "Registration could not be completed.");
  process.exitCode = 1;
}
