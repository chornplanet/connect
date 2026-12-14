import { z } from "zod";
import { peopleIdSchema } from "./people.schema";
import { booleanQuerySchema, limitSchema, pageSchema } from "./query.schema";
import { songIdSchema } from "./song.schema";

export const dramaTrailerIdSchema = z.string().trim().min(3).max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Expected a lowercase kebab-case ID")
  .refine((id) => !["search", "statistics", "check-duplicate"].includes(id), "ID is reserved");

const status = z.enum(["draft", "planned", "in-production", "produced", "published", "archived"]);
const year = z.number().int().min(1).max(9999);
const month = z.number().int().min(1).max(12);
const label = z.string().trim().min(1).max(200);
const title = z.string().trim().min(1).max(300);
const prose = z.string().max(20000).refine((text) => text.trim().length > 0, "Text must not be blank");
const imageNumber = z.number().int().positive();
const news = z.strictObject({
  publisher: label,
  news_summary: prose,
  link: z.url({ protocol: /^https?$/ }),
  published_date: z.iso.date(),
  event_date: z.iso.date().nullable(),
  country_code: z.string().regex(/^[A-Z]{2}$/),
});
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
});

const fields = z.strictObject({
  title_th: title,
  title_en: title,
  year,
  month,
  original_news_source: news,
  people_id: z.array(peopleIdSchema).min(1)
    .refine((ids) => new Set(ids).size === ids.length, "Cast entries must be unique"),
  category: label,
  sub_category: label,
  genre: z.array(label),
  inspiration: prose,
  plot: prose,
  storyboard: z.array(scene).min(1)
    .refine((scenes) => scenes.every((item, index) => item.image_number === index + 1),
      "Scene image numbers must be sequential from 1 in storyboard order"),
  concluding_remarks: prose,
  soundtrack,
  status,
});
const flags = {
  is_youtube: z.boolean().default(false),
  is_tiktok: z.boolean().default(false),
  is_web: z.boolean().default(false),
};
export const dramaTrailerIdInput = z.strictObject({ drama_trailer_id: dramaTrailerIdSchema });
export const dramaTrailerInput = fields.extend({ ...dramaTrailerIdInput.shape, ...flags })
  .refine(({ storyboard, soundtrack }) => soundtrack.matching_lyrics.every(({ image_numbers }) =>
    image_numbers.every((number) => number <= storyboard.length)), {
    path: ["soundtrack", "matching_lyrics"], message: "Every lyric image number must refer to a storyboard scene",
  });
export const dramaTrailerPatch = fields.partial().extend({
  is_youtube: z.boolean().optional(),
  is_tiktok: z.boolean().optional(),
  is_web: z.boolean().optional(),
}).refine((value) => Object.keys(value).length > 0, "At least one field is required");

const filters = {
  page: pageSchema,
  limit: limitSchema,
  year: z.coerce.number().pipe(year).optional(),
  month: z.coerce.number().pipe(month).optional(),
  category: label.optional(),
  sub_category: label.optional(),
  genre: label.optional(),
  people_id: peopleIdSchema.optional(),
  status: status.optional(),
  include_deleted: booleanQuerySchema,
  is_youtube: booleanQuerySchema,
  is_tiktok: booleanQuerySchema,
  is_web: booleanQuerySchema,
  sort: z.enum(["id", "drama_trailer_id", "title_th", "title_en", "year", "month", "created_at", "updated_at"]).default("id"),
  order: z.enum(["asc", "desc"]).default("asc"),
};
export const dramaTrailerList = z.strictObject(filters);
export const dramaTrailerSearch = dramaTrailerList.extend({ q: z.string().trim().min(1).max(100) });

export const dramaTrailerMcpFilters = {
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(10).default(5),
  year: year.optional(),
  month: month.optional(),
  include_deleted: z.boolean().optional(),
  is_youtube: z.boolean().optional(),
  is_tiktok: z.boolean().optional(),
  is_web: z.boolean().optional(),
};

export type DramaTrailer = z.infer<typeof dramaTrailerInput>;
export type DramaTrailerPatch = z.infer<typeof dramaTrailerPatch>;
export type DramaTrailerList = z.infer<typeof dramaTrailerList>;
export type DramaTrailerSearch = z.infer<typeof dramaTrailerSearch>;
