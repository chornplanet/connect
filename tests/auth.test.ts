import { describe, expect, it } from "vitest";
import { api } from "./helpers";

describe("health and authentication", () => {
  it("serves health without authentication", async () => {
    const response = await api("/health", {}, null);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      service: string;
      timestamp: string;
    };
    expect(body.status).toBe("ok");
    expect(body.service).toBe("d1-sqlite");
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("rejects /v1 requests without a bearer token", async () => {
    const response = await api("/v1/people", {}, null);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("Bearer");
    const body = (await response.json()) as {
      error: { code: string; request_id: string };
    };
    expect(body.error.code).toBe("UNAUTHORIZED");
    expect(body.error.request_id).toBeTruthy();
  });

  it("rejects an incorrect bearer token", async () => {
    const response = await api("/v1/people", {}, "wrong-token");
    expect(response.status).toBe(401);
  });

  it("returns a JSON 404 for unknown routes", async () => {
    const response = await api("/v1/unknown");
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("requires JSON content type for mutations", async () => {
    const response = await api("/v1/people", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(response.status).toBe(415);
  });
});
