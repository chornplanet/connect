import { Hono } from "hono";
import type { AppContext } from "../types/env";
import { nowIso } from "../lib/http";

export const healthRoutes = new Hono<AppContext>();

healthRoutes.get("/", async (c) => {
  try {
    await c.env.DB.prepare("SELECT 1 AS ok").first();
    return c.json({
      status: "ok",
      service: "d1-sqlite",
      timestamp: nowIso(),
    });
  } catch {
    return c.json(
      {
        status: "error",
        service: "d1-sqlite",
        timestamp: nowIso(),
      },
      503,
    );
  }
});
