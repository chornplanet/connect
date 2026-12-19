import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  contentCategoryPage, contentCategoryResult, contentPlanResult, contentSlotPage,
  contentSlotResult, contentSubcategoryPage, contentSubcategoryResult,
} from "../src/schemas/content.schema";
import { api } from "./helpers";

const root = "/v1/content";
const category = {
  content_id: "community",
  short: "Community",
  en: { name: "Community", description: "Local communities and their stories." },
  th: { name: "ชุมชน", description: "เรื่องราวของชุมชน" },
  begin_per_week: 1,
  target_per_week: 2,
};
const subcategory = {
  content_id: category.content_id,
  sub_category_id: "neighborhoods",
  sub_category: "Neighborhoods",
  description_en: "Life in local neighborhoods.",
  description_th: "ชีวิตในละแวกบ้าน",
};

function write(path: string, method: string, body?: object, version?: number) {
  return api(`${root}${path}`, {
    method,
    ...(body && { body: JSON.stringify(body) }),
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

describe("Content REST", () => {
  it("reads the seeded plan and keeps schedule counts independent of target shares", async () => {
    expect((await api(root, {}, null)).status).toBe(401);
    const { data } = await read("", contentPlanResult);
    expect(data.timezone).toBe("Asia/Bangkok");
    expect(data.summary).toEqual({ begin_per_week: 14, target_per_week: 21, scheduled_per_week: 21 });
    expect(data.categories.map((row) =>
      [row.content_id, row.ratio, row.scheduled_per_week])).toEqual([
      ["life", 33.3, 7], ["love", 19, 4], ["entertainment", 14.3, 3], ["tech", 9.5, 2],
      ["wellness", 9.5, 2], ["sports", 4.8, 1], ["culture", 4.8, 1], ["happiness", 4.8, 1],
    ]);
    expect(data.categories[0]).toMatchObject({ en: { name: "Life & Society" }, th: { name: "ชีวิตและสังคม" } });
    expect(data.subcategories).toHaveLength(20);
    expect(data.subcategories.filter((row) => row.content_id === "entertainment").map((row) => row.sub_category_id)).toEqual([
      "actress-actor", "music-idol", "influencer-net-idol", "cheerleader-dancer", "fashion-model", "male-idol",
    ]);
    expect(data.subcategories.find((row) => row.content_id === "love"))
      .toMatchObject({ id: 20, sub_category_id: "first-love", sub_category: "First Love", version: 1 });
    expect(data.schedule.map((row) => row.content_id)).toEqual([
      "tech", "life", "entertainment", "wellness", "love", "life", "life", "entertainment", "love",
      "tech", "love", "life", "wellness", "life", "entertainment", "culture", "happiness", "life",
      "sports", "life", "love",
    ]);
    const schedule = await read("/schedule", contentSlotPage);
    expect(schedule.data).toEqual(data.schedule);
    expect(schedule.pagination).toEqual({ page: 1, limit: 25, total: 21, total_pages: 1 });
    const monday = await read("/schedule?day=mon&limit=2&page=2", contentSlotPage);
    expect(monday.pagination.total).toBe(3);
    expect(monday.data).toEqual([expect.objectContaining({ day: "mon", day_en: "Monday", day_th: "จันทร์", time: "19:00" })]);
    const life = (await read("/subcategories?content_id=life", contentSubcategoryPage)).data;
    expect(life).toHaveLength(13);
    expect(life[0]).toMatchObject({ id: 7, sub_category_id: "disaster-and-recovery", sub_category: "Disaster & Recovery", version: 1 });
    await error(await api(`${root}/schedule?day=Monday`), 400, "VALIDATION_ERROR");
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });

  it("guards versions, category dependencies, duplicates, and restoration", async () => {
    const categoryPath = "/categories/community";
    const subcategoryPath = "/subcategories/community/neighborhoods";
    const slotPath = "/schedule/mon/08:30";
    const slot = { content_id: "community", day: "mon", time: "08:30" };
    await error(await write("/subcategories", "POST", subcategory), 400, "INVALID_CONTENT_CATEGORY");
    await error(await write("/schedule", "POST", slot), 400, "INVALID_CONTENT_CATEGORY");
    const created = await write("/categories", "POST", category);
    expect(created.status).toBe(201);
    expect(created.headers.get("Location")).toBe(root + categoryPath);
    expect(created.headers.get("ETag")).toBe('"1"');
    expect(await created.json()).toMatchObject({ data: { ...category, ratio: 8.7, scheduled_per_week: 0, version: 1 } });
    await error(await write("/categories", "POST", category), 409, "DUPLICATE_CONTENT_CATEGORY_ID");
    expect((await read("/categories?limit=1", contentCategoryPage)).data[0].ratio).toBe(8.7);
    await error(await write(categoryPath, "PATCH", { target_per_week: 3 }), 428, "PRECONDITION_REQUIRED");
    expect((await write(`${categoryPath}?version=1`, "PATCH", { target_per_week: 3 })).status).toBe(200);
    expect((await read(categoryPath, contentCategoryResult)).data).toMatchObject({ ratio: 12.5, version: 2 });
    await error(await write(categoryPath, "PATCH", { target_per_week: 0 }, 1), 409, "VERSION_CONFLICT");
    await error(await write(categoryPath, "PATCH", { content_id: "renamed" }, 2), 400, "VALIDATION_ERROR");

    expect((await write("/subcategories", "POST", subcategory)).status).toBe(201);
    await error(await write("/subcategories", "POST", { ...subcategory, sub_category: "Other" }), 409, "DUPLICATE_CONTENT_SUBCATEGORY_ID");
    await error(await write("/subcategories", "POST", {
      ...subcategory, sub_category_id: "other", sub_category: "neighborhoods",
    }), 409, "DUPLICATE_CONTENT_SUBCATEGORY_LABEL");
    expect((await write(subcategoryPath, "PATCH", { description_en: "Neighborhood stories." }, 1)).status).toBe(200);
    await error(await write(categoryPath, "DELETE", undefined, 2), 409, "CONTENT_CATEGORY_IN_USE");
    expect((await write(subcategoryPath, "DELETE", undefined, 2)).status).toBe(200);
    await error(await api(root + subcategoryPath), 404, "NOT_FOUND");
    expect((await read(`${subcategoryPath}?include_deleted=true`, contentSubcategoryResult)).data.version).toBe(3);

    const scheduled = await write("/schedule", "POST", slot);
    expect(scheduled.status).toBe(201);
    expect(scheduled.headers.get("Location")).toBe(root + slotPath);
    const { data: first } = contentSlotResult.parse(await scheduled.json());
    await error(await write("/schedule", "POST", slot), 409, "DUPLICATE_CONTENT_SLOT");
    await error(await write("/schedule", "POST", { ...slot, time: "24:00" }), 400, "VALIDATION_ERROR");
    expect((await read(slotPath.replace(":", "%3A"), contentSlotResult)).data).toMatchObject(slot);
    expect((await read(categoryPath, contentCategoryResult)).data).toMatchObject({ ratio: 12.5, scheduled_per_week: 1 });
    await error(await write(categoryPath, "DELETE", undefined, 2), 409, "CONTENT_CATEGORY_IN_USE");
    await error(await write(slotPath, "PATCH", { content_id: "missing" }, first.version), 400, "INVALID_CONTENT_CATEGORY");
    const updated = await write(slotPath, "PATCH", { content_id: "life" }, first.version);
    expect(updated.status).toBe(200);
    const { data: second } = contentSlotResult.parse(await updated.json());
    expect(second.version).toBeGreaterThan(first.version);
    expect((await read(categoryPath, contentCategoryResult)).data.scheduled_per_week).toBe(0);

    expect((await write(categoryPath, "DELETE", undefined, 2)).status).toBe(200);
    await error(await api(root + categoryPath), 404, "NOT_FOUND");
    expect((await read(`${categoryPath}?include_deleted=true`, contentCategoryResult)).data).toMatchObject({ ratio: 0, version: 3 });
    await error(await write(`${subcategoryPath}/restore`, "POST", undefined, 3), 400, "INVALID_CONTENT_CATEGORY");
    expect((await write(`${categoryPath}/restore`, "POST", undefined, 3)).status).toBe(200);
    await error(await write(`${categoryPath}/restore`, "POST", undefined, 4), 409, "CONTENT_NOT_DELETED");
    expect((await write(`${subcategoryPath}/restore`, "POST", undefined, 3)).status).toBe(200);

    expect((await write(slotPath, "DELETE", undefined, second.version)).status).toBe(200);
    await error(await api(root + slotPath), 404, "NOT_FOUND");
    const recreated = await write("/schedule", "POST", slot);
    expect(recreated.status).toBe(201);
    await error(await write(slotPath, "DELETE", undefined, second.version), 409, "VERSION_CONFLICT");
    expect((await read(slotPath, contentSlotResult)).data.content_id).toBe("community");

    const concurrent = await Promise.all([
      write(categoryPath, "PATCH", { short: "Local" }, 4),
      write(categoryPath, "PATCH", { short: "Neighborhood" }, 4),
    ]);
    expect(concurrent.map(({ status }) => status).sort()).toEqual([200, 409]);
    const winner = concurrent.find((response) => response.ok)!;
    expect(await read(categoryPath, contentCategoryResult)).toEqual(await winner.json());
  });
});
