import { z } from "zod";
import { dramaContentInput, dramaContentLanguage, dramaContentPatch } from "../schemas/drama-content.schema";
import { dramaTrailerInput, dramaTrailerPatch } from "../schemas/drama-trailer.schema";
import { defaultZoneLanguage, zoneLanguage } from "../schemas/zone.schema";
import type { CapabilityScope, McpProduct } from "./domains";

export const MCP_SERVER_VERSION = "3.0.0";

export const dramaPageContract = {
  registry: "D1 stores landing-page and annual page records keyed by drama_id.",
  documents: "R2 stores localized page documents keyed by drama_id and exact language (th or en).",
  languages: dramaContentLanguage.options,
  language_fallback: false,
  is_cdn: "True for an active page only after Connect verifies both active language documents.",
  access: "Read-only in MCP. Page writes and overview regeneration use REST.",
  examples: [
    { name: "list_drama_pages", arguments: {} },
    { name: "get_drama_page", arguments: { drama_id: "the-world-of-drama" } },
    { name: "get_drama_page_document", arguments: { drama_id: "the-world-of-drama", language: "th" } },
  ],
};

export const productIdentity: Record<McpProduct, {
  name: string;
  short_name: string;
  tagline?: string;
  tagline_th?: string;
}> = {
  connect: {
    name: "Chorn Planet Connect",
    short_name: "Connect",
  },
  wondergate: {
    name: "Chorn Planet Wondergate",
    short_name: "Wondergate",
    tagline: "One Gate. Infinite Worlds.",
    tagline_th: "หนึ่งประตู สู่จักรวาลไร้ขีดจำกัด",
  },
};

export const capabilityInput = z.strictObject({
  domain: z.enum(["people", "music", "songs", "drama", "connect", "content", "zones"]).optional()
    .describe("Optionally confirm the active domain. Omit to discover the endpoint catalog."),
});

export const connectInstructions = [
  "Discover tools with tools/list and read their schemas before calling them. Use get_connect_capabilities for workflows and recovery guidance.",
  "Use canonical fields, values, and verified identifiers. Never invent endpoints, tools, fields, enum values, IDs, or defaults.",
  "A tool absent from this connection may exist in REST or require different credentials. Report gaps and missing information explicitly.",
  "Verify records and relationships, check duplicates before creation, and fetch the current version or write ETag before a guarded write.",
  "On VERSION_CONFLICT or ETAG_CONFLICT, re-read and review before retrying. Confirm writes with a successful response and read back persisted data before reporting completion.",
].join(" ");

export function capabilityGuide(scope?: CapabilityScope | null) {
  const songs = !scope || scope === "songs";
  const trailers = !scope || scope === "drama" || scope === "drama_trailers";
  const contents = !scope || scope === "drama" || scope === "drama_contents";
  const drama = trailers || contents;
  const content = scope === "content";
  const zones = scope === "zones";

  return {
    api_version: MCP_SERVER_VERSION,
    schema_version: MCP_SERVER_VERSION,
    instructions: connectInstructions,
    relationships: {
      ...(songs ? { songs: "people_id references an active People record for the artist." } : {}),
      ...(drama ? {
        drama: "people_id references ordered, distinct active People with is_drama=true. people_id[0] is the lead; lead_character_role gives the lead's Thai and English story role independently of Population role. soundtrack.song_id, when set, references an active Songs record. Lyric cues reference storyboard image numbers.",
      } : {}),
    },
    ...(trailers ? {
      drama_contract: {
        create: z.toJSONSchema(dramaTrailerInput, { io: "input" }),
        patch: z.toJSONSchema(dramaTrailerPatch, { io: "input" }),
        taxonomy: "Use matching active Content Plan content_id and sub_category_id for writes and filters. Verify IDs with the Content catalog or REST. Response labels category (short) and sub_category are read-only. Statistics include labels and IDs.",
        data_path: "D1 derives th, en, story, image, and video paths from the trailer year plus 543 and its immutable ID. Omit data_path and is_cdn_data in writes.",
        is_cdn_data: "True after Connect verifies both active language documents and all three derived R2 objects. It does not check the referenced media files.",
        asset_readiness: "is_asset_image verifies all WebP and Open Graph variants in R2; is_asset_video verifies the intro MP4 independently. Both are read-only. Refresh them through the authenticated trailer asset-readiness REST endpoint.",
        image_generation: "is_base_png is read-only and reports Hub's latest check of all local manifest-listed PNGs in desktop, square, and verticals.",
        episodes: "parent_id is accepted only on create. Omit it, send null, or send the new trailer's own ID to create a self-parented root trailer; any other parent_id must reference an existing active Drama Trailer. ep is read-only: root trailers receive 1, and a child receives the highest ep among its parent trailer and all trailers sharing parent_id (including soft-deleted trailers) plus 1. Both parent_id and ep are immutable after create.",
        examples: [
          { name: "get_drama_trailer", arguments: { drama_trailer_id: "after-the-rain" } },
          { name: "check_duplicate_drama_trailer", arguments: { drama_trailer_id: "every-step-still-matters" } },
        ],
        publication: "is_published is read-only and is set after a successful Drama overview regeneration includes the eligible trailer. Editorial status and the plan date do not publish a trailer.",
        schedule_planning: "publish_plan_date is a nullable YYYY-MM-DD editorial date. Multiple trailers may share a date. In list and search, use publish_plan_date for an exact match or publish_plan_date_from and publish_plan_date_to for inclusive bounds. Sort by publish_plan_date to put unplanned trailers last in either direction.",
      },
    } : {}),
    ...(contents ? {
      drama_content_contract: {
        storage: "R2 stores both language documents and derived story.txt, image.json, and video.json. Connect adds cast, soundtrack, and the trailer's joined Content Plan labels category and sub_category from D1 on create, replacement, or edit; omit these four fields in writes.",
        object_key: "drama/life-story-{trailer.year + 543}/{drama_trailer_id}/{language}.json",
        identity: ["drama_trailer_id", "language"],
        uniqueness: "The identity is immutable and reserved even after soft deletion. Restore the existing record.",
        relationship: "Create, update and restore require an active trailer. Its year cannot change while either language object exists, including soft-deleted content.",
        languages: dramaContentLanguage.options,
        language_fallback: false,
        authorization: { oauth_read: ["people:read"], oauth_write: ["people:read", "people:write"], api_key: "read-only" },
        create: z.toJSONSchema(dramaContentInput, { io: "input" }),
        patch: z.toJSONSchema(dramaContentPatch, { io: "input" }),
        example: { name: "get_drama_content", arguments: { drama_trailer_id: "the-day-no-one-sees-us", language: "th" } },
        hashtags: "Each tag starts with # and has no whitespace. tags_mandatory must contain #ChornPlanetDrama. When a soundtrack is selected, include its artist nickname hashtag in tags. publication_tags.website uses unique(tags + tags_mandatory); short_video uses unique(tags_short + tags_mandatory) and must contain exactly five tags. First occurrence wins.",
        concurrency: "Read meta.write_etag, then send it as MCP etag or REST If-Match. meta.etag is the underlying R2 ETag.",
        completeness: "Register Thai and English independently, then call get_bilingual_drama_content. complete describes both active language documents; is_cdn_data also checks derived files. A media synchronization failure does not undo the JSON write; retry with its current write ETag.",
        composition: "Write a localized title and a music_template of Thai title, English title, blank line and song credit, in that order in both languages. When a soundtrack is selected, use the registered trailer titles, active song name and artist nickname. Keep long_story and short_story narrative-only. Legacy reads may omit title and music_template.",
        story_text: "Thai writes report generated, not_modified, pending, failed, or migration_required for the private sibling story.txt. English writes never synchronize it. A failed story operation does not undo the JSON write. Review the Thai document then retry with its current write ETag.",
        lifecycle: "Delete sets R2 object metadata; normal reads omit it and the language remains reserved. Read with include_deleted=true to restore. Parent soft deletion hides both languages without changing its objects.",
        limitations: "Full-text search is retired. List and statistics use bounded R2 metadata scans; list by trailer for a narrower scope. Two language writes are not atomic.",
      },
    } : {}),
    ...(content ? {
      content_contract: {
        storage: "D1 stores editorial categories, subcategories, and recurring schedule slots. Migrations seed eight categories, 20 subcategories, and 21 slots.",
        categories: "content_id is an immutable slug. begin_per_week is the launch baseline. ratio is target_per_week divided by the active target total, as a percentage rounded to one decimal; deleted categories and a zero total yield 0. scheduled_per_week counts actual slots independently.",
        subcategories: "The identity is (content_id, sub_category_id). Writes require an active category. Remove active trailer references before deleting a subcategory. Category deletion also requires removing active subcategories and schedule references.",
        schedule: "The identity is (day, time), using mon through sun and 24-hour HH:MM in Asia/Bangkok. A slot's category can change. To move a slot, delete it and create another. Hard-deleted slots cannot be restored.",
        concurrency: "Read the current version before updates, deletes, or restores. REST accepts If-Match or version; MCP accepts version.",
        publication: "The schedule is editorial planning data. It does not publish content.",
      },
    } : {}),
    ...(zones ? {
      zones_contract: {
        storage: "Cloudflare D1 stores independent Thai and English catalogs, seeded with 39 zones and 195 categories each.",
        languages: zoneLanguage.options,
        default_language: defaultZoneLanguage,
        routes: "REST /v1/zones is an alias of /v1/zones/th. Use /v1/zones/en for English. MCP zone tools accept an optional language (th or en).",
        identity: "IDs are immutable auto-increment integers scoped to a language. Seed IDs match across languages; new records are independent. A category's immutable zone_id refers to a zone in its own language.",
        concurrency: "Read the current version before updates, deletes, or restores. REST accepts If-Match or version; MCP accepts version.",
        deletion: "Both tables use soft deletes. A zone cannot be deleted while it has active categories. Category writes and restores require an active zone.",
        examples: [
          { name: "get_zone", arguments: { zone_id: 1 } },
          { name: "list_zone_categories", arguments: { zone_id: 1, limit: 5, language: "en" } },
        ],
      },
    } : {}),
    recovery: {
      VALIDATION_ERROR: "Review the input schema and validation details. MCP input validation can also return JSON-RPC -32602.",
      NOT_FOUND: "Verify the identifier and check include_deleted where supported.",
      VERSION_CONFLICT: "Read again and review the current record before retrying with its meta.version.",
      INSUFFICIENT_SCOPE: "Use an approved OAuth connection with people:read and people:write for writes.",
      RESULT_TOO_LARGE: "Request a smaller page or select one domain.",
      ...(content ? {
        CONTENT_CATEGORY_IN_USE: "Remove active subcategories and remove or reassign slots and active trailer references before deleting the category.",
        CONTENT_SUBCATEGORY_IN_USE: "Reassign or delete active trailers before deleting the subcategory.",
        INVALID_CONTENT_CATEGORY: "Verify content_id refers to an active category.",
        CONTENT_NOT_DELETED: "Read the existing active record rather than retrying restore.",
        RESULT_TOO_LARGE: "Read the Content collections with the paginated list tools.",
      } : {}),
      ...(contents ? {
        DUPLICATE_DRAMA_CONTENT: "Read the same trailer and language with include_deleted=true. Review and restore it using its current write ETag if it was soft-deleted and the parent is active.",
        ETAG_CONFLICT: "Read the current document, review its contents and deletion state, then retry with its meta.write_etag.",
        DRAMA_TRAILER_YEAR_HAS_CONTENT: "Keep the current trailer year. Relocation is not supported.",
        INVALID_DRAMA_TRAILER: "Read the parent trailer and confirm it exists and is active.",
        DRAMA_CONTENT_NOT_DELETED: "Read the existing content rather than retrying restore.",
        DRAMA_CONTENT_MIGRATION_REQUIRED: "Use a current write ETag and supply both canonical fields and clean narratives in a reviewed replacement or patch.",
      } : {}),
      ...(zones ? {
        ZONE_IN_USE: "Delete the zone's active categories before deleting the zone.",
        INVALID_ZONE: "Verify zone_id refers to an existing, active zone.",
        ZONE_NOT_DELETED: "Read the active zone rather than retrying restore.",
        ZONE_CATEGORY_NOT_DELETED: "Read the active zone category rather than retrying restore.",
      } : {}),
      ...(trailers ? {
        DUPLICATE_DRAMA_TRAILER_ID: "Read the existing record, including deleted records. Do not create a duplicate.",
        INVALID_DRAMA_CAST: "Check each person with get_person on a People connector if unavailable here. Use only active Drama People IDs.",
        INVALID_CONTENT_CATEGORY: "Verify content_id refers to an active Content Plan category.",
        INVALID_CONTENT_SUBCATEGORY: "Verify sub_category_id refers to an active subcategory under content_id.",
        INVALID_LEAD_CHARACTER_ROLE: "Provide nonblank Thai and English story roles for the first cast member.",
        INVALID_SONG: "Verify the song with get_song on a Music connector if unavailable here. Use only an active song.",
        INVALID_PARENT_TRAILER: "Verify parent_id is omitted, null, this trailer's own ID, or references an existing active Drama Trailer. parent_id cannot be changed after create.",
        DRAMA_TRAILER_NOT_DELETED: "Read the active trailer rather than retrying restore.",
      } : {}),
    },
  };
}
