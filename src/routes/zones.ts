import { Hono, type Context } from "hono";
import { ApiError } from "../lib/errors";
import { parseJsonBody, parseParams, parseQuery, readExpectedVersion, setRecordHeaders } from "../lib/http";
import {
  zoneCategoryIdParams, zoneCategoryInput, zoneCategoryList, zoneCategoryPatch, zoneInput, zoneIdParams,
  zoneList, zonePatch, zoneVisibility,
} from "../schemas/zone.schema";
import {
  changeZone, changeZoneCategory, createZone, createZoneCategory, getZone, getZoneCategory,
  listZoneCategories, listZones,
} from "../services/zone.service";
import type { AppContext } from "../types/env";

export const zonePath = "/v1/zones";
export const zoneRoutes = new Hono<AppContext>();

function recordResponse<T extends { version: number }>(c: Context<AppContext>, data: T, location?: string) {
  setRecordHeaders(c, data.version);
  if (location) {
    c.header("Location", `${zonePath}/th${location}`);
    return c.json({ data }, 201);
  }
  return c.json({ data }, 200);
}

const notFound = () => {
  throw new ApiError(404, "NOT_FOUND", "Route not found.");
};

for (const base of ["/th", ""] as const) {
  zoneRoutes.all(`${base}/en`, notFound);
  zoneRoutes.all(`${base}/en/*`, notFound);

  zoneRoutes.get(`${base}/categories`, async (c) =>
    c.json(await listZoneCategories(c.env.DB, parseQuery(c, zoneCategoryList))));
  zoneRoutes.post(`${base}/categories`, async (c) => {
    const created = await createZoneCategory(c.env.DB, await parseJsonBody(c, zoneCategoryInput));
    return recordResponse(c, created, `/categories/${created.id}`);
  });
  zoneRoutes.get(`${base}/categories/:zone_category_id`, async (c) => {
    const { include_deleted } = parseQuery(c, zoneVisibility);
    return recordResponse(c, await getZoneCategory(c.env.DB, parseParams(c, zoneCategoryIdParams), include_deleted));
  });
  zoneRoutes.patch(`${base}/categories/:zone_category_id`, async (c) =>
    recordResponse(c, await changeZoneCategory(c.env.DB, parseParams(c, zoneCategoryIdParams),
      readExpectedVersion(c), { operation: "update", patch: await parseJsonBody(c, zoneCategoryPatch) })));
  zoneRoutes.delete(`${base}/categories/:zone_category_id`, async (c) =>
    recordResponse(c, await changeZoneCategory(c.env.DB, parseParams(c, zoneCategoryIdParams),
      readExpectedVersion(c), { operation: "delete" })));
  zoneRoutes.post(`${base}/categories/:zone_category_id/restore`, async (c) =>
    recordResponse(c, await changeZoneCategory(c.env.DB, parseParams(c, zoneCategoryIdParams),
      readExpectedVersion(c), { operation: "restore" })));

  zoneRoutes.get(base || "/", async (c) =>
    c.json(await listZones(c.env.DB, parseQuery(c, zoneList))));
  zoneRoutes.post(base || "/", async (c) => {
    const created = await createZone(c.env.DB, await parseJsonBody(c, zoneInput));
    return recordResponse(c, created, `/${created.id}`);
  });
  zoneRoutes.get(`${base}/:zone_id`, async (c) => {
    const { include_deleted } = parseQuery(c, zoneVisibility);
    return recordResponse(c, await getZone(c.env.DB, parseParams(c, zoneIdParams), include_deleted));
  });
  zoneRoutes.patch(`${base}/:zone_id`, async (c) =>
    recordResponse(c, await changeZone(c.env.DB, parseParams(c, zoneIdParams), readExpectedVersion(c), {
      operation: "update", patch: await parseJsonBody(c, zonePatch),
    })));
  zoneRoutes.delete(`${base}/:zone_id`, async (c) =>
    recordResponse(c, await changeZone(c.env.DB, parseParams(c, zoneIdParams), readExpectedVersion(c), {
      operation: "delete",
    })));
  zoneRoutes.post(`${base}/:zone_id/restore`, async (c) =>
    recordResponse(c, await changeZone(c.env.DB, parseParams(c, zoneIdParams), readExpectedVersion(c), {
      operation: "restore",
    })));
}
