import { Hono, type Context } from "hono";
import { ApiError } from "../lib/errors";
import { parseJsonBody, parseParams, parseQuery, readExpectedVersion, setRecordHeaders } from "../lib/http";
import {
  zoneCategoryIdParams, zoneCategoryInput, zoneCategoryList, zoneCategoryPatch, zoneInput, zoneIdParams,
  defaultZoneLanguage, zoneList, zonePatch, zoneVisibility, type ZoneLanguage,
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
    c.header("Location", location);
    return c.json({ data }, 201);
  }
  return c.json({ data }, 200);
}

const notFound = () => {
  throw new ApiError(404, "NOT_FOUND", "Route not found.");
};
zoneRoutes.all("/th/en", notFound);
zoneRoutes.all("/th/en/*", notFound);

for (const base of ["/th", "/en", ""] as const) {
  const language: ZoneLanguage = base === "/en" ? "en" : defaultZoneLanguage;
  const location = `${zonePath}/${language}`;
  zoneRoutes.get(`${base}/categories`, async (c) =>
    c.json(await listZoneCategories(c.env.DB, parseQuery(c, zoneCategoryList), language)));
  zoneRoutes.post(`${base}/categories`, async (c) => {
    const created = await createZoneCategory(c.env.DB, await parseJsonBody(c, zoneCategoryInput), language);
    return recordResponse(c, created, `${location}/categories/${created.id}`);
  });
  zoneRoutes.get(`${base}/categories/:zone_category_id`, async (c) => {
    const { include_deleted } = parseQuery(c, zoneVisibility);
    return recordResponse(c, await getZoneCategory(c.env.DB, parseParams(c, zoneCategoryIdParams), include_deleted, language));
  });
  zoneRoutes.patch(`${base}/categories/:zone_category_id`, async (c) =>
    recordResponse(c, await changeZoneCategory(c.env.DB, parseParams(c, zoneCategoryIdParams),
      readExpectedVersion(c), { operation: "update", patch: await parseJsonBody(c, zoneCategoryPatch) }, language)));
  zoneRoutes.delete(`${base}/categories/:zone_category_id`, async (c) =>
    recordResponse(c, await changeZoneCategory(c.env.DB, parseParams(c, zoneCategoryIdParams),
      readExpectedVersion(c), { operation: "delete" }, language)));
  zoneRoutes.post(`${base}/categories/:zone_category_id/restore`, async (c) =>
    recordResponse(c, await changeZoneCategory(c.env.DB, parseParams(c, zoneCategoryIdParams),
      readExpectedVersion(c), { operation: "restore" }, language)));

  zoneRoutes.get(base || "/", async (c) =>
    c.json(await listZones(c.env.DB, parseQuery(c, zoneList), language)));
  zoneRoutes.post(base || "/", async (c) => {
    const created = await createZone(c.env.DB, await parseJsonBody(c, zoneInput), language);
    return recordResponse(c, created, `${location}/${created.id}`);
  });
  zoneRoutes.get(`${base}/:zone_id`, async (c) => {
    const { include_deleted } = parseQuery(c, zoneVisibility);
    return recordResponse(c, await getZone(c.env.DB, parseParams(c, zoneIdParams), include_deleted, language));
  });
  zoneRoutes.patch(`${base}/:zone_id`, async (c) =>
    recordResponse(c, await changeZone(c.env.DB, parseParams(c, zoneIdParams), readExpectedVersion(c), {
      operation: "update", patch: await parseJsonBody(c, zonePatch),
    }, language)));
  zoneRoutes.delete(`${base}/:zone_id`, async (c) =>
    recordResponse(c, await changeZone(c.env.DB, parseParams(c, zoneIdParams), readExpectedVersion(c), {
      operation: "delete",
    }, language)));
  zoneRoutes.post(`${base}/:zone_id/restore`, async (c) =>
    recordResponse(c, await changeZone(c.env.DB, parseParams(c, zoneIdParams), readExpectedVersion(c), {
      operation: "restore",
    }, language)));
}
