import { z } from "zod";
import { dramaTrailerIdSchema } from "./drama-trailer.schema";
import { booleanQuerySchema, limitSchema, pageSchema } from "./query.schema";

export const dramaContentLanguage = z.enum(["th", "en"]).describe("Exact lowercase language; no fallback.");
export const dramaContentTrailerId = z.string()
  .refine((id) => id === id.trim(), "The identifier must not have leading or trailing whitespace")
  .pipe(dramaTrailerIdSchema);
export const dramaContentIdentity = z.strictObject({
  drama_trailer_id: dramaContentTrailerId,
  language: dramaContentLanguage,
});

const prose = (max: number) => z.string().min(1).max(max).regex(/[^\s\p{White_Space}]/u, "Text must not be blank")
  .describe("Plain text; whitespace, punctuation, and Unicode are preserved.");
const hashtag = z.string().max(100)
  .regex(/^#[^\s\p{White_Space}#]+$/u, "Expected a nonempty hashtag without whitespace")
  .regex(/[\p{L}\p{N}]/u, "Expected a letter or number");
const hashtags = z.array(hashtag).max(50);
const fields = z.strictObject({
  quote: prose(2000),
  long_story: prose(50000),
  short_story: prose(20000),
  pinned_comment: prose(2000),
  tags: hashtags.describe("Website hashtags in publication order, including the soundtrack artist hashtag when applicable."),
  tags_short: hashtags.describe("Short-video hashtags in publication order, including the soundtrack artist hashtag when applicable."),
  tags_mandatory: hashtags.refine((tags) => tags.includes("#ChornPlanetDrama"), "Must include #ChornPlanetDrama")
    .describe("Shared hashtags; must include #ChornPlanetDrama."),
});

export function publicationTags(content: Pick<DramaContent, "tags" | "tags_short" | "tags_mandatory">) {
  return {
    website: [...new Set([...content.tags, ...content.tags_mandatory])],
    short_video: [...new Set([...content.tags_short, ...content.tags_mandatory])],
  };
}

const recordFields = dramaContentIdentity.extend(fields.shape);
export const dramaContentInput = recordFields.refine((content) => publicationTags(content).short_video.length === 5, {
  path: ["tags_short"], message: "tags_short and tags_mandatory must contain exactly five unique hashtags combined",
});
export const dramaContentPatch = fields.partial()
  .refine((value) => Object.keys(value).length > 0, "At least one field is required")
  .describe("Supplied arrays replace stored arrays. Combined hashtag rules apply to the merged record.");

const count = z.number().int().nonnegative();
export const dramaStoryTextResult = z.strictObject({
  status: z.enum(["generated", "pending", "failed"]),
  object_key: z.string().nullable(),
  missing: z.array(z.enum(["th", "en", "soundtrack", "trailer"])),
  error: z.strictObject({ code: z.literal("DRAMA_STORY_TEXT_SYNC_FAILED"), message: z.string() }).nullable(),
  etag: z.string().nullable(),
  size_bytes: count.nullable(),
});
export type DramaStoryTextResult = z.infer<typeof dramaStoryTextResult>;

export const dramaContentRecord = z.strictObject({
  drama_content: recordFields,
  meta: z.strictObject({
    object_key: z.string(),
    etag: z.string(),
    write_etag: z.string().describe("Send this strong validator as If-Match for writes."),
    size_bytes: count,
    uploaded_at: z.iso.datetime(),
    deleted_at: z.iso.datetime().nullable(),
    parent_deleted_at: z.iso.datetime().nullable().describe("When set, the record is hidden from active publication reads."),
  }),
  publication_tags: z.strictObject({ website: z.array(hashtag), short_video: z.array(hashtag).length(5) }),
});
export const dramaContentResult = z.strictObject({
  data: dramaContentRecord.extend({ story_text: dramaStoryTextResult.optional() }),
});
export const dramaContentBilingualResult = z.strictObject({
  data: z.strictObject({
    drama_trailer_id: dramaContentTrailerId,
    complete: z.boolean(),
    availability: z.strictObject({ th: z.boolean(), en: z.boolean() }),
    documents: z.strictObject({ th: dramaContentRecord.nullable(), en: dramaContentRecord.nullable() }),
  }),
});
export const dramaContentPage = z.strictObject({
  data: z.array(dramaContentRecord),
  pagination: z.strictObject({ page: count.min(1), limit: count.min(1), total: count, total_pages: count }),
});
export const dramaContentWriteTag = z.string().regex(/^"[\x21\x23-\x2B\x2D-\x7E]{1,255}"$/);
export const duplicateDramaContentResult = z.strictObject({
  data: dramaContentIdentity.extend({
    duplicate: z.boolean(),
    conflict: z.strictObject({ code: z.literal("DUPLICATE_DRAMA_CONTENT"), message: z.string() }).optional(),
  }),
});
export const dramaContentStatisticsResult = z.strictObject({
  data: z.strictObject({
    total: count,
    active: count,
    deleted: count,
    hidden_by_deleted_parent: count,
    by_language: z.array(z.strictObject({ language: dramaContentLanguage, count })),
    coverage: z.strictObject({
      trailers_with_content: count,
      trailers_with_thai_content: count,
      trailers_with_english_content: count,
      trailers_with_both_languages: count,
      active_trailers_without_content: count,
    }),
  }),
});

export const dramaContentList = z.strictObject({
  ...dramaContentIdentity.partial().shape,
  include_deleted: booleanQuerySchema,
  page: pageSchema,
  limit: limitSchema,
  sort: z.enum(["drama_trailer_id", "language", "uploaded_at"]).default("drama_trailer_id"),
  order: z.enum(["asc", "desc"]).default("asc"),
});
export type DramaContent = z.infer<typeof recordFields>;
export type DramaContentIdentity = z.infer<typeof dramaContentIdentity>;
export type DramaContentPatch = z.infer<typeof dramaContentPatch>;
export type DramaContentQuery = z.infer<typeof dramaContentList>;
