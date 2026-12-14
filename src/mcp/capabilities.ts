import { z } from "zod";
import { dramaContentInput, dramaContentLanguage, dramaContentPatch } from "../schemas/drama-content.schema";
import { dramaTrailerInput, dramaTrailerPatch } from "../schemas/drama-trailer.schema";

export const connectServerInfo = { name: "chorn-planet-connect", version: "1.3.0" };
export const capabilityInput = z.strictObject({
  domain: z.enum(["people", "songs", "drama", "connect"]).optional()
    .describe("Limit results to one domain. Omit for all domains."),
});
export type CapabilityDomain = NonNullable<z.infer<typeof capabilityInput>["domain"]>;

export const connectInstructions = [
  "Discover tools with tools/list and read their schemas before calling them. Use get_connect_capabilities for workflows and recovery guidance.",
  "Use canonical fields, values, and verified identifiers. Never invent endpoints, tools, fields, enum values, IDs, or defaults.",
  "A tool absent from this connection may exist in REST or require different credentials. Report gaps and missing information explicitly.",
  "Verify records and relationships, check duplicates before creation, and fetch meta.version before a versioned write.",
  "On VERSION_CONFLICT, re-read and review before retrying. Confirm writes with a successful response and read back persisted data before reporting completion.",
].join(" ");

export function capabilityGuide(domain?: CapabilityDomain) {
  return {
    server: connectServerInfo,
    api_version: "1.1.0",
    schema_version: connectServerInfo.version,
    instructions: connectInstructions,
    relationships: {
      ...(!domain || domain === "songs" ? { songs: "people_id references an active People record for the artist." } : {}),
      ...(!domain || domain === "drama" ? {
        drama: "people_id references ordered, distinct active People with is_drama=true. people_id[0] is the lead; lead_character_role gives the lead's Thai and English story role independently of Population role. soundtrack.song_id, when set, references an active Songs record. Lyric cues reference storyboard image numbers.",
      } : {}),
    },
    ...(!domain || domain === "drama" ? {
      drama_contract: {
        create: z.toJSONSchema(dramaTrailerInput, { io: "input" }),
        patch: z.toJSONSchema(dramaTrailerPatch, { io: "input" }),
        examples: [
          { name: "get_drama_trailer", arguments: { drama_trailer_id: "after-the-rain" } },
          { name: "check_duplicate_drama_trailer", arguments: { drama_trailer_id: "every-step-still-matters" } },
        ],
        publication: "Use is_youtube, is_tiktok, and is_web to record known publication. Changing status or flags does not post to any channel.",
      },
      drama_content_contract: {
        identity: ["drama_trailer_id", "language"],
        uniqueness: "The identity is immutable and reserved even after soft deletion. Restore the existing record.",
        relationship: "One trailer can have one content record per language. Create, update, and restore require an active trailer.",
        languages: dramaContentLanguage.options,
        language_fallback: false,
        authorization: { oauth_read: ["people:read"], oauth_write: ["people:read", "people:write"], api_key: "read-only" },
        create: z.toJSONSchema(dramaContentInput, { io: "input" }),
        patch: z.toJSONSchema(dramaContentPatch, { io: "input" }),
        example: { name: "get_drama_content", arguments: { drama_trailer_id: "the-day-no-one-sees-us", language: "th" } },
        hashtags: "Each tag starts with # and has no whitespace. tags_mandatory must contain #ChornPlanetDrama. Keep the approved soundtrack artist hashtag in the applicable sets. publication_tags.website uses unique(tags + tags_mandatory); short_video uses unique(tags_short + tags_mandatory) and must contain exactly five tags. First occurrence wins; stories keep their original text and attribution.",
        lifecycle: "include_deleted=true includes all rows, including content hidden by parent soft deletion. Inspect meta.deleted_at and meta.parent_deleted_at. Restoring the parent makes its undeleted content visible again.",
      },
    } : {}),
    recovery: {
      VALIDATION_ERROR: "Review the input schema and validation details. MCP input validation can also return JSON-RPC -32602.",
      NOT_FOUND: "Verify the identifier and check include_deleted where supported.",
      VERSION_CONFLICT: "Read again and review the current record before retrying with its meta.version.",
      INSUFFICIENT_SCOPE: "Use an approved OAuth connection with people:read and people:write for writes.",
      RESULT_TOO_LARGE: "Request a smaller page or select one domain.",
      ...(!domain || domain === "drama" ? {
        DUPLICATE_DRAMA_TRAILER_ID: "Read the existing record, including deleted records. Do not create a duplicate.",
        INVALID_DRAMA_CAST: "Check each person with get_person. Use only active Drama People IDs.",
        INVALID_LEAD_CHARACTER_ROLE: "Provide nonblank Thai and English story roles for the first cast member.",
        INVALID_SONG: "Look up the catalog song and confirm it is active.",
        DRAMA_TRAILER_NOT_DELETED: "Read the active trailer rather than retrying restore.",
        DUPLICATE_DRAMA_CONTENT: "Read the same trailer and language with include_deleted=true. Review the record and restore it by current version if it was soft-deleted and the parent is active.",
        INVALID_DRAMA_TRAILER: "Read the parent trailer and confirm it exists and is active.",
        DRAMA_CONTENT_NOT_DELETED: "Read the existing content rather than retrying restore.",
      } : {}),
    },
  };
}
