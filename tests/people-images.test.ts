import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import app from "../src/index";
import { api, createPerson, jsonBody, personPayload } from "./helpers";

test("creates a Wonderverse person with a verified desktop image and logs the same reference", async () => {
  const key = "wonderverse/desktop/floating-metropolis.webp";
  const peopleId = "wonder-image-fixture";
  const path = `/v1/people/${peopleId}`;
  const payload = jsonBody(personPayload("WonderImage", { people_id: peopleId }));
  const create = (reference: string) => api(`/v1/people?reference_image=${encodeURIComponent(reference)}`, payload);

  expect((await create("https://example.com/floating-metropolis.webp")).status).toBe(400);
  expect((await create(`/assets/${key}`)).status).toBe(409);
  expect((await api(path)).status).toBe(404);

  await env.DRAMA_ASSET_BUCKET!.put(key, "webp fixture", {
    httpMetadata: { contentType: "image/webp" },
  });
  const response = await create(`/assets/${key}`);
  const image = { count: 1, srcs: [`https://assets.chornplanet.com/${key}`] };
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ data: { person: { image }, meta: { version: 1 } } });
  expect(await (await api(path)).json()).toMatchObject({ data: { person: { image } } });
  expect((await create(`/assets/${key}`)).status).toBe(409);
  const snapshot = await env.DB.prepare("SELECT snapshot FROM change_log WHERE people_id = ? AND version = 1")
    .bind(peopleId).first<string>("snapshot");
  expect(JSON.parse(snapshot!)).toMatchObject({ image });
});

test("only verified Hub assets become versioned People reference images", async () => {
  const ids = ["image-person-one", "image-person-two"];
  for (const [index, people_id] of ids.entries()) {
    const { body, response } = await createPerson(`Reference${index}`, { people_id });
    expect(response.status).toBe(201);
    expect(body.data.person).toMatchObject({ image: { count: 0, srcs: [] } });
  }
  const filename = `${ids.join(" and ")} (2).webp`;
  const config = { ...env, HUB_URL: "http://127.0.0.1:8787", HUB_CALLBACK_TOKEN: "test-hub-callback-token" };
  const callback = (value: unknown, token = config.HUB_CALLBACK_TOKEN) =>
    app.request("/internal/people/images", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(value),
    }, config);

  expect((await callback({ filename }, "test-token")).status).toBe(401);
  expect((await callback({ filename: `${ids[0]} and unknown-person.webp` })).status).toBe(404);
  expect((await callback({ filename })).status).toBe(204);
  expect((await callback({ filename, etag: "missing" })).status).toBe(409);

  const object = await env.DRAMA_ASSET_BUCKET!.put(`people/${filename}`, "webp fixture", {
    httpMetadata: { contentType: "image/webp" },
  });
  const unknownFilename = `${ids[0]} and unknown-person.webp`;
  const unknownObject = await env.DRAMA_ASSET_BUCKET!.put(`people/${unknownFilename}`, "webp fixture", {
    httpMetadata: { contentType: "image/webp" },
  });
  expect((await callback({ filename: unknownFilename, verify_only: true })).ok).toBe(false);
  expect((await callback({ filename: unknownFilename, etag: "mismatch", verify_only: true })).status).toBe(409);
  expect((await callback({ filename: unknownFilename, etag: unknownObject.httpEtag, verify_only: true })).status).toBe(204);
  expect((await callback({ filename: unknownFilename, etag: unknownObject.httpEtag })).status).toBe(404);
  expect(await (await api(`/v1/people/${ids[0]}`)).json()).toMatchObject({
    data: { person: { image: { count: 0, srcs: [] } } },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await callback({ filename, etag: object.httpEtag })).status).toBe(204);
  }
  const image = {
    count: 1,
    srcs: [`https://assets.chornplanet.com/people/${encodeURIComponent(filename)}`],
  };
  for (const id of ids) {
    const path = `/v1/people/${id}`;
    expect(await (await api(path)).json()).toMatchObject({ data: { person: { image }, meta: { version: 2 } } });
    const response = await api(`${path}?version=2`, { ...jsonBody({ is_web: true }), method: "PATCH" });
    expect(await response.json()).toMatchObject({ data: { person: { image, is_web: true }, meta: { version: 3 } } });
  }
  const changes = await env.DB.prepare("SELECT snapshot FROM change_log WHERE people_id = ? AND version = 2")
    .bind(ids[0]).first<string>("snapshot");
  expect(JSON.parse(changes!)).toMatchObject({ image });
});
