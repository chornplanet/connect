import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  zoneCategoryPage, zoneCategoryResult, zonePage, zoneResult,
} from "../src/schemas/zone.schema";
import { api } from "./helpers";

const root = "/v1/zones";

function write(path: string, method: string, body?: object, version?: number) {
  return api(`${root}${path}`, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
    ...(version !== undefined && { headers: { "If-Match": `"${version}"` } }),
  });
}

async function read<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const response = await api(`${root}${path}`);
  expect(response.status).toBe(200);
  return schema.parse(await response.json());
}

async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

describe("Wondergate Zones migrations", () => {
  it("preserves the Thai schema and seeds English with matching IDs and parents", async () => {
    const tables = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('zones', 'zone_categories') ORDER BY name",
    ).all<{ name: string }>();
    expect(tables.results).toEqual([{ name: "zone_categories" }, { name: "zones" }]);

    const zoneColumns = (await env.DB.prepare("PRAGMA table_info(zones)").all<{ name: string }>()).results
      .map((column) => column.name);
    expect(zoneColumns).toEqual(expect.arrayContaining([
      "id", "zone_name", "zone_group", "recommended_outfits", "version",
      "created_at", "updated_at", "deleted_at",
    ]));
    expect(zoneColumns).not.toContain("zone_no");

    const categoryColumns = (await env.DB.prepare("PRAGMA table_info(zone_categories)").all<{ name: string }>()).results
      .map((column) => column.name);
    expect(categoryColumns).toEqual(expect.arrayContaining([
      "id", "zone_id", "name", "recommended_outfits", "critical", "scenes", "mood", "reference",
      "version", "created_at", "updated_at", "deleted_at",
    ]));

    const triggers = (await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('zones', 'zone_categories') ORDER BY name",
    ).all<{ name: string }>()).results.map((row) => row.name);
    expect(triggers).toEqual([
      "zone_categories_active_parent_insert",
      "zone_categories_active_parent_update",
      "zone_categories_immutable_ids",
      "zones_immutable_ids",
      "zones_in_use",
    ]);

    expect(await env.DB.prepare("SELECT count(*) AS total FROM zones").first()).toEqual({ total: 39 });
    expect(await env.DB.prepare("SELECT count(*) AS total FROM zone_categories").first()).toEqual({ total: 195 });
    expect((await env.DB.prepare("SELECT id FROM zones ORDER BY id").all<{ id: number }>()).results
      .map((row) => row.id)).toEqual(Array.from({ length: 39 }, (_, index) => index + 1));
    expect((await env.DB.prepare("SELECT id FROM zone_categories ORDER BY id").all<{ id: number }>()).results
      .map((row) => row.id)).toEqual(Array.from({ length: 195 }, (_, index) => index + 1));
    expect((await env.DB.prepare(
      "SELECT name, seq FROM sqlite_sequence WHERE name IN ('zones', 'zone_categories') ORDER BY name",
    ).all()).results).toEqual([
      { name: "zone_categories", seq: 195 },
      { name: "zones", seq: 39 },
    ]);
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

    const [thaiZones, englishZones, thaiCategories, englishCategories] = await env.DB.batch([
      env.DB.prepare("SELECT id FROM zones ORDER BY id"),
      env.DB.prepare("SELECT id FROM zones_en ORDER BY id"),
      env.DB.prepare("SELECT id, zone_id FROM zone_categories ORDER BY id"),
      env.DB.prepare("SELECT id, zone_id FROM zone_categories_en ORDER BY id"),
    ]);
    expect(englishZones.results).toEqual(thaiZones.results);
    expect(englishCategories.results).toEqual(thaiCategories.results);
  });
});

describe("Wondergate Zones REST", () => {
  it("serves the Thai catalog from both /v1/zones and /v1/zones/th", async () => {
    expect((await api(root, {}, null)).status).toBe(401);

    const defaultPage = await (await api(root)).json();
    const thaiPage = await (await api(`${root}/th`)).json();
    expect(defaultPage).toEqual(thaiPage);
    const list = zonePage.parse(defaultPage);
    expect(list.pagination).toEqual({ page: 1, limit: 25, total: 39, total_pages: 2 });
    expect(list.data).toHaveLength(25);
    expect(list.data[0]).toMatchObject({
      id: 1,
      zone_name: "หุบเขาและขุนเขา",
      zone_group: "ธรรมชาติและท่องเที่ยว",
      version: 1,
      deleted_at: null,
    });
    expect(list.data[0].items).toHaveLength(5);
    expect(list.data[0].items[0]).toMatchObject({
      id: 1,
      zone_id: 1,
      name: "หมู่บ้านกระท่อมริมเขา (พื้นที่พักผ่อนอันอบอุ่น)",
      version: 1,
      deleted_at: null,
    });

    const all = await read("?limit=100", zonePage);
    expect(all.data).toHaveLength(39);
    expect(all.pagination).toEqual({ page: 1, limit: 100, total: 39, total_pages: 1 });
    expect(all.data.at(-1)).toMatchObject({ id: 39, zone_name: "การเดินทางในเมือง" });
    expect(all.data.at(-1)!.items.at(-1)).toMatchObject({ id: 195, name: "ชานชาลารถไฟ" });

    const second = await read("?page=2", zonePage);
    expect(second.data).toHaveLength(14);

    const group = "ธรรมชาติและท่องเที่ยว";
    const expectedGroupTotal = all.data.filter((zone) => zone.zone_group === group).length;
    expect(expectedGroupTotal).toBeGreaterThan(0);
    const grouped = await read(`?zone_group=${encodeURIComponent(group)}&limit=100`, zonePage);
    expect(grouped.pagination.total).toBe(expectedGroupTotal);
    expect(grouped.data.every((zone) => zone.zone_group === group)).toBe(true);

    const zone = await read("/1", zoneResult);
    const thaiZone = await read("/th/1", zoneResult);
    expect(zone).toEqual(thaiZone);
    expect(zone.data.items).toHaveLength(5);
    expect(zone.data.items[0]).toMatchObject({ id: 1, zone_id: 1 });

    const categories = await read("/categories?zone_id=1&limit=100", zoneCategoryPage);
    expect(categories.data.map((category) => category.id)).toEqual([1, 2, 3, 4, 5]);
    expect(categories.pagination).toEqual({ page: 1, limit: 100, total: 5, total_pages: 1 });
    const category = await read("/categories/1", zoneCategoryResult);
    expect(category.data).toEqual(zone.data.items[0]);
    expect((await read("/th/categories/1", zoneCategoryResult)).data).toEqual(category.data);
    const allCategories = await read("/categories?limit=100&page=2", zoneCategoryPage);
    expect(allCategories.pagination).toEqual({ page: 2, limit: 100, total: 195, total_pages: 2 });
    expect(allCategories.data).toHaveLength(95);

    await error(await api(`${root}/th/en`), 404, "NOT_FOUND");
    await error(await api(`${root}?page=0`), 400, "VALIDATION_ERROR");
    await error(await api(`${root}/not-a-number`), 400, "VALIDATION_ERROR");
    await error(await api(`${root}/categories/not-a-number`), 400, "VALIDATION_ERROR");
    await error(await api(`${root}/9999`), 404, "NOT_FOUND");
    await error(await api(`${root}/categories/9999`), 404, "NOT_FOUND");
  });

  it("serves English zones and categories with the same pagination and filters", async () => {
    expect((await api(`${root}/en`, {}, null)).status).toBe(401);
    const all = await read("/en?limit=100", zonePage);
    expect(all.pagination).toEqual({ page: 1, limit: 100, total: 39, total_pages: 1 });
    const first = (await read("/en/1", zoneResult)).data;
    expect(first).toEqual(all.data[0]);
    expect(first).toMatchObject({ id: 1, zone_name: "Mountains and Valleys", zone_group: "Nature and Travel" });
    const grouped = await read("/en?zone_group=Nature%20and%20Travel&limit=100", zonePage);
    expect(grouped.data).toEqual(all.data.filter(({ zone_group }) => zone_group === "Nature and Travel"));
    const categories = await read("/en/categories?zone_id=1", zoneCategoryPage);
    expect(categories.data).toEqual(first.items);
    const category = (await read("/en/categories/1", zoneCategoryResult)).data;
    expect(category).toEqual(first.items[0]);
    expect(category).toMatchObject({
      id: 1, zone_id: 1, name: "Hillside Cabins (A Cozy Mountain Retreat)", version: 1,
    });
  });

  it("keeps English writes and parent checks isolated from Thai", async () => {
    const thaiZone = await read("/1", zoneResult);
    const thaiCategory = await read("/categories/1", zoneCategoryResult);
    const zoneInput = { zone_name: "English test", zone_group: "Test", recommended_outfits: "Casual wear" };
    const createdZone = await write("/en", "POST", zoneInput);
    expect(createdZone.status).toBe(201);
    const englishId = zoneResult.parse(await createdZone.json()).data.id;
    expect(englishId).toBe(40);
    expect(createdZone.headers.get("Location")).toBe(`${root}/en/40`);
    await error(await api(`${root}/40`), 404, "NOT_FOUND");
    const categoryInput = {
      zone_id: englishId, name: "English category", recommended_outfits: "Casual wear",
      critical: { tiktok_shorts: "Panorama view" }, scenes: ["A test scene"], mood: "#Test", reference: "#Reference",
    };
    await error(await write("/categories", "POST", categoryInput), 400, "INVALID_ZONE");
    const createdCategory = await write("/en/categories", "POST", categoryInput);
    expect(createdCategory.status).toBe(201);
    expect(createdCategory.headers.get("Location")).toBe(`${root}/en/categories/196`);
    await error(await write("/en/40", "DELETE", undefined, 1), 409, "ZONE_IN_USE");
    expect((await write("/en/categories/196", "DELETE", undefined, 1)).status).toBe(200);
    expect((await write("/en/40", "DELETE", undefined, 1)).status).toBe(200);
    await error(await write("/en/categories/196/restore", "POST", undefined, 2), 400, "INVALID_ZONE");
    expect((await write("/en/40/restore", "POST", undefined, 2)).status).toBe(200);
    expect((await write("/en/categories/196/restore", "POST", undefined, 2)).status).toBe(200);
    expect((await write("/en/1", "PATCH", { zone_name: "English update" }, 1)).status).toBe(200);
    expect((await write("/en/categories/1", "PATCH", { mood: "#EnglishUpdate" }, 1)).status).toBe(200);
    expect(await read("/1", zoneResult)).toEqual(thaiZone);
    expect(await read("/categories/1", zoneCategoryResult)).toEqual(thaiCategory);
    await error(await api(`${root}/40`), 404, "NOT_FOUND");
  });

  it("writes zones and categories with versions, soft deletes, and parent guards", async () => {
    const zoneInput = {
      zone_name: "โซนทดสอบ",
      zone_group: "ทดสอบ",
      recommended_outfits: "ชุดลำลอง, ชุดทำงาน",
    };
    const createdZone = await write("", "POST", zoneInput);
    expect(createdZone.status).toBe(201);
    const createdZoneBody = zoneResult.parse(await createdZone.json());
    const zone = createdZoneBody.data;
    expect(zone).toMatchObject({ ...zoneInput, id: 40, version: 1, items: [], deleted_at: null });
    expect(createdZone.headers.get("Location")).toBe(`${root}/th/40`);
    expect(createdZone.headers.get("ETag")).toBe('"1"');
    expect(createdZone.headers.get("X-Record-Version")).toBe("1");

    const thaiZone = await write("/th", "POST", { ...zoneInput, zone_name: "โซนทดสอบสอง" });
    expect(thaiZone.status).toBe(201);
    const thaiZoneBody = zoneResult.parse(await thaiZone.json());
    expect(thaiZoneBody.data).toMatchObject({ id: 41, version: 1 });
    expect(thaiZone.headers.get("Location")).toBe(`${root}/th/41`);

    await error(await write("/40", "PATCH", { zone_name: "ไม่มีเวอร์ชัน" }), 428, "PRECONDITION_REQUIRED");
    const updatedZone = await write("/40", "PATCH", { zone_name: "โซนทดสอบแก้ไข" }, 1);
    expect(updatedZone.status).toBe(200);
    const updatedZoneBody = zoneResult.parse(await updatedZone.json());
    expect(updatedZoneBody.data).toMatchObject({ id: 40, zone_name: "โซนทดสอบแก้ไข", version: 2 });
    expect(updatedZone.headers.get("ETag")).toBe('"2"');
    await error(await write("/40", "PATCH", { zone_name: " conflict" }, 1), 409, "VERSION_CONFLICT");
    await error(await write("/40", "PATCH", { zone_no: "40" }, 2), 400, "VALIDATION_ERROR");
    await error(await write("/40", "PATCH", {}, 2), 400, "VALIDATION_ERROR");
    await error(await write("/th/41", "PATCH", { zone_name: "   " }, 1), 400, "VALIDATION_ERROR");

    const categoryInput = {
      zone_id: 40,
      name: "หมวดทดสอบ",
      recommended_outfits: "ชุดลำลอง",
      critical: { tiktok_shorts: "panorama view, image size 9:16, 1080x1920, full-body" },
      scenes: ["ฉากทดสอบหนึ่ง", "ฉากทดสอบสอง"],
      mood: "#ทดสอบ",
      reference: "#อ้างอิง",
    };
    await error(await write("/th/categories", "POST", { ...categoryInput, zone_id: 9999 }), 400, "INVALID_ZONE");
    await error(await write("/th/categories", "POST", { ...categoryInput, scenes: [] }), 400, "VALIDATION_ERROR");
    await error(await write("/th/categories", "POST", { ...categoryInput, critical: {} }), 400, "VALIDATION_ERROR");
    const createdCategory = await write("/th/categories", "POST", categoryInput);
    expect(createdCategory.status).toBe(201);
    const category = zoneCategoryResult.parse(await createdCategory.json()).data;
    expect(category).toMatchObject({ ...categoryInput, id: 196, version: 1, deleted_at: null });
    expect(createdCategory.headers.get("Location")).toBe(`${root}/th/categories/196`);

    const zoneWithCategory = await read("/40", zoneResult);
    expect(zoneWithCategory.data.items).toEqual([category]);

    await error(await write("/categories/196", "PATCH", { mood: "#ไม่มีเวอร์ชัน" }), 428, "PRECONDITION_REQUIRED");
    const updatedCategory = await write("/categories/196", "PATCH", { mood: "#แก้ไข", scenes: ["ฉากใหม่"] }, 1);
    expect(updatedCategory.status).toBe(200);
    const categoryV2 = zoneCategoryResult.parse(await updatedCategory.json()).data;
    expect(categoryV2).toMatchObject({ mood: "#แก้ไข", scenes: ["ฉากใหม่"], version: 2 });
    await error(await write("/categories/196", "PATCH", { zone_id: 41 }, 2), 400, "VALIDATION_ERROR");
    await error(await write("/categories/196", "PATCH", { mood: "#เก่า" }, 1), 409, "VERSION_CONFLICT");

    await error(await write("/40", "DELETE", undefined, 2), 409, "ZONE_IN_USE");
    const deletedCategory = await write("/categories/196", "DELETE", undefined, 2);
    expect(deletedCategory.status, await deletedCategory.clone().text()).toBe(200);
    const categoryV3 = zoneCategoryResult.parse(await deletedCategory.json()).data;
    expect(categoryV3.deleted_at).toEqual(expect.any(String));
    expect(categoryV3.version).toBe(3);
    await error(await api(`${root}/categories/196`), 404, "NOT_FOUND");
    expect((await read("/categories/196?include_deleted=true", zoneCategoryResult)).data).toEqual(categoryV3);
    expect((await read("/40", zoneResult)).data.items).toEqual([]);
    expect((await read("/40?include_deleted=true", zoneResult)).data.items).toEqual([categoryV3]);
    await error(await write("/categories/196", "PATCH", { mood: "#ลบแล้ว" }, 3), 404, "NOT_FOUND");

    const deletedZone = await write("/40", "DELETE", undefined, 2);
    expect(deletedZone.status, await deletedZone.clone().text()).toBe(200);
    const zoneV3 = zoneResult.parse(await deletedZone.json()).data;
    expect(zoneV3.deleted_at).toEqual(expect.any(String));
    expect(zoneV3.version).toBe(3);
    await error(await api(`${root}/40`), 404, "NOT_FOUND");
    expect((await read("/40?include_deleted=true", zoneResult)).data).toEqual(zoneV3);
    await error(await write("/categories/196/restore", "POST", undefined, 3), 400, "INVALID_ZONE");
    await error(await write("/categories", "POST", categoryInput), 400, "INVALID_ZONE");

    const restoredZone = await write("/40/restore", "POST", undefined, 3);
    expect(restoredZone.status).toBe(200);
    const zoneV4 = zoneResult.parse(await restoredZone.json()).data;
    expect(zoneV4).toMatchObject({ deleted_at: null, version: 4 });
    await error(await write("/40/restore", "POST", undefined, 4), 409, "ZONE_NOT_DELETED");

    const restoredCategory = await write("/categories/196/restore", "POST", undefined, 3);
    expect(restoredCategory.status).toBe(200);
    const categoryV4 = zoneCategoryResult.parse(await restoredCategory.json()).data;
    expect(categoryV4).toMatchObject({ deleted_at: null, version: 4 });
    await error(await write("/categories/196/restore", "POST", undefined, 4), 409, "ZONE_CATEGORY_NOT_DELETED");

    const concurrent = await Promise.all([
      write("/41", "PATCH", { zone_group: "กลุ่มหนึ่ง" }, 1),
      write("/41", "PATCH", { zone_group: "กลุ่มสอง" }, 1),
    ]);
    expect(concurrent.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = concurrent.find((response) => response.ok)!;
    expect(await read("/41", zoneResult)).toEqual(await winner.json());
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
