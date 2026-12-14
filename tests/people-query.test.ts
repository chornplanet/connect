import { describe, expect, it } from "vitest";
import peopleSeed from "./fixtures/people.seed.json";
import { api, createPerson, jsonBody, personPayload } from "./helpers";
import type { ApiPersonResponse } from "./helpers";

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

describe("listing, search, and statistics", () => {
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
    expect(body.data.total).toBe(peopleSeed.length);
    expect(body.data.active).toBe(peopleSeed.length);
    expect(body.data.deleted).toBe(0);
    const roles = [...new Set(peopleSeed.map((person) => person.role))];
    expect(body.data.by_role).toHaveLength(roles.length);
    expect(body.data.by_role).toEqual(expect.arrayContaining(roles.map((role) => ({
      role,
      count: peopleSeed.filter((person) => person.role === role).length,
    }))));
    expect(body.data.by_project.web).toBe(
      peopleSeed.filter((person) => person.is_web).length,
    );
    expect(body.data.by_project.warrior).toBe(
      peopleSeed.filter((person) => person.is_warrior).length,
    );
    expect(body.data.latest_change_id).toBe(peopleSeed.length);
    expect(body.data.age.known).toBe(
      peopleSeed.filter((person) => person.age !== undefined).length,
    );
  });

  it("paginates people with a stable total", async () => {
    const page = 2;
    const limit = 4;
    const offset = (page - 1) * limit;
    const response = await api(`/v1/people?page=${page}&limit=${limit}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as ListResponse;
    expect(body.data.map((record) => record.person.id)).toEqual(
      peopleSeed.slice(offset, offset + limit).map((person) => person.id),
    );
    expect(body.pagination).toEqual({
      page,
      limit,
      total: peopleSeed.length,
      total_pages: Math.ceil(peopleSeed.length / limit),
    });
  });

  it("filters by project, gender, and flags", async () => {
    const web = (await (await api("/v1/people?project=web&limit=100")).json()) as ListResponse;
    expect(web.data.length).toBeGreaterThan(0);
    expect(web.data.every((record) => record.person.is_web)).toBe(true);
    expect(web.pagination.total).toBe(peopleSeed.filter((person) => person.is_web).length);

    const warrior = (await (
      await api("/v1/people?project=warrior&limit=100")
    ).json()) as ListResponse;
    expect(warrior.data.every((record) => record.person.is_warrior)).toBe(true);
    expect(warrior.data).toHaveLength(peopleSeed.filter((person) => person.is_warrior).length);

    const males = (await (await api("/v1/people?gender=male&limit=100")).json()) as ListResponse;
    expect(males.data.length).toBeGreaterThan(0);
    expect(males.data.every((record) => record.person.en_info.gender === "Male")).toBe(true);

    const drama = (await (
      await api("/v1/people?is_drama=true&limit=100")
    ).json()) as ListResponse;
    expect(drama.data.every((record) => record.person.is_drama)).toBe(true);
    expect(drama.data).toHaveLength(peopleSeed.filter((person) => person.is_drama).length);
  });

  it("filters by new and existing roles without changing project flag precedence", async () => {
    for (const query of ["role=singer", "project=Singer", "role=warrior", "project=lanna"]) {
      const role = query.split("=")[1].toLowerCase();
      const response = await api(`/v1/people?${query}`);
      expect(response.status).toBe(200);
      const body = await response.json<ListResponse>();
      expect(body.data.map((record) => record.person.people_id)).toEqual(
        peopleSeed.filter((person) => person.role === role).map((person) => person.people_id),
      );
    }
    const empty = await api("/v1/people?project=unused-role");
    expect(empty.status).toBe(200);
    expect((await empty.json<ListResponse>()).data).toEqual([]);
  });

  it("rejects malformed project, role, and other queries", async () => {
    const badProject = await api("/v1/people?project=bad_project");
    expect(badProject.status).toBe(400);
    expect((await badProject.json<ApiPersonResponse>()).error?.code).toBe("INVALID_PROJECT");
    expect((await api("/v1/people?role=Singer")).status).toBe(400);
    const unknownSort = await api("/v1/people?sort=unknown");
    expect(unknownSort.status).toBe(400);
    const badLimit = await api("/v1/people?limit=500");
    expect(badLimit.status).toBe(400);
  });

  it("searches Thai and English names", async () => {
    const [person] = peopleSeed;
    const englishNickname = person.en_info.nickname;
    const english = (await (
      await api(`/v1/people/search?q=${encodeURIComponent(englishNickname)}&lang=en`)
    ).json()) as ListResponse & { query: { q: string; lang: string } };
    expect(english.data.map((record) => record.person.people_id)).toContain(
      person.people_id,
    );
    expect(english.query).toEqual({ q: englishNickname, lang: "en" });

    const thai = (await (
      await api(`/v1/people/search?q=${encodeURIComponent(person.th_info.nickname)}&lang=th`)
    ).json()) as ListResponse;
    expect(thai.data.map((record) => record.person.people_id)).toContain(
      person.people_id,
    );

    const all = (await (
      await api(`/v1/people/search?q=${encodeURIComponent(person.en_info.firstname)}`)
    ).json()) as ListResponse;
    expect(all.data.map((record) => record.person.people_id)).toContain(person.people_id);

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
    expect(all.pagination.total).toBe(peopleSeed.length + 1);
  });

  it("keeps the change feed cursor-stable and complete", async () => {
    let cursor = 0;
    let latest = 0;
    const seen = new Set<string>();
    const types = new Set<string>();

    for (let page = 0; page < 10; page += 1) {
      const response = await api(`/v1/people/changes?cursor=${cursor}&limit=4`);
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

    expect(seen.size).toBe(peopleSeed.length + 1);
    expect(latest).toBe(peopleSeed.length + 2);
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
