import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, jsonBody } from "./helpers";

const base = "/google-indexing/v1";
const date = "2026-12-18";
const row = { reason: "Page with redirect", source: "Website", validation: "Failed", trend: "down", pages: 1249 };
const put = (value: unknown) => ({ ...jsonBody(value), method: "PUT" });

describe("Google indexing REST and D1", () => {
  it("requires a bearer token on reads and writes", async () => {
    expect((await api(`${base}/records`, {}, null)).status).toBe(401);
    expect((await api(`${base}/snapshots/${date}`, put({ rows: [row] }), "invalid")).status).toBe(401);
  });

  it("creates, reads, replaces and deletes a record", async () => {
    const single = { ...row, latest_status_date: "2026-12-16" };
    const created = await api(`${base}/records`, jsonBody(single));
    expect(created.status).toBe(201);
    const { data } = await created.json<{ data: { id: number } }>();
    const url = `${base}/records/${data.id}`;
    expect(created.headers.get("Location")).toBe(url);
    expect((await api(`${base}/records`, jsonBody(single))).status).toBe(409);
    expect(await (await api(url)).json()).toEqual({ data: { id: data.id, ...single } });
    expect(await (await api(url, put({ ...single, pages: 2 }))).json())
      .toEqual({ data: { id: data.id, ...single, pages: 2 } });
    expect((await api(url, { method: "DELETE" })).status).toBe(204);
    expect((await api(url)).status).toBe(404);
  });

  it("retains stable IDs across retries and preserves earlier snapshots", async () => {
    const rows = [row, { ...row, reason: "Not found (404)", pages: 123 }];
    const snapshot = `${base}/snapshots/${date}`;
    const first = await api(snapshot, put({ rows }));
    expect(first.status).toBe(200);
    const firstBody = await first.json<{ data: { id: number }[] }>();
    expect(await (await api(snapshot, put({ rows }))).json()).toEqual(firstBody);
    expect((await api(`${base}/snapshots/2026-12-17`, put({ rows }))).status).toBe(200);
    const list = `${base}/records?latest_status_date=${date}`;
    const page = await (await api(`${list}&limit=1`)).json<{ next_after_id: number }>();
    expect(page.next_after_id).toBe(firstBody.data[0].id);
    expect(await (await api(`${list}&after_id=${page.next_after_id}`)).json())
      .toEqual({ data: [firstBody.data[1]], next_after_id: null });
    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM google_indexing WHERE latest_status_date IN (?, ?)")
      .bind(date, "2026-12-17").first<number>("count");
    expect(count).toBe(4);
  });

  it("rejects invalid data and rolls back a failed snapshot batch", async () => {
    const rollbackDate = "2026-12-19";
    const snapshot = `${base}/snapshots/${rollbackDate}`;
    expect((await api(snapshot, put({ rows: [row, row] }))).status).toBe(400);
    expect((await api(snapshot, put({ rows: [{ ...row, pages: -1 }] }))).status).toBe(400);
    expect((await api(`${base}/snapshots/2026-02-30`, put({ rows: [row] }))).status).toBe(400);
    await env.DB.prepare(`
      CREATE TRIGGER fail_indexing_test BEFORE INSERT ON google_indexing
      WHEN NEW.reason = 'Fail test' BEGIN SELECT RAISE(ABORT, 'Snapshot test failure'); END
    `).run();
    try {
      expect((await api(snapshot, put({ rows: [row, { ...row, reason: "Fail test" }] }))).status).toBe(500);
      expect(await (await api(`${base}/records?latest_status_date=${rollbackDate}`)).json())
        .toEqual({ data: [], next_after_id: null });
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_indexing_test").run();
    }
  });
});
