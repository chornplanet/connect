import { z } from "zod";
import { dramaContentLanguage } from "./drama-content.schema";
import { booleanQuerySchema, limitSchema, pageSchema } from "./query.schema";

const reserved = new Set(["contents", "trailers", "drama_contents", "restore", "search", "statistics", "check-duplicate"]);
const dramaId = z.string().min(3).max(120)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*(?![\s\S])/, "Expected a lowercase kebab-case ID")
  .refine((id) => !reserved.has(id) && !id.startsWith("life-story-"), "Drama ID is reserved");

export const dramaPageId = z.strictObject({ drama_id: dramaId });
export const dramaPageIdentity = dramaPageId.extend({ language: dramaContentLanguage });
export const dramaPageList = z.strictObject({
  page: pageSchema,
  limit: limitSchema,
  include_deleted: booleanQuerySchema,
  is_cdn: booleanQuerySchema.optional(),
  sort: z.enum(["id", "drama_id", "created_at", "updated_at"]).default("id"),
  order: z.enum(["asc", "desc"]).default("asc"),
});

const prose = (max: number) => z.string().min(1).max(max).regex(/[^\s\p{White_Space}]/u, "Text must not be blank");
const ctaHref = z.string().max(2048).refine((href) => {
  if (/[\s\p{White_Space}\p{Cc}\\]/u.test(href)) return false;
  if (href.startsWith("#")) return href.length > 1;
  if (href.startsWith("/")) return !href.startsWith("//");
  return /^https?:\/\//i.test(href) && URL.canParse(href);
}, "Expected a fragment, a site-relative path, or an HTTP(S) URL");
const cta = z.strictObject({ label: prose(200), href: ctaHref });
const titleAndDescription = z.strictObject({ title: prose(300), description: prose(2000) });

const fields = z.strictObject({
  page_title: prose(300),
  page_description: prose(2000),
  meta_data: titleAndDescription,
  hero: z.strictObject({
    eyebrow: prose(200),
    headline: prose(300),
    paragraph: prose(10000),
    soft_texts: z.array(titleAndDescription).min(1).max(6),
    primary_cta: cta,
    secondary_cta: cta,
  }),
});

export const dramaPageDocument = z.strictObject({
  language: dramaContentLanguage,
  drama_id: dramaId,
  ...fields.shape,
});
export const dramaPagePatch = fields.partial()
  .refine((value) => Object.keys(value).length > 0, "At least one field is required");

export type DramaPageIdentity = z.infer<typeof dramaPageIdentity>;
export type DramaPageDocument = z.infer<typeof dramaPageDocument>;
export type DramaPagePatch = z.infer<typeof dramaPagePatch>;
export type DramaPageList = z.infer<typeof dramaPageList>;
