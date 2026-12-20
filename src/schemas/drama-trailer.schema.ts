import { z } from "zod";
import { contentSubcategoryId } from "./content.schema";
import { peopleIdSchema } from "./people.schema";
import { booleanQuerySchema, limitSchema, pageSchema } from "./query.schema";
import { songIdSchema } from "./song.schema";

export const dramaTrailerIdSchema = z.string().trim().min(3).max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Expected a lowercase kebab-case ID")
  .refine((id) => !["search", "statistics", "check-duplicate"].includes(id), "ID is reserved")
  .describe("Immutable; search, statistics, and check-duplicate are reserved.");

const status = z.enum(["draft", "planned", "in-production", "produced", "published", "archived"]);
const year = z.number().int().min(1).max(9999);
const month = z.number().int().min(1).max(12);
const label = z.string().trim().min(1).max(200);
const roleLabel = label.regex(/\S/, "Role must not be blank");
const title = z.string().trim().min(1).max(300);
const prose = z.string().max(20000).refine((text) => text.trim().length > 0, "Text must not be blank");
const imageNumber = z.number().int().positive();
const news = z.strictObject({
  publisher: label,
  news_summary: prose,
  link: z.url({ protocol: /^https?$/ }).describe("An HTTP or HTTPS source URL."),
  published_date: z.iso.date(),
  event_date: z.iso.date().nullable(),
  country_code: z.string().regex(/^[A-Z]{2}$/),
}).describe("Publication and event dates are separate calendar dates; use null for an unknown event date.");
const scene = z.strictObject({
  image_number: imageNumber,
  scenes_events: prose,
  mood: label,
});
const soundtrack = z.strictObject({
  song_id: songIdSchema.nullable(),
  music_version: label.nullable(),
  selection_reason: prose.nullable(),
  matching_lyrics: z.array(z.strictObject({
    section: label,
    image_numbers: z.array(imageNumber).min(1),
    lyrics: prose,
  })),
}).refine(({ song_id, matching_lyrics }) => song_id !== null || matching_lyrics.length === 0, {
  path: ["matching_lyrics"], message: "Select a song before adding matching lyrics",
}).describe("Use an active catalog song_id when set. With no song, matching_lyrics must be empty. Each image number must reference an existing storyboard scene.");

const taxonomy = {
  content_id: contentSubcategoryId.shape.content_id.describe("ID of an active Content Plan category."),
  sub_category_id: contentSubcategoryId.shape.sub_category_id.describe("ID of an active subcategory under content_id."),
};
const publishDate = z.iso.date().nullable().describe("Trailer publication date (YYYY-MM-DD), separate from the source news date.");
const publishPlanDate = z.iso.date().nullable().describe("Planned publication date (YYYY-MM-DD), independent of publish_date. Multiple trailers may share a date.");

const fields = z.strictObject({
  title_th: title,
  title_en: title,
  year,
  month,
  original_news_source: news,
  people_id: z.array(peopleIdSchema).min(1)
    .refine((ids) => new Set(ids).size === ids.length, "Cast entries must be unique")
    .describe("Ordered, unique People IDs. Each person must be active and have is_drama=true. The first is the lead."),
  lead_character_role: z.strictObject({ th: roleLabel, en: roleLabel })
    .describe("Thai and English role or occupation of people_id[0] in this story, independent of the Population role."),
  ...taxonomy,
  publish_date: publishDate,
  publish_plan_date: publishPlanDate,
  genre: z.array(label),
  inspiration: prose,
  plot: prose,
  storyboard: z.array(scene).min(1)
    .refine((scenes) => scenes.every((item, index) => item.image_number === index + 1),
      "Scene image numbers must be sequential from 1 in storyboard order")
    .describe("Number scenes sequentially from 1 in array order. Eight to ten scenes are recommended."),
  concluding_remarks: prose,
  soundtrack,
  status: status.describe("Production status; changing it does not publish the trailer."),
});
const parentId = dramaTrailerIdSchema.nullable().describe(
  "Optional immutable parent Drama Trailer ID. Must reference an existing, non-deleted trailer; omit, send null, or send this trailer's own ID for a root trailer.",
);
const episode = z.number().int().positive().describe(
  "Read-only episode assigned by Connect: 1 for root trailers (including self-parented trailers), otherwise the highest episode among the parent trailer and all trailers sharing parent_id (including soft-deleted trailers) plus 1.",
);
export const dramaTrailerIdInput = z.strictObject({ drama_trailer_id: dramaTrailerIdSchema });
export const dramaTrailerInput = fields.extend({
  ...dramaTrailerIdInput.shape,
  parent_id: parentId.default(null),
  publish_date: publishDate.default(null),
  publish_plan_date: publishPlanDate.default(null),
}).refine(({ storyboard, soundtrack }) => soundtrack.matching_lyrics.every(({ image_numbers }) =>
  image_numbers.every((number) => number <= storyboard.length)), {
  path: ["soundtrack", "matching_lyrics"], message: "Every lyric image number must refer to a storyboard scene",
});
export const dramaTrailerPatch = fields.partial().extend({
  publish_date: publishDate.optional().describe("Set a trailer publication date (YYYY-MM-DD), send null to clear, or omit to preserve it."),
  publish_plan_date: publishPlanDate.optional().describe("Set a planned publication date (YYYY-MM-DD), send null to clear, or omit to preserve it."),
}).refine((value) => Object.keys(value).length > 0, "At least one field is required")
  .describe("Supply at least one field. Supplied nested objects and arrays replace their stored values. parent_id and ep are immutable.");

export const dramaTrailerRecord = z.strictObject({
  drama_trailer: fields.extend({
    ...dramaTrailerIdInput.shape,
    category: z.string().describe("Read-only; the short label of the Content Plan category."),
    sub_category: z.string().describe("Read-only; the label of the Content Plan subcategory."),
    parent_id: dramaTrailerIdSchema.describe(
      "Immutable parent Drama Trailer ID. Root trailers use their own drama_trailer_id.",
    ),
    ep: episode,
    id: z.number().int().positive().describe("Numeric ID assigned by D1."),
    data_path: z.strictObject({ th: z.string(), en: z.string(), story: z.string(), image: z.string(), video: z.string() })
      .describe("Read-only R2 destinations based on the trailer year plus 543."),
    is_cdn_data: z.boolean().describe("Read-only readiness for both language documents and all three derived objects."),
    is_asset_image: z.boolean().describe("Read-only readiness for all manifest image sources."),
    is_asset_video: z.boolean().describe("Read-only readiness for all manifest video sources."),
    is_base_png: z.boolean().describe("Read-only indication that the base PNGs are ready for image generation."),
    is_created_webp_open_graph: z.boolean().describe("Read-only indication that all WebP and Open Graph variants were verified."),
  }),
  meta: z.strictObject({
    version: z.number().int().positive(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    deleted_at: z.iso.datetime().nullable(),
  }),
});

const filters = {
  page: pageSchema,
  limit: limitSchema,
  year: z.coerce.number().pipe(year).optional(),
  month: z.coerce.number().pipe(month).optional(),
  content_id: taxonomy.content_id.optional(),
  sub_category_id: taxonomy.sub_category_id.optional(),
  genre: label.optional(),
  people_id: peopleIdSchema.optional(),
  status: status.optional(),
  publish_plan_date: z.iso.date().optional().describe("Match this exact planned publication date."),
  publish_plan_date_from: z.iso.date().optional().describe("Earliest planned publication date, inclusive."),
  publish_plan_date_to: z.iso.date().optional().describe("Latest planned publication date, inclusive."),
  include_deleted: booleanQuerySchema,
  sort: z.enum(["id", "drama_trailer_id", "title_th", "title_en", "year", "month", "created_at", "updated_at", "publish_plan_date"])
    .default("id").describe("Sorting by publish_plan_date places unplanned trailers last in either direction."),
  order: z.enum(["asc", "desc"]).default("asc"),
};
function validPlanRange({ publish_plan_date_from, publish_plan_date_to }: {
  publish_plan_date_from?: string;
  publish_plan_date_to?: string;
}) {
  return publish_plan_date_from === undefined || publish_plan_date_to === undefined || publish_plan_date_from <= publish_plan_date_to;
}

const planRangeError = { path: ["publish_plan_date_to"], message: "publish_plan_date_to must be on or after publish_plan_date_from" };
const searchTerm = { q: z.string().trim().min(1).max(100) };
export const dramaTrailerList = z.strictObject(filters).refine(validPlanRange, planRangeError);
export const dramaTrailerSearch = dramaTrailerList.safeExtend(searchTerm);

const mcpFilters = {
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(10).default(5),
  year: year.optional(),
  month: month.optional(),
  include_deleted: z.boolean().optional(),
};
export const dramaTrailerMcpList = z.strictObject({ ...filters, ...mcpFilters }).refine(validPlanRange, planRangeError);
export const dramaTrailerMcpSearch = dramaTrailerMcpList.safeExtend(searchTerm);

export type DramaTrailerInput = z.infer<typeof dramaTrailerInput>;
export type DramaTrailer = Omit<DramaTrailerInput, "parent_id"> & { parent_id: string; ep: number };
export type DramaTrailerPatch = z.infer<typeof dramaTrailerPatch>;
export type DramaTrailerList = z.infer<typeof dramaTrailerList>;
export type DramaTrailerSearch = z.infer<typeof dramaTrailerSearch>;
