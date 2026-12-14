import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { normalizeNameKey } from "../src/lib/name-key";
import { populationNameSnapshotSql, prepareNameKeyBackfill } from "../src/lib/name-key-backfill";
import type { ApiPersonResponse } from "./helpers";
import { api, createPerson, jsonBody, personPayload } from "./helpers";

describe("normalized population name keys", () => {
  it("uses full default case folding, NFC, and Unicode whitespace", () => {
    expect(normalizeNameKey("  E\u0301LODIE\t", "\u2003Straße ")).toBe("élodie strasse");
    expect(normalizeNameKey("Élodie", "STRASSE")).toBe("élodie strasse");
    expect(normalizeNameKey("แสง\u0085 ดาว", "  ใจดี")).toBe("แสง ดาว ใจดี");
    expect(normalizeNameKey("İ", "I")).toBe("i\u0307 i");
  });

  it("reports active collisions and generates no cutover SQL for them", () => {
    const row = { id: 1, people_id: "one-person", version: 1, deleted_at: null,
      th_nickname: "ดาว", th_firstname: "ใจดี", en_nickname: "Élodie", en_firstname: "Example" };
    const colliding = { ...row, id: 2, people_id: "two-person", th_nickname: "เรือง", en_nickname: "e\u0301lodie" };
    const deleted = { ...row, id: 3, people_id: "deleted-person", deleted_at: "2026-12-01T00:00:00.000Z" };
    const { report, statements } = prepareNameKeyBackfill([row, colliding, deleted]);
    expect(report).toMatchObject({
      total: 3, active: 2, deleted: 1,
      collisions: [{ field: "en_info", people_ids: ["one-person", "two-person"] }],
    });
    expect(statements).toBeNull();
    expect(prepareNameKeyBackfill([row, deleted]).statements).not.toBeNull();
  });

  it("rejects a stale cutover atomically and preserves the current record and version", async () => {
    const { body } = await createPerson("StaleNameCutover");
    const peopleId = body.data.person.people_id;
    const path = `/v1/people/${peopleId}`;
    const current = await (await api(path)).json<ApiPersonResponse>();
    const { results } = await env.DB.prepare(populationNameSnapshotSql).all();
    const { statements } = prepareNameKeyBackfill(results);
    if (!statements) throw new Error("Unexpected fixture collision.");

    const response = await api(path, {
      method: "PATCH", headers: { "If-Match": `"${current.data.meta.version}"` }, body: JSON.stringify({ age: 28 }),
    });
    expect(response.status).toBe(200);
    const saved = await response.json<ApiPersonResponse>();
    await expect(env.DB.batch(statements.map((sql) => env.DB.prepare(sql))))
      .rejects.toThrow(/people_name_snapshot_is_current/);
    expect(await (await api(path)).json()).toEqual(saved);
    expect(await env.DB.prepare(
      "SELECT count(*) FROM sqlite_schema WHERE name IN ('_people_name_key_snapshot', '_people_name_key_guard')",
    ).first("count(*)")).toBe(0);
    expect(await env.DB.prepare(
      "SELECT version, name_key_version FROM population WHERE people_id = ?",
    ).bind(peopleId).first()).toEqual({ version: saved.data.meta.version, name_key_version: saved.data.meta.version });
  });

  it("rejects legacy writes that do not maintain the name key version", async () => {
    const { body } = await createPerson("LegacyNameWriter");
    await expect(env.DB.prepare(
      "UPDATE population SET age = 28, version = version + 1 WHERE people_id = ? AND version = ?",
    ).bind(body.data.person.people_id, body.data.meta.version).run())
      .rejects.toThrow(/require current normalized name keys/);
  });

  it("rejects a sync upsert that duplicates a REST record under Unicode folding", async () => {
    const original = personPayload("NameSyncOriginal", { people_id: "name-sync-original" });
    original.en_info.nickname = "Straße";
    expect((await api("/v1/people", jsonBody(original))).status).toBe(201);
    const person = personPayload("NameSyncCandidate", { people_id: "name-sync-candidate" });
    person.en_info = { ...original.en_info, nickname: "STRASSE" };
    const response = await api("/v1/people/sync", jsonBody({
      changes: [{ operation_id: "unicode-name-sync", action: "upsert", person }],
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      results: [{ status: "conflict", error_code: "DUPLICATE_NAME" }],
    });
    expect((await api("/v1/people/name-sync-candidate")).status).toBe(404);
  });
});
