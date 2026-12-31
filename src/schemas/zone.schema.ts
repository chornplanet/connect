import { z } from "zod";
import { booleanQuerySchema, pageSchema } from "./query.schema";

const label = z.string().trim().min(1).max(200);
const outfitList = z.string().trim().min(1).max(1000);
const shortText = z.string().trim().min(1).max(500);
const scene = z.string().trim().min(1).max(1000);
const count = z.number().int().nonnegative();
const version = z.number().int().positive();

export const defaultZoneLanguage = "th";
export const zoneLanguage = z.enum(["th", "en"]);
export type ZoneLanguage = z.infer<typeof zoneLanguage>;

export const zoneCritical = z.strictObject({
  tiktok_shorts: shortText,
});

const zoneFields = {
  zone_name: label,
  zone_group: label,
  recommended_outfits: outfitList,
};
const categoryFields = {
  name: label,
  recommended_outfits: outfitList,
  critical: zoneCritical,
  scenes: z.array(scene).min(1).max(50),
  mood: shortText,
  reference: shortText,
};

export const zoneId = z.coerce.number().int().positive();
export const zoneIdParams = z.strictObject({ zone_id: zoneId });
export const zoneCategoryId = z.coerce.number().int().positive();
export const zoneCategoryIdParams = z.strictObject({ zone_category_id: zoneCategoryId });

export const zoneInput = z.strictObject(zoneFields);
export const zonePatch = z.strictObject(zoneFields).partial()
  .refine((patch) => Object.keys(patch).length > 0, "At least one field is required");

export const zoneCategoryInput = z.strictObject({
  zone_id: zoneId,
  ...categoryFields,
});
export const zoneCategoryPatch = z.strictObject(categoryFields).partial()
  .refine((patch) => Object.keys(patch).length > 0, "At least one field is required");

export const zoneVisibility = z.strictObject({ include_deleted: booleanQuerySchema });

const limit = z.coerce.number().int().min(1).max(100).default(25);
export const zoneList = z.strictObject({
  page: pageSchema,
  limit,
  zone_group: label.optional(),
  include_deleted: booleanQuerySchema,
});
export const zoneCategoryList = z.strictObject({
  page: pageSchema,
  limit,
  zone_id: z.coerce.number().int().positive().optional(),
  include_deleted: booleanQuerySchema,
});

export const zoneMcpList = z.strictObject({
  page: z.number().int().positive().default(1),
  limit: z.number().int().min(1).max(100).default(25),
  zone_group: label.optional(),
  include_deleted: z.boolean().optional(),
});
export const zoneCategoryMcpList = z.strictObject({
  page: z.number().int().positive().default(1),
  limit: z.number().int().min(1).max(100).default(25),
  zone_id: z.number().int().positive().optional(),
  include_deleted: z.boolean().optional(),
});

const metadata = {
  id: z.number().int().positive(),
  version,
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  deleted_at: z.iso.datetime().nullable(),
};
export const zoneCategory = z.strictObject({
  ...metadata,
  zone_id: z.number().int().positive(),
  ...categoryFields,
});
export const zone = z.strictObject({
  ...metadata,
  ...zoneFields,
  items: z.array(zoneCategory),
});

const paginationResult = z.strictObject({ page: version, limit: version, total: count, total_pages: count });
export const zoneResult = z.strictObject({ data: zone });
export const zoneCategoryResult = z.strictObject({ data: zoneCategory });
export const zonePage = z.strictObject({ data: z.array(zone), pagination: paginationResult });
export const zoneCategoryPage = z.strictObject({ data: z.array(zoneCategory), pagination: paginationResult });

export type Zone = z.infer<typeof zone>;
export type ZoneCategory = z.infer<typeof zoneCategory>;
export type ZoneInput = z.infer<typeof zoneInput>;
export type ZonePatch = z.infer<typeof zonePatch>;
export type ZoneCategoryInput = z.infer<typeof zoneCategoryInput>;
export type ZoneCategoryPatch = z.infer<typeof zoneCategoryPatch>;
export type ZoneId = z.infer<typeof zoneIdParams>;
export type ZoneCategoryId = z.infer<typeof zoneCategoryIdParams>;
export type ZoneList = z.infer<typeof zoneList>;
export type ZoneCategoryList = z.infer<typeof zoneCategoryList>;
export type ZoneMcpList = z.infer<typeof zoneMcpList>;
export type ZoneCategoryMcpList = z.infer<typeof zoneCategoryMcpList>;
