import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

class RegistrationError extends Error {}

async function register() {
  const [file, base = "http://127.0.0.1:8787"] = process.argv.slice(2);
  const token = process.env.API_TOKEN;
  if (!file || !token || process.argv.length > 4) {
    throw new RegistrationError("Set API_TOKEN and pass the approved content JSON file and optional Connect origin.");
  }
  const origin = new URL(base);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
  if ((origin.origin !== "https://connect.chornplanet.com" && !(loopback && origin.protocol === "http:")) ||
    origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new RegistrationError("Use the production Connect HTTPS origin or a local HTTP loopback origin.");
  }
  const { id, ...input } = JSON.parse(await readFile(file, "utf8"));
  if (id !== undefined && id !== null) throw new RegistrationError("Input must omit id or provide the null placeholder.");
  const { drama_trailer_id, language } = input;
  if (typeof drama_trailer_id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(drama_trailer_id) ||
    !["th", "en"].includes(language)) {
    throw new RegistrationError("Use a lowercase drama_trailer_id and an exact supported language.");
  }
  const collection = "/v1/drama/contents";
  const trailerId = encodeURIComponent(drama_trailer_id);
  const item = `${collection}/${trailerId}/${language}`;

  async function request(path, expected, body) {
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(new URL(path, origin), {
      method: body === undefined ? "GET" : "POST", headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error", signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => null);
    if (response.status !== expected || !payload?.data) {
      const code = payload?.error?.code;
      const suffix = typeof code === "string" && /^[A-Z_]+$/.test(code) ? ` ${code}` : "";
      throw new RegistrationError(`Connect returned HTTP ${response.status}${suffix} for ${path}.`);
    }
    return payload.data;
  }

  const parent = await request(`/v1/drama/trailers/${trailerId}?include_deleted=true`, 200);
  if (parent.drama_trailer?.drama_trailer_id !== drama_trailer_id || parent.meta?.deleted_at !== null) {
    throw new RegistrationError("The parent Drama Trailer is missing or deleted.");
  }
  const duplicate = await request(`${collection}/check-duplicate`, 200, { drama_trailer_id, language });
  if (duplicate.drama_trailer_id !== drama_trailer_id || duplicate.language !== language ||
    typeof duplicate.duplicate !== "boolean") {
    throw new RegistrationError("Could not verify the duplicate-check response.");
  }
  const created = duplicate.duplicate ? null : await request(collection, 201, input);
  const result = await request(`${item}?include_deleted=true`, 200);
  const { id: assignedId, ...stored } = result.drama_content;
  if (!Number.isSafeInteger(assignedId) || assignedId < 1 ||
    !Number.isSafeInteger(result.meta.version) || result.meta.version < 1 ||
    result.meta.deleted_at !== null || result.meta.parent_deleted_at !== null ||
    !isDeepStrictEqual(stored, input) ||
    (created && !isDeepStrictEqual(created, result))) {
    throw new RegistrationError("Read-back differs from the approved payload or the record is hidden; review before retrying.");
  }
  console.log(`${created ? "Created" : "Verified existing"} ${drama_trailer_id}/${language}: ID ${assignedId}, version ${result.meta.version}.`);
}

try {
  await register();
} catch (error) {
  console.error(error instanceof RegistrationError ? error.message : "Registration could not be completed.");
  process.exitCode = 1;
}
