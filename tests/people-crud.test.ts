import { describe, expect, it } from "vitest";
import peopleSeed from "./fixtures/people.seed.json";
import { api, createPerson, jsonBody, personPayload } from "./helpers";
import type { ApiPersonResponse } from "./helpers";

describe("people CRUD", () => {
  it("returns an existing person with its record version", async () => {
    const [person] = peopleSeed;
    const response = await api(`/v1/people/${person.people_id}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe('"1"');
    expect(response.headers.get("X-Record-Version")).toBe("1");

    const body = (await response.json()) as ApiPersonResponse;
    expect(body.data.person).toEqual({ ...person, image: { count: 0, srcs: [] } });
    expect(Object.keys(body.data.person)).toEqual([
      "id",
      "people_id",
      "gendercide",
      "is_web",
      "is_warrior",
      "is_multiverse",
      "role",
      "is_style",
      "is_drama",
      "image",
      "th_info",
      "en_info",
    ]);
    expect(body.data.meta.version).toBe(1);
    expect(body.data.meta.deleted_at).toBeNull();
  });

  it("creates a person and generates people_id, gendercide, and id", async () => {
    const { response, body } = await createPerson("CreateOne", {
      is_web: true,
      role: "warrior",
      age: 30,
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("Location")).toBe("/v1/people/testcreateone-familycreateone");
    expect(response.headers.get("ETag")).toBe('"1"');
    expect(body.data.person.people_id).toBe("testcreateone-familycreateone");
    expect(body.data.person.gendercide).toBe("w0007");
    expect(body.data.person.id).toBeGreaterThan(peopleSeed.at(-1)!.id);
    expect(body.data.person.age).toBe(30);
    expect(body.data.meta.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("updates with If-Match and increments the version", async () => {
    const created = await createPerson("UpdateOne");
    const peopleId = created.body.data.person.people_id;

    const response = await api(`/v1/people/${peopleId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "If-Match": '"1"' },
      body: JSON.stringify({
        is_drama: true,
        th_info: { mean: "ความหมายใหม่", personality: "ร่าเริง" },
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("ETag")).toBe('"2"');

    const body = (await response.json()) as ApiPersonResponse;
    expect(body.data.person.is_drama).toBe(true);
    expect(body.data.person.th_info.mean).toBe("ความหมายใหม่");
    expect(body.data.person.th_info.personality).toBe("ร่าเริง");
    expect(body.data.meta.version).toBe(2);
  });

  it("rejects stale versions with 409 and the current version", async () => {
    const created = await createPerson("ConflictOne");
    const peopleId = created.body.data.person.people_id;

    await api(`/v1/people/${peopleId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "If-Match": '"1"' },
      body: JSON.stringify({ is_web: true }),
    });

    const response = await api(`/v1/people/${peopleId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "If-Match": '"1"' },
      body: JSON.stringify({ is_web: false }),
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as ApiPersonResponse;
    expect(body.error?.code).toBe("VERSION_CONFLICT");
    expect(body.error?.details).toEqual({ current_version: 2 });
  });

  it("creates, updates, searches, and clears an extensible role", async () => {
    const created = await createPerson("DynamicRole", { role: "singer" });
    expect(created.response.status).toBe(201);
    const person = created.body.data.person;
    expect(person.role).toBe("singer");
    const path = `/v1/people/${person.people_id}`;
    const patchRole = (role: string | null, version: number) => api(path, {
      method: "PATCH",
      headers: { "If-Match": `"${version}"` },
      body: JSON.stringify({ role }),
    });

    expect((await patchRole("Singer", 1)).status).toBe(400);
    const unchanged = await (await api(path)).json<ApiPersonResponse>();
    expect(unchanged.data).toEqual(created.body.data);

    const updated = await patchRole("backup-musician", 1);
    expect(updated.status).toBe(200);
    expect((await updated.json<ApiPersonResponse>()).data.person).toEqual({
      ...person, role: "backup-musician",
    });
    const search = await api("/v1/people/search?q=TestDynamicRole&lang=en");
    expect(search.status).toBe(200);
    expect((await search.json<{ data: ApiPersonResponse["data"][] }>()).data.map((record) => record.person))
      .toEqual([{ ...person, role: "backup-musician" }]);

    const cleared = await patchRole(null, 2);
    expect(cleared.status).toBe(200);
    expect((await cleared.json<ApiPersonResponse>()).data.person).toEqual({ ...person, role: null });
  });

  it.each(["Singer", "backup dancer", "backup_dancer", "-singer", "singer-", "", "a".repeat(101)])(
    "rejects invalid role %j on create",
    async (role) => {
      const { response, body } = await createPerson("InvalidRole", { role });
      expect(response.status).toBe(400);
      expect(body.error?.code).toBe("VALIDATION_ERROR");
    },
  );

  it("accepts the version query parameter and rejects missing preconditions", async () => {
    const created = await createPerson("VersionQuery");
    const peopleId = created.body.data.person.people_id;

    const missing = await api(`/v1/people/${peopleId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ is_web: true }),
    });
    expect(missing.status).toBe(428);
    expect(((await missing.json()) as ApiPersonResponse).error?.code).toBe(
      "PRECONDITION_REQUIRED",
    );

    const updated = await api(`/v1/people/${peopleId}?version=1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ is_web: true }),
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as ApiPersonResponse).data.meta.version).toBe(2);
  });

  it("soft deletes and hides the person by default", async () => {
    const created = await createPerson("DeleteOne");
    const peopleId = created.body.data.person.people_id;

    const response = await api(`/v1/people/${peopleId}`, {
      method: "DELETE",
      headers: { "If-Match": '"1"' },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as ApiPersonResponse;
    expect(body.data.meta.version).toBe(2);
    expect(body.data.meta.deleted_at).toBeTruthy();

    const hidden = await api(`/v1/people/${peopleId}`);
    expect(hidden.status).toBe(404);

    const visible = await api(`/v1/people/${peopleId}?include_deleted=true`);
    expect(visible.status).toBe(200);
    expect(((await visible.json()) as ApiPersonResponse).data.meta.deleted_at).toBeTruthy();

    const deletedAgain = await api(`/v1/people/${peopleId}`, {
      method: "DELETE",
      headers: { "If-Match": '"2"' },
    });
    expect(deletedAgain.status).toBe(404);
  });

  it("rejects duplicate active full names", async () => {
    const created = await createPerson("DuplicateName");
    const duplicate = personPayload("DuplicateName");
    const response = await api("/v1/people", jsonBody(duplicate));
    expect(response.status).toBe(409);
    expect(((await response.json()) as ApiPersonResponse).error?.code).toBe("DUPLICATE_NAME");
    expect(created.response.status).toBe(201);
  });

  it("allows reusing a name after soft deletion", async () => {
    const created = await createPerson("ReuseName");
    const peopleId = created.body.data.person.people_id;

    await api(`/v1/people/${peopleId}`, {
      method: "DELETE",
      headers: { "If-Match": '"1"' },
    });

    const reused = await api(
      "/v1/people",
      jsonBody(personPayload("ReuseName", { people_id: "reuse-name-two" })),
    );
    expect(reused.status).toBe(201);
    const body = (await reused.json()) as ApiPersonResponse;
    expect(body.data.person.people_id).toBe("reuse-name-two");
    expect(body.data.person.gendercide).not.toBe(created.body.data.person.gendercide);
  });

  it("keeps people_id unique even after soft deletion", async () => {
    const created = await createPerson("KeepId", { people_id: "keep-id-one" });
    await api(`/v1/people/${created.body.data.person.people_id}`, {
      method: "DELETE",
      headers: { "If-Match": '"1"' },
    });

    const duplicate = await api(
      "/v1/people",
      jsonBody(personPayload("KeepId", { people_id: "keep-id-one" })),
    );
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as ApiPersonResponse).error?.code).toBe(
      "DUPLICATE_PEOPLE_ID",
    );
  });

  it("validates gender consistency and immutable fields", async () => {
    const badGender = personPayload("BadGender", {
      en_info: {
        nickname: "BadGender",
        firstname: "FamilyBadGender",
        gender: "Male",
        mean: null,
      },
    });
    const invalid = await api("/v1/people", jsonBody(badGender));
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as ApiPersonResponse).error?.code).toBe(
      "VALIDATION_ERROR",
    );

    const created = await createPerson("Immutable");
    const patched = await api(`/v1/people/${created.body.data.person.people_id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "If-Match": '"1"' },
      body: JSON.stringify({ gendercide: "w9999" }),
    });
    expect(patched.status).toBe(400);
  });

  it("does not allow clients to supply id or unknown fields", async () => {
    const payload = { ...personPayload("ClientId"), id: 9999 };
    const response = await api("/v1/people", jsonBody(payload));
    expect(response.status).toBe(400);
  });

  it("logs only the winning mutation when two updates race", async () => {
    const created = await createPerson("ConcurrentUpdate");
    expect(created.response.status).toBe(201);
    const path = `/v1/people/${created.body.data.person.people_id}`;
    const stats = await (await api("/v1/people/statistics")).json() as {
      data: { latest_change_id: number };
    };
    const responses = await Promise.all([31, 32].map((age) => api(path, {
      method: "PATCH",
      headers: { "If-Match": '"1"' },
      body: JSON.stringify({ age }),
    })));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const changes = await (
      await api(`/v1/people/changes?cursor=${stats.data.latest_change_id}`)
    ).json() as { data: ApiPersonResponse["data"][]; cursor: { latest: number } };
    expect(changes.cursor.latest).toBe(stats.data.latest_change_id + 1);
    expect(changes.data).toHaveLength(1);
    expect(changes.data[0].meta).toMatchObject({ version: 2, change_type: "update" });
  });
});
