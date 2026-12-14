import { describe, expect, it } from "vitest";
import peopleSeed from "./fixtures/people.seed.json";
import { api, jsonBody, personPayload } from "./helpers";
import type { ApiPersonResponse } from "./helpers";

interface SyncResponse {
  results: Array<{
    operation_id: string;
    action: string;
    status: string;
    people_id: string | null;
    version: number | null;
    change_id: number | null;
    error_code?: string;
    message?: string;
    replayed: boolean;
  }>;
  changes: ApiPersonResponse["data"][];
  cursor: { since: number; next: number; latest: number; has_more: boolean };
}

interface ChangesResponse {
  data: ApiPersonResponse["data"][];
  cursor: { since: number; next: number; latest: number; has_more: boolean };
}

async function sync(body: unknown): Promise<{ response: Response; body: SyncResponse }> {
  const response = await api("/v1/people/sync", jsonBody(body));
  return { response, body: (await response.json()) as SyncResponse };
}

describe("sync and change feed", () => {
  it("walks the seeded change feed to completion", async () => {
    const limit = 4;
    let cursor = 0;
    let pages = 0;
    const ids = new Set<number>();

    while (true) {
      const response = await api(`/v1/people/changes?cursor=${cursor}&limit=${limit}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as ChangesResponse;
      for (const record of body.data) ids.add(record.person.id);
      pages += 1;
      if (!body.cursor.has_more) {
        expect(body.cursor.next).toBe(body.cursor.latest);
        break;
      }
      cursor = body.cursor.next;
    }

    expect(pages).toBe(Math.ceil(peopleSeed.length / limit));
    expect(ids).toEqual(new Set(peopleSeed.map((person) => person.id)));
  });

  it("applies a create once and replays it idempotently", async () => {
    const payload = {
      cursor: 0,
      limit: 10,
      changes: [
        {
          operation_id: "test-sync-create-0001",
          action: "upsert",
          person: personPayload("SyncCreate"),
        },
      ],
    };

    const first = await sync(payload);
    expect(first.response.status).toBe(200);
    expect(first.response.headers.get("Cache-Control")).toBe("no-store");
    expect(first.body.results[0]).toMatchObject({
      operation_id: "test-sync-create-0001",
      action: "upsert",
      status: "applied",
      people_id: "testsynccreate-familysynccreate",
      version: 1,
      replayed: false,
    });
    expect(first.body.results[0].change_id).toBeGreaterThan(peopleSeed.length);
    expect(first.body.cursor.latest).toBeGreaterThan(peopleSeed.length);

    const replay = await sync(payload);
    expect(replay.response.status).toBe(200);
    expect(replay.body.results[0]).toMatchObject({
      status: "applied",
      version: 1,
      change_id: first.body.results[0].change_id,
      replayed: true,
    });

    const person = await api("/v1/people/testsynccreate-familysynccreate");
    expect(person.status).toBe(200);
    expect(((await person.json()) as ApiPersonResponse).data.meta.version).toBe(1);
  });

  it("ignores a conflicting body for an already-applied operation", async () => {
    const operationId = "test-sync-create-0001";
    const response = await sync({
      cursor: 0,
      changes: [
        {
          operation_id: operationId,
          action: "upsert",
          person: personPayload("DifferentSyncPerson"),
        },
      ],
    });
    expect(response.response.status).toBe(200);
    expect(response.body.results[0]).toMatchObject({
      operation_id: operationId,
      people_id: "testsynccreate-familysynccreate",
      replayed: true,
    });
  });

  it("applies updates with a version and reports conflicts", async () => {
    const peopleId = "testsynccreate-familysynccreate";

    const applied = await sync({
      cursor: 0,
      changes: [
        {
          operation_id: "test-sync-update-0001",
          action: "upsert",
          version: 1,
          person: {
            ...personPayload("SyncCreate"),
            people_id: peopleId,
            is_drama: true,
            th_info: {
              nickname: "ทดสอบSyncCreate",
              firstname: "นามสกุลSyncCreate",
              gender: "ผู้หญิง",
              mean: "แก้ไขผ่าน sync",
            },
          },
        },
      ],
    });
    expect(applied.body.results[0]).toMatchObject({
      status: "applied",
      version: 2,
      replayed: false,
    });

    const stale = await sync({
      cursor: 0,
      changes: [
        {
          operation_id: "test-sync-update-stale",
          action: "upsert",
          version: 1,
          person: {
            ...personPayload("SyncCreate"),
            people_id: peopleId,
            is_drama: false,
          },
        },
      ],
    });
    expect(stale.body.results[0]).toMatchObject({
      status: "conflict",
      error_code: "VERSION_CONFLICT",
      version: 2,
      replayed: false,
    });

    const replay = await sync({
      cursor: 0,
      changes: [
        {
          operation_id: "test-sync-update-stale",
          action: "upsert",
          version: 1,
          person: {
            ...personPayload("SyncCreate"),
            people_id: peopleId,
            is_drama: false,
          },
        },
      ],
    });
    expect(replay.body.results[0]).toMatchObject({
      status: "conflict",
      error_code: "VERSION_CONFLICT",
      version: 2,
      replayed: true,
    });
  });

  it("requires a version when updating an existing person", async () => {
    const response = await sync({
      cursor: 0,
      changes: [
        {
          operation_id: "test-sync-update-no-version",
          action: "upsert",
          person: {
            ...personPayload("SyncCreate"),
            people_id: "testsynccreate-familysynccreate",
          },
        },
      ],
    });
    expect(response.body.results[0]).toMatchObject({
      status: "validation_error",
      error_code: "PRECONDITION_REQUIRED",
      version: null,
    });
  });

  it("soft deletes through sync and replays the delete", async () => {
    const peopleId = "testsynccreate-familysynccreate";
    const deleteBody = {
      cursor: 0,
      changes: [
        {
          operation_id: "test-sync-delete-0001",
          action: "delete",
          people_id: peopleId,
          version: 2,
        },
      ],
    };

    const deleted = await sync(deleteBody);
    expect(deleted.body.results[0]).toMatchObject({
      status: "applied",
      version: 3,
      replayed: false,
    });

    const replay = await sync(deleteBody);
    expect(replay.body.results[0]).toMatchObject({
      status: "applied",
      version: 3,
      replayed: true,
    });

    const visible = await api(`/v1/people/${peopleId}?include_deleted=true`);
    expect(((await visible.json()) as ApiPersonResponse).data.meta.deleted_at).toBeTruthy();

    const changes = (await (
      await api(`/v1/people/changes?cursor=${deleted.body.results[0].change_id! - 1}`)
    ).json()) as ChangesResponse;
    const deletedRecord = changes.data.find(
      (record) => record.person.people_id === peopleId,
    );
    expect(deletedRecord?.meta.change_type).toBe("delete");
    expect(deletedRecord?.meta.deleted_at).toBeTruthy();
  });

  it("reports not_found for deleting an unknown person", async () => {
    const response = await sync({
      cursor: 0,
      changes: [
        {
          operation_id: "test-sync-delete-missing",
          action: "delete",
          people_id: "missing-person",
          version: 1,
        },
      ],
    });
    expect(response.body.results[0]).toMatchObject({
      status: "not_found",
      error_code: "NOT_FOUND",
      people_id: "missing-person",
      replayed: false,
    });
  });

  it("rejects malformed sync operations", async () => {
    const response = await api(
      "/v1/people/sync",
      jsonBody({
        cursor: 0,
        changes: [{ operation_id: "short", action: "upsert", person: {} }],
      }),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as ApiPersonResponse).error?.code).toBe(
      "VALIDATION_ERROR",
    );
  });

  it("applies concurrent retries exactly once", async () => {
    const payload = {
      cursor: peopleSeed.length,
      changes: [{
        operation_id: "test-sync-concurrent-create",
        action: "upsert",
        person: personPayload("ConcurrentSync"),
      }],
    };
    const responses = await Promise.all([sync(payload), sync(payload)]);
    expect(responses.map(({ response }) => response.status)).toEqual([200, 200]);
    const results = responses.map(({ body }) => body.results[0]);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(results[0]).toMatchObject({ status: "applied", version: 1 });
    expect(results[1]).toEqual({ ...results[0], replayed: !results[0].replayed });
  });
});
