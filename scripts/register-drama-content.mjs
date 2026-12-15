import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import { editableDramaContent } from "./migrate-drama-content.mjs";

class RegistrationError extends Error {}

export async function registerDramaContents(th, en, request, report = console.log) {
  const id = th?.drama_trailer_id;
  if (typeof id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) ||
      en?.drama_trailer_id !== id || th.language !== "th" || en.language !== "en") {
    throw new RegistrationError("Supply matching Thai and English documents in that order.");
  }
  const collection = "/v1/drama/contents";
  const plan = [
    { language: "th", input: th, status: "pending" },
    { language: "en", input: en, status: "pending" },
  ];
  let current;
  try {
    const parent = await request(`/v1/drama/trailers/${id}`, 200);
    const year = parent.drama_trailer?.year;
    if (parent.drama_trailer?.drama_trailer_id !== id || !Number.isInteger(year) || parent.meta?.deleted_at !== null) {
      throw new RegistrationError("Could not verify the active parent trailer and year.");
    }
    if (id === "the-day-no-one-sees-us" && year !== 2026) {
      throw new RegistrationError("The reference trailer must have year 2026.");
    }
    for (const item of plan) {
      current = item;
      item.key = `drama/life-story-${year + 543}/${id}/${item.language}.json`;
      item.path = `${collection}/${id}/${item.language}?include_deleted=true`;
      const draft = await request(`${collection}/${item.language}?validate_only=true`, 200, item.input);
      if (draft.object_key !== item.key || !draft.valid) throw new RegistrationError("Draft key or validation result differs.");
      const duplicate = await request(`${collection}/check-duplicate`, 200, { drama_trailer_id: id, language: item.language });
      if (duplicate.drama_trailer_id !== id || duplicate.language !== item.language || typeof duplicate.duplicate !== "boolean") {
        throw new RegistrationError("Could not verify the duplicate-check response.");
      }
      if (duplicate.duplicate) {
        const persisted = await request(item.path, 200);
        if (persisted.drama_content?.title === undefined || persisted.drama_content?.music_template === undefined) {
          throw new RegistrationError("Existing content is legacy. Review it with migrate-drama-content.mjs before registering.");
        }
        verify(item, persisted);
        item.status = "verified existing";
        item.etag = persisted.meta.etag;
      }
    }

    for (const item of plan) {
      current = item;
      if (item.status !== "pending") continue;
      const { story_text, assets, is_cdn_data, ...created } = await request(`${collection}/${item.language}`, 201, item.input);
      item.status = "created; read-back pending";
      const persisted = await request(item.path, 200);
      verify(item, persisted);
      if (!isDeepStrictEqual(created, persisted)) throw new RegistrationError("Create and read-back responses differ.");
      item.status = "created and verified";
      item.etag = persisted.meta.etag;
      if (assets && Object.values(assets).some(({ status }) => status === "failed")) {
        current = undefined;
        throw new RegistrationError("JSON was saved and verified, but media metadata synchronization failed.");
      }
      if (story_text) {
        report(`story.txt: ${story_text.status}${story_text.object_key ? ` — ${story_text.object_key}` : ""}`);
        if (story_text.status === "failed") {
          current = undefined;
          throw new RegistrationError("JSON was saved and verified, but story.txt synchronization failed. Re-submit the verified content with its current If-Match ETag after review.");
        }
      }
    }

    current = undefined;
    const bilingual = await request(`${collection}/${id}`, 200);
    if (!bilingual.complete || !bilingual.availability?.th || !bilingual.availability?.en) {
      throw new RegistrationError("Bilingual read does not report two active documents.");
    }
    for (const item of plan) {
      current = item;
      verify(item, bilingual.documents?.[item.language]);
      if (item.etag !== bilingual.documents[item.language].meta.etag) {
        throw new RegistrationError("The ETag changed before bilingual read-back.");
      }
    }
    report("Bilingual content is complete.");
  } catch (error) {
    if (current) current.status = `failed (${current.status}); review before retrying`;
    throw error;
  } finally {
    for (const item of plan) {
      report(`${item.language}: ${item.status}${item.key ? ` — ${item.key}` : ""}${item.etag ? ` — ETag ${item.etag}` : ""}`);
    }
  }
}

function verify({ input, key }, persisted) {
  const meta = persisted?.meta;
  if (!persisted?.drama_content || !isDeepStrictEqual(editableDramaContent(persisted.drama_content), input) || meta?.object_key !== key || !meta.etag ||
      meta.deleted_at !== null || meta.parent_deleted_at !== null) {
    throw new RegistrationError("Stored content differs, is hidden, or has missing metadata. No automatic overwrite was attempted.");
  }
}

async function main() {
  const [thai, english, base = "http://127.0.0.1:8787"] = process.argv.slice(2);
  const token = process.env.API_TOKEN;
  if (!thai || !english || !token || process.argv.length > 5) {
    throw new RegistrationError("Set API_TOKEN and pass the approved Thai and English JSON files and an optional Connect origin.");
  }
  const origin = new URL(base);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
  if ((origin.origin !== "https://connect.chornplanet.com" && !(loopback && origin.protocol === "http:")) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new RegistrationError("Use the production Connect HTTPS origin or a local HTTP loopback origin.");
  }
  const [th, en] = await Promise.all([thai, english].map(async (file) => JSON.parse(await readFile(file, "utf8"))));
  return registerDramaContents(th, en, async (path, expected, body) => {
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetch(new URL(path, origin), {
        method: body === undefined ? "GET" : "POST", headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error", signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      throw new RegistrationError(`${path}: ${error.name}: ${error.message}`);
    }
    const payload = await response.json().catch(() => null);
    if (response.status !== expected || !payload?.data) {
      const { code, request_id } = payload?.error ?? {};
      throw new RegistrationError(`${path}: HTTP ${response.status}${code ? ` ${code}` : ""}${request_id ? ` (request ${request_id})` : ""}.`);
    }
    return payload.data;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof RegistrationError ? error.message : "Registration input could not be read.");
    process.exitCode = 1;
  }
}
