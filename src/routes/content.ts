import { Hono, type Context } from "hono";
import { parseJsonBody, parseParams, parseQuery, readExpectedVersion, setRecordHeaders } from "../lib/http";
import {
  contentCategoryId, contentCategoryInput, contentCategoryList, contentCategoryPatch, contentSlotId, contentSlotInput,
  contentSlotList, contentSlotPatch, contentSubcategoryId, contentSubcategoryInput, contentSubcategoryList,
  contentSubcategoryPatch, contentVisibility,
} from "../schemas/content.schema";
import {
  changeContentCategory, changeContentSubcategory, createContentCategory, createContentSlot, createContentSubcategory,
  deleteContentSlot, getContentCategory, getContentPlan, getContentSlot, getContentSubcategory, listContentCategories,
  listContentSchedule, listContentSubcategories, updateContentSlot,
} from "../services/content.service";
import type { AppContext } from "../types/env";

export const contentPath = "/v1/content";
export const contentRoutes = new Hono<AppContext>();
const categoryItem = "/categories/:content_id";
const subcategoryItem = "/subcategories/:content_id/:sub_category_id";
const slotItem = "/schedule/:day/:time";

function recordResponse<T extends { version: number }>(c: Context<AppContext>, data: T, location?: string) {
  setRecordHeaders(c, data.version);
  if (location) c.header("Location", `${contentPath}${location}`);
  return c.json({ data }, location ? 201 : 200);
}

contentRoutes.get("/", async (c) => c.json({ data: await getContentPlan(c.env.DB) }));
contentRoutes.get("/categories", async (c) => c.json(await listContentCategories(c.env.DB, parseQuery(c, contentCategoryList))));
contentRoutes.get("/subcategories", async (c) => c.json(await listContentSubcategories(c.env.DB, parseQuery(c, contentSubcategoryList))));
contentRoutes.get("/schedule", async (c) => c.json(await listContentSchedule(c.env.DB, parseQuery(c, contentSlotList))));

contentRoutes.get(categoryItem, async (c) => {
  const { include_deleted } = parseQuery(c, contentVisibility);
  return recordResponse(c, await getContentCategory(c.env.DB, parseParams(c, contentCategoryId), include_deleted));
});
contentRoutes.get(subcategoryItem, async (c) => {
  const { include_deleted } = parseQuery(c, contentVisibility);
  return recordResponse(c, await getContentSubcategory(c.env.DB, parseParams(c, contentSubcategoryId), include_deleted));
});
contentRoutes.get(slotItem, async (c) =>
  recordResponse(c, await getContentSlot(c.env.DB, parseParams(c, contentSlotId))));

contentRoutes.post("/categories", async (c) => {
  const input = await parseJsonBody(c, contentCategoryInput);
  return recordResponse(c, await createContentCategory(c.env.DB, input), `/categories/${input.content_id}`);
});
contentRoutes.post("/subcategories", async (c) => {
  const input = await parseJsonBody(c, contentSubcategoryInput);
  return recordResponse(c, await createContentSubcategory(c.env.DB, input),
    `/subcategories/${input.content_id}/${input.sub_category_id}`);
});
contentRoutes.post("/schedule", async (c) => {
  const input = await parseJsonBody(c, contentSlotInput);
  return recordResponse(c, await createContentSlot(c.env.DB, input), `/schedule/${input.day}/${input.time}`);
});

contentRoutes.patch(categoryItem, async (c) =>
  recordResponse(c, await changeContentCategory(c.env.DB, parseParams(c, contentCategoryId), readExpectedVersion(c), {
    operation: "update", patch: await parseJsonBody(c, contentCategoryPatch),
  })));
contentRoutes.patch(subcategoryItem, async (c) =>
  recordResponse(c, await changeContentSubcategory(c.env.DB, parseParams(c, contentSubcategoryId), readExpectedVersion(c), {
    operation: "update", patch: await parseJsonBody(c, contentSubcategoryPatch),
  })));
contentRoutes.patch(slotItem, async (c) =>
  recordResponse(c, await updateContentSlot(c.env.DB, parseParams(c, contentSlotId), readExpectedVersion(c),
    await parseJsonBody(c, contentSlotPatch))));

contentRoutes.delete(categoryItem, async (c) =>
  recordResponse(c, await changeContentCategory(c.env.DB, parseParams(c, contentCategoryId), readExpectedVersion(c), { operation: "delete" })));
contentRoutes.delete(subcategoryItem, async (c) =>
  recordResponse(c, await changeContentSubcategory(c.env.DB, parseParams(c, contentSubcategoryId), readExpectedVersion(c), { operation: "delete" })));
contentRoutes.delete(slotItem, async (c) =>
  recordResponse(c, await deleteContentSlot(c.env.DB, parseParams(c, contentSlotId), readExpectedVersion(c))));

contentRoutes.post(`${categoryItem}/restore`, async (c) =>
  recordResponse(c, await changeContentCategory(c.env.DB, parseParams(c, contentCategoryId), readExpectedVersion(c), { operation: "restore" })));
contentRoutes.post(`${subcategoryItem}/restore`, async (c) =>
  recordResponse(c, await changeContentSubcategory(c.env.DB, parseParams(c, contentSubcategoryId), readExpectedVersion(c), { operation: "restore" })));
