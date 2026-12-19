import { z } from "zod";
import { booleanQuerySchema, pageSchema } from "./query.schema";

const slug = z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Expected a lowercase kebab-case ID");
const label = z.string().trim().min(1).max(100);
const description = z.string().trim().min(1).max(1000);
const count = z.number().int().nonnegative();
const setting = count.max(2147483647);
const localizedText = z.strictObject({ name: label, description });
const day = z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const time = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/, "Expected HH:MM in 24-hour time");
const version = z.number().int().positive();

export const contentCategoryId = z.strictObject({ content_id: slug });
export const contentSubcategoryId = contentCategoryId.extend({ sub_category_id: slug });
export const contentSlotId = z.strictObject({ day, time });
export const contentVersion = { version };
export const contentVisibility = z.strictObject({ include_deleted: booleanQuerySchema });
export const contentMcpVisibility = { include_deleted: z.boolean().optional() };

const categoryFields = z.strictObject({
  short: label,
  en: localizedText,
  th: localizedText,
  begin_per_week: setting,
  target_per_week: setting,
  sort_order: setting,
});
const subcategoryFields = z.strictObject({
  sub_category: label,
  description_en: description,
  description_th: description,
  sort_order: setting,
});

export const contentCategoryInput = contentCategoryId.extend(categoryFields.extend({
  sort_order: setting.default(0),
}).shape);
export const contentSubcategoryInput = contentSubcategoryId.extend(subcategoryFields.extend({
  sort_order: setting.default(0),
}).shape);
export const contentSlotInput = contentSlotId.extend(contentCategoryId.shape);
export const contentCategoryPatch = categoryFields.partial()
  .refine((patch) => Object.keys(patch).length > 0, "At least one field is required");
export const contentSubcategoryPatch = subcategoryFields.partial()
  .refine((patch) => Object.keys(patch).length > 0, "At least one field is required");
export const contentSlotPatch = contentCategoryId;

const paginationInput = z.strictObject({
  page: pageSchema,
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export const contentMcpPagination = {
  page: z.number().int().positive().default(1),
  limit: z.number().int().min(1).max(100).default(25),
};
export const contentCategoryList = paginationInput.extend(contentVisibility.shape);
export const contentSubcategoryList = contentCategoryList.extend({ content_id: slug.optional() });
export const contentSlotList = paginationInput.extend({ day: day.optional(), content_id: slug.optional() });

const metadata = {
  id: z.number().int().positive(),
  version,
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
};
const deleted = { deleted_at: z.iso.datetime().nullable() };
export const contentCategory = contentCategoryId.extend({
  ...categoryFields.shape,
  ...metadata,
  ...deleted,
  ratio: z.number().min(0).max(100),
  scheduled_per_week: count,
});
export const contentSubcategory = contentSubcategoryId.extend({ ...subcategoryFields.shape, ...metadata, ...deleted });
export const contentSlot = contentSlotInput.extend({
  ...metadata,
  day_en: z.string(),
  day_th: z.string(),
  timezone: z.literal("Asia/Bangkok"),
});
const paginationResult = z.strictObject({ page: version, limit: version, total: count, total_pages: count });
export const contentCategoryResult = z.strictObject({ data: contentCategory });
export const contentSubcategoryResult = z.strictObject({ data: contentSubcategory });
export const contentSlotResult = z.strictObject({ data: contentSlot });
export const contentCategoryPage = z.strictObject({ data: z.array(contentCategory), pagination: paginationResult });
export const contentSubcategoryPage = z.strictObject({ data: z.array(contentSubcategory), pagination: paginationResult });
export const contentSlotPage = z.strictObject({ data: z.array(contentSlot), pagination: paginationResult });
export const contentPlanResult = z.strictObject({
  data: z.strictObject({
    timezone: contentSlot.shape.timezone,
    categories: z.array(contentCategory),
    subcategories: z.array(contentSubcategory),
    schedule: z.array(contentSlot),
    summary: z.strictObject({
      begin_per_week: count,
      target_per_week: count,
      scheduled_per_week: count,
    }),
  }),
});

export type ContentCategory = z.infer<typeof contentCategory>;
export type ContentSubcategory = z.infer<typeof contentSubcategory>;
export type ContentSlot = z.infer<typeof contentSlot>;
export type ContentCategoryInput = z.infer<typeof contentCategoryInput>;
export type ContentSubcategoryInput = z.infer<typeof contentSubcategoryInput>;
export type ContentSlotInput = z.infer<typeof contentSlotInput>;
export type ContentCategoryId = z.infer<typeof contentCategoryId>;
export type ContentSubcategoryId = z.infer<typeof contentSubcategoryId>;
export type ContentSlotId = z.infer<typeof contentSlotId>;
export type ContentCategoryPatch = z.infer<typeof contentCategoryPatch>;
export type ContentSubcategoryPatch = z.infer<typeof contentSubcategoryPatch>;
export type ContentCategoryList = z.infer<typeof contentCategoryList>;
export type ContentSubcategoryList = z.infer<typeof contentSubcategoryList>;
export type ContentSlotList = z.infer<typeof contentSlotList>;
