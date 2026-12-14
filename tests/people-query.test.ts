import { describe, expect, it } from "vitest";
import population from "../json/population.json";
import { api, createPerson, jsonBody, personPayload } from "./helpers";
import type { ApiPerson, ApiPersonResponse } from "./helpers";

interface ListResponse {
  data: ApiPersonResponse["data"][];
  pagination: {
    page: number;
    limit: number;
    total: number;
    total_pages: number;
  };
}

interface ChangesResponse {
  data: ApiPersonResponse["data"][];
  cursor: {
    since: number;
    next: number;
    latest: number;
    has_more: boolean;
  };
}

describe("listing, search, statistics, and export", () => {
  it("exports population.json byte-for-byte", async () => {
    const response = await api("/v1/people/export");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Content-Disposition")).toContain("population.json");
    const text = await response.text();
    expect(text).toBe(`${JSON.stringify(population, null, 2)}\n`);
  });

  it("returns statistics for the seeded population", async () => {
    const response = await api("/v1/people/statistics");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: {
        total: number;
        active: number;
        deleted: number;
        by_gender: Array<{ gender: string; count: number }>;
        by_role: Array<{ role: string | null; count: number }>;
        by_project: Record<string, number>;
        age: { min: number | null; max: number | null; average: number | null; known: number };
        latest_change_id: number;
      };
    };
    expect(body.data.total).toBe(269);
    expect(body.data.active).toBe(269);
    expect(body.data.deleted).toBe(0);
    expect(body.data.by_project.web).toBe(
      population.filter((person) => person.is_web).length,
    );
    expect(body.data.by_project.warrior).toBe(
      population.filter((person) => person.is_warrior).length,
    );
    expect(body.data.latest_change_id).toBeGreaterThanOrEqual(269);
    expect(body.data.age.known).toBe(
      population.filter((person) => "age" in person).length,
    );
  });

  it("paginates people with a stable total", async () => {
    const response = await api("/v1/people?page=2&limit=5");
    expect(response.status).toBe(200);
    const body = (await response.json()) as ListResponse;
    expect(body.data).toHaveLength(5);
    expect(body.pagination).toEqual({
      page: 2,
      limit: 5,
      total: 269,
      total_pages: 54,
    });
    expect(body.data[0].person.id).toBe(6);
  });

  it("filters by project, gender, and flags", async () => {
    const web = (await (await api("/v1/people?project=web&limit=100")).json()) as ListResponse;
    expect(web.data.length).toBeGreaterThan(0);
    expect(web.data.every((record) => record.person.is_web)).toBe(true);
    expect(web.pagination.total).toBe(population.filter((person) => person.is_web).length);

    const warrior = (await (
      await api("/v1/people?project=warrior&limit=100")
    ).json()) as ListResponse;
    expect(warrior.data.every((record) => record.person.is_warrior)).toBe(true);

    const males = (await (await api("/v1/people?gender=male&limit=100")).json()) as ListResponse;
    expect(males.data.length).toBeGreaterThan(0);
    expect(males.data.every((record) => record.person.en_info.gender === "Male")).toBe(true);

    const drama = (await (
      await api("/v1/people?is_drama=true&limit=100")
    ).json()) as ListResponse;
    expect(drama.data.every((record) => record.person.is_drama)).toBe(true);
  });

  it("rejects unknown projects and malformed queries", async () => {
    const unknownProject = await api("/v1/people?project=unknown");
    expect(unknownProject.status).toBe(400);
    const unknownSort = await api("/v1/people?sort=unknown");
    expect(unknownSort.status).toBe(400);
    const badLimit = await api("/v1/people?limit=500");
    expect(badLimit.status).toBe(400);
  });

  it("searches Thai and English names", async () => {
    const english = (await (
      await api("/v1/people/search?q=Kaew&lang=en")
    ).json()) as ListResponse & { query: { q: string; lang: string } };
    expect(english.data.map((record) => record.person.people_id)).toContain(
      "kaew-pawonrat",
    );
    expect(english.query).toEqual({ q: "Kaew", lang: "en" });

    const thai = (await (
      await api(`/v1/people/search?q=${encodeURIComponent("แก้ว")}&lang=th`)
    ).json()) as ListResponse;
    expect(thai.data.map((record) => record.person.people_id)).toContain(
      "kaew-pawonrat",
    );

    const all = (await (
      await api("/v1/people/search?q=Ploy")
    ).json()) as ListResponse;
    expect(all.data.length).toBeGreaterThan(0);

    const wildcard = await api(
      `/v1/people/search?q=${encodeURIComponent("100%")}`,
    );
    expect(wildcard.status).toBe(200);
    expect(((await wildcard.json()) as ListResponse).data).toHaveLength(0);
  });

  it("omits deleted people from lists unless requested", async () => {
    const created = await createPerson("ListDeleted");
    const peopleId = created.body.data.person.people_id;
    await api(`/v1/people/${peopleId}`, {
      method: "DELETE",
      headers: { "If-Match": '"1"' },
    });

    const active = (await (await api("/v1/people?limit=100")).json()) as ListResponse;
    expect(active.data.map((record) => record.person.people_id)).not.toContain(peopleId);

    const all = (await (
      await api("/v1/people?include_deleted=true&sort=id&order=desc&limit=100")
    ).json()) as ListResponse;
    expect(all.data.map((record) => record.person.people_id)).toContain(peopleId);
    expect(all.pagination.total).toBe(270);
  });

  it("keeps the change feed cursor-stable and complete", async () => {
    let cursor = 0;
    let latest = 0;
    const seen = new Set<string>();
    const types = new Set<string>();

    for (let page = 0; page < 10; page += 1) {
      const response = await api(`/v1/people/changes?cursor=${cursor}&limit=100`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as ChangesResponse;
      latest = body.cursor.latest;
      for (const record of body.data) {
        seen.add(record.person.people_id);
        types.add(record.meta.change_type ?? "");
      }
      if (!body.cursor.has_more) break;
      expect(body.cursor.next).toBeGreaterThan(cursor);
      cursor = body.cursor.next;
    }

    expect(seen.size).toBe(270);
    expect(latest).toBeGreaterThanOrEqual(271);
    expect(types.has("create")).toBe(true);
    expect(types.has("delete")).toBe(true);

    const empty = (await (
      await api(`/v1/people/changes?cursor=${latest}`)
    ).json()) as ChangesResponse;
    expect(empty.data).toHaveLength(0);
    expect(empty.cursor.next).toBe(latest);
    expect(empty.cursor.has_more).toBe(false);
  });

  it("rejects an empty search query", async () => {
    const response = await api("/v1/people/search?q=");
    expect(response.status).toBe(400);
  });

  it("returns 404 for an unknown person", async () => {
    const response = await api("/v1/people/does-not-exist");
    expect(response.status).toBe(404);
    expect(((await response.json()) as ApiPersonResponse).error?.code).toBe("NOT_FOUND");
  });

  it("accepts a plain JSON body for search-derived fixtures", async () => {
    const response = await api(
      "/v1/people",
      jsonBody(personPayload("SearchFixture", { is_web: true })),
    );
    expect(response.status).toBe(201);
  });
});
