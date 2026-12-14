import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, jsonBody } from "./helpers";
import peopleSeed from "./fixtures/people.seed.json";
import { songArtist, songPayload } from "./song-helpers";
import type { SongRecord } from "../src/types/songs";

const base = "/v1/songs";
const versionHeaders = (version: number) => ({ "If-Match": `"${version}"` });

describe("Songs REST and D1", () => {
  it("creates, versions, deletes and restores a song with atomic history", async () => {
    const personBefore = await (await api(`/v1/people/${songArtist.people_id}`)).json();
    const song = songPayload("song-lifecycle");
    const path = `${base}/${song.song_id}`;
    const response = await api(base, jsonBody(song));
    expect(response.status).toBe(201);
    expect(response.headers.get("Location")).toBe(path);
    expect(response.headers.get("ETag")).toBe('"1"');
    const created = await response.json<{ data: SongRecord }>();
    expect(created.data.song).toEqual(song);
    expect(created.data.meta.id).toBeGreaterThan(0);
    expect(await (await api(path)).json()).toEqual(created);

    const patch = (version: number, value: object) => api(path, {
      method: "PATCH", headers: versionHeaders(version), body: JSON.stringify(value),
    });
    expect((await api(path, { method: "DELETE" })).status).toBe(428);
    expect((await patch(1, { song_id: "rename-id" })).status).toBe(400);
    const attempts = await Promise.all([patch(1, { duration_seconds: 72 }), patch(1, { duration_seconds: 84 })]);
    expect(attempts.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(await attempts.find((result) => result.status === 409)!.json()).toMatchObject({
      error: { code: "VERSION_CONFLICT", details: { current_version: 2 } },
    });
    const removed = await api(path, { method: "DELETE", headers: versionHeaders(2) });
    expect(removed.status).toBe(200);
    expect((await api(path)).status).toBe(404);
    expect((await (await api(`${path}?include_deleted=true`)).json<{ data: SongRecord }>()).data.meta.deleted_at)
      .not.toBeNull();
    expect((await api(`${path}/restore`, { method: "POST", headers: versionHeaders(2) })).status).toBe(409);
    const restored = await api(`${path}/restore`, { method: "POST", headers: versionHeaders(3) });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ data: { meta: { id: created.data.meta.id, version: 4, deleted_at: null } } });

    const { results } = await env.DB.prepare(
      "SELECT version, operation, changed_fields, snapshot FROM song_change_log WHERE song_id = ? ORDER BY version",
    ).bind(song.song_id).all<{ version: number; operation: string; changed_fields: string | null; snapshot: string }>();
    expect(results.map(({ version, operation, changed_fields }) => [version, operation, changed_fields])).toEqual([
      [1, "create", null], [2, "update", '["duration_seconds"]'],
      [3, "delete", '["deleted_at"]'], [4, "restore", '["deleted_at"]'],
    ]);
    expect(JSON.parse(results[0].snapshot)).toEqual(song);
    expect(await (await api(`/v1/people/${songArtist.people_id}`)).json()).toEqual(personBefore);
  });

  it("checks normalized names per artist and rejects a conflicting restore", async () => {
    const original = songPayload("first-title", { song_name: "Café  Straße" });
    const other = songPayload("other-title", { song_name: "Cafe\u0301 STRASSE" });
    expect((await api(base, jsonBody(original))).status).toBe(201);
    const params = new URLSearchParams({
      people_id: other.people_id, song_id: other.song_id, song_name: other.song_name,
    });
    expect(await (await api(`${base}/check-duplicate?${params}`)).json()).toMatchObject({
      data: { duplicate: true, conflict: { code: "DUPLICATE_SONG_NAME" } },
    });
    params.set("exclude_song_id", original.song_id);
    expect(await (await api(`${base}/check-duplicate?${params}`)).json()).toMatchObject({ data: { duplicate: false } });
    expect((await api(base, jsonBody(other))).status).toBe(409);
    expect((await api(base, jsonBody({ ...other, people_id: peopleSeed[1].people_id, song_id: "second-artist" }))).status)
      .toBe(201);
    expect((await api(`${base}/${original.song_id}?version=1`, { method: "DELETE" })).status).toBe(200);
    expect((await api(base, jsonBody(original))).status).toBe(409);
    expect((await api(base, jsonBody(other))).status).toBe(201);
    expect((await api(`${base}/${original.song_id}/restore?version=2`, { method: "POST" })).status).toBe(409);
  });

  it("enforces artist activity and keeps existing songs when an artist is soft-deleted", async () => {
    const { people_id } = peopleSeed[2];
    const song = songPayload("existing-artist-song", { people_id });
    expect((await api(base, jsonBody(songPayload("bad-artist-song", { people_id: "missing-person" })))).status).toBe(400);
    expect((await api(base, jsonBody(song))).status).toBe(201);
    await expect(env.DB.prepare("DELETE FROM population WHERE people_id = ?").bind(people_id).run())
      .rejects.toThrow(/FOREIGN KEY/i);
    await expect(env.DB.prepare("UPDATE songs SET genre = '{}' WHERE song_id = ?").bind(song.song_id).run())
      .rejects.toThrow(/CHECK constraint/i);
    expect((await api(`/v1/people/${people_id}?version=1`, { method: "DELETE" })).status).toBe(200);
    expect((await api(`${base}/${song.song_id}`)).status).toBe(200);
    const inactiveCreate = await api(base, jsonBody({ ...song, song_id: "inactive-artist-song" }));
    expect(await inactiveCreate.json()).toMatchObject({ error: { code: "INVALID_ARTIST" } });
    expect((await api(`${base}/${song.song_id}?version=1`, { method: "DELETE" })).status).toBe(200);
    expect((await api(`${base}/${song.song_id}/restore?version=2`, { method: "POST" })).status).toBe(400);
  });

  it.each([
    { id: 33 }, { song_id: "statistics" }, { language: "not_a_code" },
    { duration_seconds: 1.5 }, { duration_seconds: 0 }, { rhythm: [] }, { rhythm: { bpm: 0 } },
    { genre: [" "] }, { versions: "Warm Pop" }, { mood: [1] }, { lyrics: "\n\t" },
  ])("rejects invalid input %j", async (fields) => {
    expect((await api(base, jsonBody(songPayload("invalid-song", fields)))).status).toBe(400);
  });

  it("searches, filters, paginates and reports distinct active categories", async () => {
    expect((await api(base, {}, null)).status).toBe(401);
    const before = await (await api(`${base}/statistics`)).json<{ data: { total: number; active: number; version_entries: number } }>();
    const song = songPayload("unique-query-song", {
      song_name: "เพลงทดสอบ Query Écho", people_id: peopleSeed[3].people_id,
      genre: ["Test Genre", "Test Genre"], mood: ["Test Mood", "Test Mood"],
    });
    const other = songPayload("other-query-song", {
      song_name: "Query Second", people_id: peopleSeed[3].people_id,
      language: "en", duration_seconds: 120, genre: ["Test Genre"], mood: ["Test Mood"],
    });
    expect((await api(base, jsonBody(song))).status).toBe(201);
    expect((await api(base, jsonBody(other))).status).toBe(201);
    for (const term of ["เพลงทดสอบ", "e\u0301cho", song.song_id, song.people_id,
      peopleSeed[3].th_info.nickname, peopleSeed[3].en_info.nickname]) {
      const response = await api(`${base}/search?q=${encodeURIComponent(term)}`);
      expect(response.status).toBe(200);
      const body = await response.json<{ data: SongRecord[] }>();
      expect(body.data.map(({ song: result }) => result.song_id)).toContain(song.song_id);
    }
    const params = new URLSearchParams({
      people_id: song.people_id, genre: "Test Genre", versions: "Warm Pop", format: "short-hook",
      mood: "Test Mood", min_duration: "60", max_duration: "120", sort: "duration_seconds", order: "desc",
      page: "2", limit: "1",
    });
    expect(await (await api(`${base}?${params}`)).json()).toMatchObject({
      data: [{ song }], pagination: { total: 2, total_pages: 2 },
    });
    params.set("language", "TH");
    params.set("page", "1");
    expect(await (await api(`${base}?${params}`)).json()).toMatchObject({ data: [{ song }], pagination: { total: 1 } });
    expect((await api(`${base}?min_duration=70&max_duration=60`)).status).toBe(400);
    expect((await api(`${base}/${other.song_id}?version=1`, { method: "DELETE" })).status).toBe(200);
    const stats = await (await api(`${base}/statistics`)).json();
    expect(stats).toMatchObject({ data: {
      total: before.data.total + 2, active: before.data.active + 1, version_entries: before.data.version_entries + 3,
      by_genre: expect.arrayContaining([{ genre: "Test Genre", count: 1 }]),
      by_mood: expect.arrayContaining([{ mood: "Test Mood", count: 1 }]),
    } });
    for (const status of ["deleted", "all"]) {
      const response = await api(`${base}?status=${status}&people_id=${song.people_id}`);
      const { data } = await response.json<{ data: SongRecord[] }>();
      expect(data.map((row) => row.song.song_id)).toContain(other.song_id);
    }
  });
});
