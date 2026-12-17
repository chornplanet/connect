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
const singleLine = String.raw`[^\s][^\r\n\u0085\u2028\u2029]*`;
const musicBlock = String.raw`🎬 ${singleLine}\n${singleLine}\n\n🎵 ${singleLine} — ${singleLine}`;
const musicTemplatePattern = new RegExp(`^${musicBlock}(?![\\s\\S])`, "u");
const embeddedMusicBlock = new RegExp(`(?:^|\\n)[ \\t]*${musicBlock}`, "u");
const title = prose(300).regex(/^[^\r\n\u0085\u2028\u2029#\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]+$/u,
  "Use a single title line without emoji or hashtags")
  .refine((text) => text === text.trim() && !/Chorn Planet Drama$/iu.test(text), "Omit surrounding whitespace and the brand suffix");
const musicTemplate = z.string().max(2000)
  .describe("Four LF-separated lines: 🎬 and the Thai title, the English title, a blank line, and 🎵 song name — artist. No final newline.")
  // Some MCP clients cannot evaluate the strict end-of-string lookahead in JSON Schema.
  .refine((text) => musicTemplatePattern.test(text), "Expected the Thai title, English title, blank line, and soundtrack credit")
  .refine((text) => text.split("\n").every((line) => line === line.trim()), "Omit surrounding whitespace on template lines")
  .refine((text) => {
    const [th, en] = text.split("\n");
    return title.safeParse(th.slice("🎬 ".length)).success && title.safeParse(en).success;
  }, "Use plain Thai and English titles in the template");

const fields = z.strictObject({
  title,
  quote: prose(2000),
  long_story: prose(50000),
  short_story: prose(20000),
  music_template: musicTemplate,
  pinned_comment: prose(2000),
  tags: hashtags.describe("Website hashtags in publication order, including the soundtrack artist hashtag when applicable."),
  tags_short: hashtags.describe("Short-video hashtags in publication order."),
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
const fiveShortTags = (content: Parameters<typeof publicationTags>[0]) => publicationTags(content).short_video.length === 5;
const fiveShortTagsError = {
  path: ["tags_short"], message: "tags_short and tags_mandatory must contain exactly five unique hashtags combined",
};
function checkComposition(content: DramaContent, ctx: z.RefinementCtx) {
  const [thaiTitle, englishTitle] = content.music_template.split("\n");
  if (content.title !== (content.language === "th" ? thaiTitle.slice("🎬 ".length) : englishTitle)) {
    ctx.addIssue({ code: "custom", path: ["title"], message: "Use the title from the matching language line in music_template" });
  }
  for (const field of ["long_story", "short_story"] as const) {
    const narrative = content[field].replace(/\r\n?/g, "\n");
    if (narrative.trimStart().startsWith(`${content.title}\n\n`) || /^\s*title:\n[^\n]+\n\s*story:/iu.test(narrative) ||
        narrative.includes(content.music_template) || embeddedMusicBlock.test(narrative) ||
        /(?:^|\n)[ \t]*🎵 [^\n]+ — [^\n]+\s*$/u.test(narrative) ||
        /(?:^|\n)[ \t]*(?:tags:[ \t]*\n[ \t]*)?#[^\s#]+(?:[ \t]+#[^\s#]+)*\s*$/iu.test(narrative)) {
      ctx.addIssue({ code: "custom", path: [field], message: "Use narrative only; keep publication headers, soundtrack blocks, and hashtags in their own fields" });
    }
  }
}
export const dramaContentInput = recordFields.refine(fiveShortTags, fiveShortTagsError).superRefine(checkComposition);
export const dramaContentDerived = z.strictObject({
  cast: z.string().min(1),
  soundtrack: z.string().min(1).nullable(),
  category: z.string().min(1),
  sub_category: z.string().min(1),
});
const storedFields = recordFields.extend({
  title: title.optional(), music_template: musicTemplate.optional(), ...dramaContentDerived.partial().shape,
});
export const dramaContentStored = storedFields.refine(fiveShortTags, fiveShortTagsError).superRefine((content, ctx) => {
  const { title, music_template } = content;
  if (title === undefined && music_template === undefined) return;
  if (title === undefined || music_template === undefined) {
    ctx.addIssue({ code: "custom", message: "Stored content must contain both title and music_template or neither" });
    return;
  }
  checkComposition({ ...content, title, music_template }, ctx);
});
export const dramaContentPatch = fields.partial()
  .refine((value) => Object.keys(value).length > 0, "At least one field is required")
  .describe("Supplied arrays replace stored arrays. Combined hashtag rules apply to the merged record.");

const count = z.number().int().nonnegative();
// Describe the string before making it nullable so Zod emits single-type anyOf branches for MCP clients.
const assetEtag = z.string().describe("R2 ETag for the asset, when available.").nullable();
export const dramaStoryTextResult = z.strictObject({
  status: z.enum(["generated", "not_modified", "pending", "failed", "migration_required"]),
  object_key: z.string().describe("R2 object key for story.txt, when available.").nullable(),
  missing: z.array(z.enum(["th", "trailer"])),
  error: z.strictObject({ code: z.literal("DRAMA_STORY_TEXT_SYNC_FAILED"), message: z.string() }).nullable(),
  etag: z.string().describe("R2 ETag for story.txt, when available.").nullable(),
  size_bytes: count.nullable(),
});
export type DramaStoryTextResult = z.infer<typeof dramaStoryTextResult>;

const assetWriteResult = z.strictObject({
  status: z.enum(["generated", "not_modified", "failed"]),
  object_key: z.string(),
  etag: assetEtag,
  size_bytes: count.nullable(),
  error: z.strictObject({ code: z.literal("DRAMA_MEDIA_SYNC_FAILED"), message: z.string() }).nullable(),
});
export type DramaAssetWriteResult = z.infer<typeof assetWriteResult>;
const assetAvailability = z.strictObject({
  object_key: z.string(), exists: z.boolean(), etag: assetEtag,
  size_bytes: count.nullable(), uploaded_at: z.iso.datetime().nullable(),
});

export const dramaContentRecord = z.strictObject({
  drama_content: dramaContentStored,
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
  data: dramaContentRecord.extend({
    story_text: dramaStoryTextResult.optional(),
    assets: z.strictObject({ image: assetWriteResult, video: assetWriteResult }).optional(),
    is_cdn_data: z.boolean().optional(),
  }),
});
export const dramaContentBilingualResult = z.strictObject({
  data: z.strictObject({
    drama_trailer_id: dramaContentTrailerId,
    complete: z.boolean(),
    is_cdn_data: z.boolean(),
    assets: z.strictObject({ image: assetAvailability, video: assetAvailability }),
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
export type StoredDramaContent = z.infer<typeof storedFields>;
export type DramaContentIdentity = z.infer<typeof dramaContentIdentity>;
export type DramaContentPatch = z.infer<typeof dramaContentPatch>;
export type DramaContentQuery = z.infer<typeof dramaContentList>;
