import { McpServer, requireScopes, type AuthInfo, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ApiError, errorPayload, isApiError } from "../lib/errors";
import { escapeLike, MAX_BODY_BYTES } from "../lib/http";
import {
  contentCategoryId, contentCategoryInput, contentCategoryList, contentCategoryPage, contentCategoryPatch,
  contentCategoryResult, contentMcpPagination, contentMcpVisibility, contentPlanResult, contentSlotId,
  contentSlotInput, contentSlotList, contentSlotPage, contentSlotPatch, contentSlotResult, contentSubcategoryId,
  contentSubcategoryInput, contentSubcategoryList, contentSubcategoryPage, contentSubcategoryPatch,
  contentSubcategoryResult, contentVersion,
} from "../schemas/content.schema";
import {
  changeContentCategory, changeContentSubcategory, createContentCategory, createContentSlot, createContentSubcategory,
  deleteContentSlot, getContentCategory, getContentPlan, getContentSlot, getContentSubcategory, listContentCategories,
  listContentSchedule, listContentSubcategories, updateContentSlot,
} from "../services/content.service";
import {
  dramaContentBilingualResult, dramaContentIdentity, dramaContentInput, dramaContentList, dramaContentPage, dramaContentPatch,
  dramaContentResult, dramaContentStatisticsResult, dramaContentWriteTag,
  duplicateDramaContentResult,
} from "../schemas/drama-content.schema";
import {
  checkDuplicateDramaContent, getBilingualDramaContent, getDramaContent, getDramaContentStatistics, listDramaContents,
} from "../services/drama-content.service";
import {
  dramaPageDocumentRecord, dramaPageId, dramaPageIdentity, dramaPageList, dramaPageListResult, dramaPageRecord,
} from "../schemas/drama-page.schema";
import { getDramaPageContent } from "../services/drama-page-content.service";
import { getDramaPage, listDramaPages } from "../services/drama-page.service";
import { dramaWriter, unwrapDramaWrite } from "../services/drama-writes";
import type { AppEnv } from "../types/env";
import {
  dramaTrailerIdInput, dramaTrailerInput, dramaTrailerMcpList, dramaTrailerMcpSearch, dramaTrailerPatch,
  dramaTrailerRecord,
} from "../schemas/drama-trailer.schema";
import {
  englishInfoSchema,
  gendercideSchema,
  patchPersonSchema,
  peopleIdSchema,
  personInputSchema,
  thaiInfoSchema,
} from "../schemas/people.schema";
import { listQuerySchema, searchQuerySchema } from "../schemas/query.schema";
import {
  duplicateSongSchema,
  patchSongSchema,
  songIdSchema,
  songInputSchema,
  songListSchema,
  songSearchSchema,
} from "../schemas/song.schema";
import {
  zoneCategoryInput, zoneCategoryMcpList, zoneCategoryPage, zoneCategoryPatch, zoneCategoryResult,
  defaultZoneLanguage, zoneInput, zoneLanguage, zoneMcpList, zonePage, zonePatch, zoneResult,
} from "../schemas/zone.schema";
import {
  checkDuplicatePerson,
  createPerson,
  getPerson,
  getStatistics,
  listPeople,
  PROJECT_FLAGS,
  searchPeople,
  updatePerson,
} from "../services/people.service";
import { changeSong, checkDuplicateSong, createSong, getSong, getSongStatistics, listSongs, searchSongs } from "../services/song.service";
import {
  changeZone, changeZoneCategory, createZone, createZoneCategory, getZone, getZoneCategory,
  listZoneCategories, listZones,
} from "../services/zone.service";
import {
  checkDuplicateDramaTrailer, createDramaTrailer,
  getDramaTrailer, getDramaTrailerStatistics, listDramaTrailers,
} from "../services/drama-trailer.service";
import { READ_SCOPE, WRITE_SCOPE, publicOrigin } from "./auth";
import {
  capabilityGuide, capabilityInput, connectInstructions, dramaPageContract, MCP_SERVER_VERSION, productIdentity,
} from "./capabilities";
import { logMcpDiagnostic } from "./diagnostics";
import {
  endpointAllowsCapabilityDomain, type CapabilityScope, type McpEndpoint, type McpToolGroup,
} from "./domains";

const projectSchema = z.enum(Object.keys(PROJECT_FLAGS) as (keyof typeof PROJECT_FLAGS)[]);
const version = z.number().int().min(1).describe("The record's current meta.version.");
const pagination = {
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(10).default(5),
};
const optionalFlag = z.boolean().optional();
const listInput = listQuerySchema.extend({
  ...pagination,
  include_deleted: optionalFlag,
  is_web: optionalFlag,
  is_warrior: optionalFlag,
  is_multiverse: optionalFlag,
  is_style: optionalFlag,
  is_drama: optionalFlag,
});
const searchInput = searchQuerySchema.extend({
  ...pagination,
  include_deleted: optionalFlag,
}).refine(
  ({ q }) => new TextEncoder().encode(escapeLike(q)).byteLength <= 48,
  { path: ["q"], message: "Use a shorter search term (maximum 48 UTF-8 bytes after escaping)." },
);
const songListInput = songListSchema.safeExtend({
  ...pagination,
  min_duration: z.number().int().positive().optional(),
  max_duration: z.number().int().positive().optional(),
});
const songSearchInput = songSearchSchema.extend(pagination).refine(
  ({ q }) => new TextEncoder().encode(escapeLike(q)).byteLength <= 48,
  { path: ["q"], message: "Use a shorter search term (maximum 48 UTF-8 bytes after escaping)." },
);
const songVersion = z.strictObject({ song_id: songIdSchema, version });
const dramaVersion = dramaTrailerIdInput.extend({ version });
const dramaContentPrecondition = dramaContentIdentity.extend({ etag: dramaContentWriteTag });
const dramaContentUpdate = dramaContentPrecondition.extend({
  drama_content: dramaContentInput.optional(),
  patch: dramaContentPatch.optional(),
}).refine(({ drama_content, patch }) => Boolean(drama_content) !== Boolean(patch), "Supply exactly one of drama_content or patch.");
const dramaContentMcpFilters = { ...pagination, include_deleted: optionalFlag };
const duplicateInput = z.strictObject({
  people_id: peopleIdSchema.optional(),
  gendercide: gendercideSchema.optional(),
  th_info: thaiInfoSchema.pick({ nickname: true, firstname: true }),
  en_info: englishInfoSchema.pick({ nickname: true, firstname: true }),
});

const dramaResult = z.strictObject({ data: dramaTrailerRecord });
const count = z.number().int().nonnegative();
const dramaPage = z.strictObject({
  data: z.array(dramaTrailerRecord),
  pagination: z.strictObject({ page: z.number().int().positive(), limit: z.number().int().positive(), total: count, total_pages: count }),
});
const dramaDuplicateResult = z.strictObject({
  data: dramaTrailerIdInput.extend({
    duplicate: z.boolean(),
    conflict: z.strictObject({ code: z.literal("DUPLICATE_DRAMA_TRAILER_ID"), message: z.string() }).optional(),
  }),
});
const dramaStatisticsResult = z.strictObject({
  data: z.strictObject({
    total: count,
    active: count,
    deleted: count,
    by_year: z.array(z.strictObject({ year: z.number().int(), count })),
    by_month: z.array(z.strictObject({ month: z.number().int(), count })),
    by_category: z.array(contentCategoryId.extend({ category: z.string(), count })),
    by_sub_category: z.array(contentSubcategoryId.extend({ sub_category: z.string(), count })),
    by_status: z.array(z.strictObject({ status: dramaTrailerRecord.shape.drama_trailer.shape.status, count })),
  }),
});

type ToolDomain = "people" | "songs" | "drama" | "content" | "zones";
const GROUP_DOMAIN: Record<McpToolGroup, ToolDomain> = {
  people: "people",
  songs: "songs",
  drama_trailers: "drama",
  drama_contents: "drama",
  drama_pages: "drama",
  content: "content",
  zones: "zones",
};

type CanonicalTool = {
  name: string;
  description: string;
  group: McpToolGroup;
  domain: ToolDomain;
  access: "read" | "write";
  inputSchema: z.ZodType;
  outputSchema?: z.ZodType;
  execute: (input: any) => Promise<object>;
};

function toolResult(data: object, isError = false): CallToolResult {
  const text = JSON.stringify(data);
  return { structuredContent: { ...data }, content: [{ type: "text", text }], isError };
}

/** The single canonical definition of every MCP tool. Endpoint catalogs select from this list. */
export function canonicalTools(env: AppEnv): CanonicalTool[] {
  const { DB: db } = env;
  const tools: CanonicalTool[] = [];

  function defineFor(group: McpToolGroup) {
    return function define<Input>(
      name: string,
      description: string,
      inputSchema: z.ZodType<Input>,
      execute: (input: Input) => Promise<object>,
      write = false,
      outputSchema?: z.ZodType,
    ) {
      tools.push({
        name, description, group, domain: GROUP_DOMAIN[group], access: write ? "write" : "read",
        inputSchema, outputSchema, execute,
      });
    };
  }

  const register = defineFor("people");
  const song = defineFor("songs");
  const dramaTrailer = defineFor("drama_trailers");
  const dramaContent = defineFor("drama_contents");
  const dramaPageTool = defineFor("drama_pages");
  const content = defineFor("content");
  const zone = defineFor("zones");

  register("search_people", "Search Thai or English names. Results are paginated.", searchInput, async (query) => ({
    ...await searchPeople(db, query),
    query: { q: query.q, lang: query.lang },
  }));
  register("get_person", "Get a person, reference image URLs in person.image.srcs, and the version needed for updates.", z.strictObject({
    people_id: peopleIdSchema,
    include_deleted: optionalFlag,
  }), async (input) => ({ data: await getPerson(db, input.people_id, input.include_deleted) }), false, z.strictObject({
    data: z.strictObject({
      person: z.looseObject({
        people_id: peopleIdSchema,
        image: z.strictObject({
          count: z.number().int().nonnegative(),
          srcs: z.array(z.url()),
        }),
      }),
      meta: z.looseObject({ version }),
    }),
  }));
  register("list_people", "List people by project, exact lowercase kebab-case role, gender, or project flags.", listInput,
    (query) => listPeople(db, query));
  register("check_duplicate_person", "Check whether a proposed new person conflicts with an identifier or active name. This does not reserve identifiers.", duplicateInput,
    (input) => checkDuplicatePerson(db, input));
  register("get_available_people", "List active people not assigned to the requested project.", z.strictObject({
    project: projectSchema,
    ...pagination,
  }), ({ project, ...page }) => listPeople(db, {
    ...page, sort: "id", order: "asc", [PROJECT_FLAGS[project]]: false,
  }));
  register("get_population_statistics", "Get population counts, including every role present in active records, plus age statistics.", z.strictObject({}),
    async () => ({ data: await getStatistics(db) }));

  register("create_person", "Create a person in the People JSON Standard. D1 assigns the population number.", z.strictObject({
    person: personInputSchema,
  }), async ({ person }) => ({ data: (await createPerson(db, person)).record }), true);
  register("update_person", "Apply a partial update using the current record version.", z.strictObject({
    people_id: peopleIdSchema,
    version,
    patch: patchPersonSchema,
  }), async (input) => ({
    data: (await updatePerson(db, input.people_id, input.patch, input.version)).record,
  }), true);
  register("assign_person_to_project", "Set a project's membership flag using the current record version. Other flags and role are unchanged.", z.strictObject({
    people_id: peopleIdSchema,
    project: projectSchema,
    version,
  }), async (input) => ({
    data: (await updatePerson(db, input.people_id, { [PROJECT_FLAGS[input.project]]: true }, input.version)).record,
  }), true);

  song("get_song", "Get a song and its current record version.", z.strictObject({
    song_id: songIdSchema,
    include_deleted: optionalFlag,
  }), async ({ song_id, include_deleted }) => ({ data: await getSong(db, song_id, include_deleted) }));
  song("search_songs", "Search song names, song IDs, and artist IDs or names.", songSearchInput,
    (query) => searchSongs(db, query));
  song("list_songs", "List songs with artist, category, duration, and status filters.", songListInput,
    (query) => listSongs(db, query));
  song("check_duplicate_song", "Check song ID and active artist/name conflicts without reserving them.",
    duplicateSongSchema, (input) => checkDuplicateSong(db, input));
  song("get_song_statistics", "Count songs, active artists, version entries, categories, and duration.",
    z.strictObject({}), async () => ({ data: await getSongStatistics(db) }));
  song("create_song", "Create a song for an active artist. D1 assigns its numeric ID.",
    z.strictObject({ song: songInputSchema }), async ({ song }) => ({ data: await createSong(db, song) }), true);
  song("update_song", "Update a song using its current version.", songVersion.extend({ patch: patchSongSchema }),
    async ({ song_id, version, patch }) => ({
      data: await changeSong(db, song_id, version, { operation: "update", patch }),
    }), true);
  song("delete_song", "Soft-delete a song using its current version.", songVersion,
    async ({ song_id, version }) => ({ data: await changeSong(db, song_id, version, { operation: "delete" }) }), true);
  song("restore_song", "Restore a deleted song using its current version.", songVersion,
    async ({ song_id, version }) => ({ data: await changeSong(db, song_id, version, { operation: "restore" }) }), true);

  dramaTrailer("get_drama_trailer", "Get a Drama Trailer, its ordered cast, and the version needed for changes.",
    dramaTrailerIdInput.extend({ include_deleted: optionalFlag }),
    async ({ drama_trailer_id, include_deleted }) => ({ data: await getDramaTrailer(db, drama_trailer_id, include_deleted) }),
    false, dramaResult);
  dramaTrailer("list_drama_trailers", "List Drama Trailers by planned publication date or inclusive date range, period, taxonomy, genre, cast, or status.",
    dramaTrailerMcpList, (query) => listDramaTrailers(db, query), false, dramaPage);
  dramaTrailer("search_drama_trailers", "Search Thai and English Drama Trailer text using the same filters as list_drama_trailers.",
    dramaTrailerMcpSearch, (query) => listDramaTrailers(db, query),
    false, dramaPage.extend({ query: z.strictObject({ q: z.string() }) }));
  dramaTrailer("check_duplicate_drama_trailer", "Check whether an ID is already used, including by deleted trailers.",
    dramaTrailerIdInput, async ({ drama_trailer_id }) => ({ data: await checkDuplicateDramaTrailer(db, drama_trailer_id) }),
    false, dramaDuplicateResult);
  dramaTrailer("get_drama_trailer_statistics", "Count Drama Trailers by period, Content Plan taxonomy (IDs and labels), and status.",
    z.strictObject({}), async () => ({ data: await getDramaTrailerStatistics(db) }), false, dramaStatisticsResult);
  dramaTrailer("create_drama_trailer", "Create a Drama Trailer with existing Drama cast and matching active content_id and sub_category_id. Omit publish_plan_date or send null when unset. Omit parent_id, send null, or send the trailer's own ID for a root with ep 1.",
    z.strictObject({ drama_trailer: dramaTrailerInput }),
    async ({ drama_trailer }) => ({ data: await createDramaTrailer(db, drama_trailer) }), true, dramaResult);
  dramaTrailer("update_drama_trailer", "Use the current version. Set taxonomy with content_id and sub_category_id; labels and publication readiness are read-only. Set publish_plan_date to a calendar date, omit to preserve, or send null to clear. parent_id and ep cannot be changed.",
    dramaVersion.extend({ patch: dramaTrailerPatch }), async ({ drama_trailer_id, version, patch }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "update", patch })),
    }), true, dramaResult);
  dramaTrailer("delete_drama_trailer", "Fetch the trailer first, then soft-delete using its current version. Re-read and review on conflict.",
    dramaVersion, async ({ drama_trailer_id, version }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "delete" })),
    }), true, dramaResult);
  dramaTrailer("restore_drama_trailer", "Fetch the deleted trailer with include_deleted=true before restoring. Re-read and review on conflict.",
    dramaVersion, async ({ drama_trailer_id, version }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "restore" })),
    }), true, dramaResult);

  dramaContent("get_drama_content", "Read publication content and its current write ETag by trailer and exact language.",
    dramaContentIdentity.extend({ include_deleted: optionalFlag }),
    async ({ include_deleted, ...identity }) => ({ data: await getDramaContent(env, identity, include_deleted) }),
    false, dramaContentResult);
  dramaContent("get_bilingual_drama_content", "Read both language documents and publication completeness without language fallback.",
    dramaTrailerIdInput, async ({ drama_trailer_id }) => ({ data: await getBilingualDramaContent(env, drama_trailer_id) }),
    false, dramaContentBilingualResult);
  dramaContent("list_drama_contents", "List publication content by trailer, exact language, or deletion visibility.",
    dramaContentList.extend(dramaContentMcpFilters), (query) => listDramaContents(env, query), false, dramaContentPage);
  dramaContent("check_duplicate_drama_content", "Check a trailer and language identity, including soft-deleted records.",
    dramaContentIdentity, async (identity) => ({ data: await checkDuplicateDramaContent(env, identity) }),
    false, duplicateDramaContentResult);
  dramaContent("get_drama_content_statistics", "Count records and measure active trailer coverage by language.",
    z.strictObject({}), async () => ({ data: await getDramaContentStatistics(env) }), false, dramaContentStatisticsResult);
  dramaContent("create_drama_content", "Create and verify one language document for an active trailer. Thai writes also synchronize story.txt.",
    z.strictObject({ drama_content: dramaContentInput }),
    async ({ drama_content }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, drama_content.drama_trailer_id).createContent(drama_content)),
    }), true, dramaContentResult);
  dramaContent("update_drama_content", "Send meta.write_etag as etag and either a full drama_content replacement or a patch. Thai writes also synchronize story.txt.",
    dramaContentUpdate, async (input) => ({
      data: await unwrapDramaWrite(dramaWriter(env, input.drama_trailer_id).changeContent(
        { drama_trailer_id: input.drama_trailer_id, language: input.language }, input.etag,
        contentUpdate(input),
      )),
    }), true, dramaContentResult);
  dramaContent("delete_drama_content", "Soft-delete publication content using meta.write_etag. Re-read and review on conflict.",
    dramaContentPrecondition, async ({ etag, ...identity }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, identity.drama_trailer_id).changeContent(identity, etag, { operation: "delete" })),
    }), true, dramaContentResult);
  dramaContent("restore_drama_content", "Read with include_deleted=true and use meta.write_etag. The parent trailer must be active.",
    dramaContentPrecondition, async ({ etag, ...identity }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, identity.drama_trailer_id).changeContent(identity, etag, { operation: "restore" })),
    }), true, dramaContentResult);

  dramaPageTool("list_drama_pages", "List Drama landing pages and annual page registry records.",
    dramaPageList.extend({ ...pagination, include_deleted: optionalFlag, is_cdn: optionalFlag }),
    (query) => listDramaPages(db, query), false, dramaPageListResult);
  dramaPageTool("get_drama_page", "Get a Drama Page registry record with its language paths and CDN readiness.",
    dramaPageId.extend({ include_deleted: optionalFlag }),
    async ({ drama_id, include_deleted }) => ({ data: await getDramaPage(db, drama_id, include_deleted) }),
    false, z.strictObject({ data: dramaPageRecord }));
  dramaPageTool("get_drama_page_document", "Read an exact Thai or English Drama Page document without language fallback.",
    dramaPageIdentity.extend({ include_deleted: optionalFlag }),
    async ({ include_deleted, ...identity }) => ({ data: await getDramaPageContent(env, identity, include_deleted) }),
    false, z.strictObject({ data: dramaPageDocumentRecord }));

  content("get_content_plan", "Read the active editorial categories, subcategories, and weekly schedule.",
    z.strictObject({}), async () => ({ data: await getContentPlan(db) }), false, contentPlanResult);
  content("list_content_categories", "List bilingual categories and their target ratios and scheduled counts.",
    contentCategoryList.extend({ ...contentMcpPagination, ...contentMcpVisibility }),
    (query) => listContentCategories(db, query), false, contentCategoryPage);
  content("get_content_category", "Read a category by its content_id and get its current version.",
    contentCategoryId.extend(contentMcpVisibility), async ({ include_deleted, ...id }) => ({
      data: await getContentCategory(db, id, include_deleted),
    }), false, contentCategoryResult);
  content("list_content_subcategories", "List subcategories, optionally filtered by their parent content_id.",
    contentSubcategoryList.extend({ ...contentMcpPagination, ...contentMcpVisibility }),
    (query) => listContentSubcategories(db, query), false, contentSubcategoryPage);
  content("get_content_subcategory", "Read a subcategory by content_id and sub_category_id and get its current version.",
    contentSubcategoryId.extend(contentMcpVisibility), async ({ include_deleted, ...id }) => ({
      data: await getContentSubcategory(db, id, include_deleted),
    }), false, contentSubcategoryResult);
  content("list_content_schedule", "List weekly Asia/Bangkok slots, optionally filtered by weekday or category.",
    contentSlotList.extend(contentMcpPagination), (query) => listContentSchedule(db, query), false, contentSlotPage);
  content("get_content_schedule_slot", "Read a weekly slot by weekday and time and get its current version.",
    contentSlotId, async (id) => ({ data: await getContentSlot(db, id) }), false, contentSlotResult);

  content("create_content_category", "Create a bilingual category with an immutable content_id.",
    z.strictObject({ category: contentCategoryInput }), async ({ category }) => ({
      data: await createContentCategory(db, category),
    }), true, contentCategoryResult);
  content("update_content_category", "Update a category using its current version. A supplied locale replaces that locale's name and description.",
    contentCategoryId.extend({ ...contentVersion, patch: contentCategoryPatch }), async ({ version, patch, ...id }) => ({
      data: await changeContentCategory(db, id, version, { operation: "update", patch }),
    }), true, contentCategoryResult);
  content("create_content_subcategory", "Create a subcategory for an active category.",
    z.strictObject({ subcategory: contentSubcategoryInput }), async ({ subcategory }) => ({
      data: await createContentSubcategory(db, subcategory),
    }), true, contentSubcategoryResult);
  content("update_content_subcategory", "Update a subcategory using its current version.",
    contentSubcategoryId.extend({ ...contentVersion, patch: contentSubcategoryPatch }), async ({ version, patch, ...id }) => ({
      data: await changeContentSubcategory(db, id, version, { operation: "update", patch }),
    }), true, contentSubcategoryResult);
  for (const operation of ["delete", "restore"] as const) {
    content(`${operation}_content_category`, operation === "delete"
      ? "Soft-delete a category using its current version after removing active subcategories, schedule slots, and active trailer references."
      : "Restore a category using its current version.",
      contentCategoryId.extend(contentVersion), async ({ version, ...id }) => ({
        data: await changeContentCategory(db, id, version, { operation }),
      }), true, contentCategoryResult);
    content(`${operation}_content_subcategory`, operation === "delete"
      ? "Soft-delete a subcategory using its current version after removing active trailer references."
      : "Restore a subcategory using its current version.",
      contentSubcategoryId.extend(contentVersion), async ({ version, ...id }) => ({
        data: await changeContentSubcategory(db, id, version, { operation }),
      }), true, contentSubcategoryResult);
  }
  content("create_content_schedule_slot", "Create a weekly slot for an active category.",
    z.strictObject({ slot: contentSlotInput }), async ({ slot }) => ({
      data: await createContentSlot(db, slot),
    }), true, contentSlotResult);
  content("update_content_schedule_slot", "Change the category assigned to a weekly slot using its current version.",
    contentSlotId.extend({ ...contentVersion, patch: contentSlotPatch }), async ({ version, patch, ...id }) => ({
      data: await updateContentSlot(db, id, version, patch),
    }), true, contentSlotResult);
  content("delete_content_schedule_slot", "Permanently remove a weekly slot using its current version.",
    contentSlotId.extend(contentVersion), async ({ version, ...id }) => ({
      data: await deleteContentSlot(db, id, version),
    }), true, contentSlotResult);

  const zoneIdInput = z.number().int().positive();
  const zoneCategoryIdInput = z.number().int().positive();
  const zoneCatalog = { language: zoneLanguage.default(defaultZoneLanguage) };
  zone("list_zones", "List zones with their nested zone categories, optionally filtered by zone_group.",
    zoneMcpList.extend(zoneCatalog), ({ language, ...query }) => listZones(db, query, language), false, zonePage);
  zone("get_zone", "Read a zone and its nested zone categories by numeric ID.",
    z.strictObject({ zone_id: zoneIdInput, include_deleted: optionalFlag, ...zoneCatalog }),
    async ({ zone_id, include_deleted, language }) => ({ data: await getZone(db, { zone_id }, include_deleted, language) }),
    false, zoneResult);
  zone("list_zone_categories", "List zone categories, optionally filtered by zone_id.",
    zoneCategoryMcpList.extend(zoneCatalog), ({ language, ...query }) => listZoneCategories(db, query, language),
    false, zoneCategoryPage);
  zone("get_zone_category", "Read a zone category by numeric ID.",
    z.strictObject({ zone_category_id: zoneCategoryIdInput, include_deleted: optionalFlag, ...zoneCatalog }),
    async ({ zone_category_id, include_deleted, language }) => ({
      data: await getZoneCategory(db, { zone_category_id }, include_deleted, language),
    }), false, zoneCategoryResult);

  zone("create_zone", "Create a zone in the selected catalog. D1 assigns its numeric ID.",
    z.strictObject({ zone: zoneInput, ...zoneCatalog }), async ({ zone: input, language }) => ({
      data: await createZone(db, input, language),
    }), true, zoneResult);
  zone("update_zone", "Update a zone using its current version.",
    z.strictObject({ zone_id: zoneIdInput, version, patch: zonePatch, ...zoneCatalog }),
    async ({ zone_id, version, patch, language }) => ({
      data: await changeZone(db, { zone_id }, version, { operation: "update", patch }, language),
    }), true, zoneResult);
  zone("delete_zone", "Soft-delete a zone using its current version after removing active categories.",
    z.strictObject({ zone_id: zoneIdInput, version, ...zoneCatalog }), async ({ zone_id, version, language }) => ({
      data: await changeZone(db, { zone_id }, version, { operation: "delete" }, language),
    }), true, zoneResult);
  zone("restore_zone", "Restore a deleted zone using its current version.",
    z.strictObject({ zone_id: zoneIdInput, version, ...zoneCatalog }), async ({ zone_id, version, language }) => ({
      data: await changeZone(db, { zone_id }, version, { operation: "restore" }, language),
    }), true, zoneResult);

  zone("create_zone_category", "Create a zone category under an active zone. D1 assigns its numeric ID.",
    z.strictObject({ zone_category: zoneCategoryInput, ...zoneCatalog }), async ({ zone_category, language }) => ({
      data: await createZoneCategory(db, zone_category, language),
    }), true, zoneCategoryResult);
  zone("update_zone_category", "Update a zone category using its current version. zone_id is immutable.",
    z.strictObject({ zone_category_id: zoneCategoryIdInput, version, patch: zoneCategoryPatch, ...zoneCatalog }),
    async ({ zone_category_id, version, patch, language }) => ({
      data: await changeZoneCategory(db, { zone_category_id }, version, { operation: "update", patch }, language),
    }), true, zoneCategoryResult);
  zone("delete_zone_category", "Soft-delete a zone category using its current version.",
    z.strictObject({ zone_category_id: zoneCategoryIdInput, version, ...zoneCatalog }),
    async ({ zone_category_id, version, language }) => ({
      data: await changeZoneCategory(db, { zone_category_id }, version, { operation: "delete" }, language),
    }), true, zoneCategoryResult);
  zone("restore_zone_category", "Restore a deleted zone category using its current version. The parent zone must be active.",
    z.strictObject({ zone_category_id: zoneCategoryIdInput, version, ...zoneCatalog }),
    async ({ zone_category_id, version, language }) => ({
      data: await changeZoneCategory(db, { zone_category_id }, version, { operation: "restore" }, language),
    }), true, zoneCategoryResult);

  return tools;
}

type EndpointTool = CanonicalTool & {
  authorized: boolean;
};

export function selectEndpointTools(all: CanonicalTool[], endpoint: McpEndpoint): CanonicalTool[] {
  const byName = new Map<string, CanonicalTool>();
  for (const tool of all) {
    if (byName.has(tool.name)) throw new Error(`Duplicate canonical MCP tool: ${tool.name}`);
    byName.set(tool.name, tool);
  }
  const selection = endpoint.selection as { groups?: readonly McpToolGroup[]; names?: readonly string[] };
  for (const name of selection.names ?? []) {
    if (!byName.has(name)) throw new Error(`Unknown MCP tool selected by ${endpoint.path}: ${name}`);
  }
  const groups = selection.groups;
  const names = selection.names;
  const selected = all.filter((tool) =>
    (groups ? groups.includes(tool.group) : false) || (names ? names.includes(tool.name) : false));
  if (!selected.length) throw new Error(`${endpoint.path} has no MCP tools.`);
  if (endpoint.maxTools !== null && selected.length + 1 > endpoint.maxTools) {
    throw new Error(`${endpoint.path} exceeds the ${endpoint.maxTools}-tool limit.`);
  }
  return selected;
}

export function connectMcpServer(
  env: AppEnv,
  credentials: { kind: "dot" } | { kind: "oauth"; auth: AuthInfo },
  era: "legacy" | "modern",
  requestId: string,
  endpoint: McpEndpoint,
  onCatalog?: (count: number) => void,
) {
  const allTools = canonicalTools(env);
  const endpointTools = selectEndpointTools(allTools, endpoint);
  const visibleTools: EndpointTool[] = endpointTools
    .filter((tool) => credentials.kind !== "dot" || tool.access !== "write")
    .map((tool) => ({
      ...tool,
      authorized: tool.access === "read" ||
        (credentials.kind === "oauth" && credentials.auth.scopes.includes(WRITE_SCOPE)),
    }));

  const serverInfo = { name: endpoint.name, version: MCP_SERVER_VERSION };
  const server = new McpServer(serverInfo, {
    instructions: connectInstructions,
    capabilities: { tools: { listChanged: false } },
  });

  type CatalogEntry = {
    name: string;
    description: string;
    domain: ToolDomain | "connect";
    access: "read" | "write";
    authorized: boolean;
    inputSchema: z.ZodType;
    outputSchema?: z.ZodType;
  };
  const catalog: CatalogEntry[] = visibleTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    domain: tool.domain,
    access: tool.access,
    authorized: tool.authorized,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
  }));

  const capabilityTool: CanonicalTool = {
    name: "get_connect_capabilities",
    description: "Discover this endpoint's tools, contracts, and integration guidance.",
    group: "people",
    domain: "people",
    access: "read",
    inputSchema: capabilityInput,
    execute: async (input: z.infer<typeof capabilityInput>) => {
      if (input.domain && !endpointAllowsCapabilityDomain(endpoint, input.domain)) {
        throw new ApiError(400, "MCP_DOMAIN_MISMATCH", `This endpoint serves the ${endpoint.domain} catalog. Omit domain to discover it.`);
      }
      const legacyAggregate = endpoint.product === "connect" && endpoint.domain === "legacy";
      const filterDomain = input.domain === "music" ? "songs" : input.domain;
      const listedTools = legacyAggregate && filterDomain
        ? catalog.filter((tool) => tool.domain === filterDomain)
        : catalog;
      const scope: CapabilityScope | undefined = endpoint.scope ?? filterDomain as CapabilityScope | undefined;
      const origin = publicOrigin(env);
      const product = productIdentity[endpoint.product];
      return {
        ...capabilityGuide(scope),
        ...(endpointTools.some(({ group }) => group === "drama_pages") && { drama_page_contract: dramaPageContract }),
        product,
        product_name: product.name,
        server: serverInfo,
        mcp_server_name: serverInfo.name,
        active_domain: endpoint.domain,
        active_subdomain: endpoint.subdomain,
        canonical_resource: origin ? new URL(endpoint.path, origin).href : null,
        max_tool_count: endpoint.maxTools,
        registered_tool_count: catalog.length,
        authorization: {
          status: "authorized",
          credential: credentials.kind === "oauth" ? "oauth" : "api_key",
          access: credentials.kind === "oauth" && credentials.auth.scopes.includes(WRITE_SCOPE)
            ? "read_write" : "read_only",
          ...(credentials.kind === "oauth" ? { scopes: credentials.auth.scopes } : {}),
        },
        ...(endpoint.domain === "people" && { people_contract: {
          storage: "Cloudflare D1", identity: "people_id", update_precondition: "meta.version",
        } }),
        ...(endpoint.domain === "music" && { music_contract: {
          storage: "Cloudflare D1", identity: "song_id", update_precondition: "meta.version",
        } }),
        tools: listedTools.map(({ inputSchema, outputSchema, ...tool }) => ({
          ...tool,
          inputSchema: z.toJSONSchema(inputSchema, { io: "input" }),
          ...(outputSchema && { outputSchema: z.toJSONSchema(outputSchema) }),
        })),
      };
    },
  };

  catalog.push({
    name: capabilityTool.name,
    description: capabilityTool.description,
    domain: "connect",
    access: "read",
    authorized: true,
    inputSchema: capabilityTool.inputSchema,
  });
  onCatalog?.(catalog.length);

  const serverTools: EndpointTool[] = [
    ...visibleTools,
    { ...capabilityTool, authorized: true },
  ];

  for (const tool of serverTools) {
    const write = tool.access === "write";
    const scopes = write ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
    const securitySchemes = credentials.kind === "oauth" ? [{ type: "oauth2", scopes }] : undefined;

    const logOutcome = (outcome: "success" | "insufficient_scope" | "error", errorCode?: string) => {
      logMcpDiagnostic(env, "mcp.tool", {
        request_id: requestId,
        endpoint: endpoint.path,
        domain: endpoint.domain,
        subdomain: endpoint.subdomain,
        server: endpoint.name,
        tool: tool.name,
        access: tool.access,
        outcome,
        error_code: errorCode,
      });
    };

    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: { readOnlyHint: !write, openWorldHint: false },
      _meta: securitySchemes ? { securitySchemes } : undefined,
      scopeChallenge: write && era === "modern" ? requireScopes(READ_SCOPE, WRITE_SCOPE) : undefined,
    }, async (input) => {
      if (write && credentials.kind === "oauth" && !credentials.auth.scopes.includes(WRITE_SCOPE)) {
        const result = toolResult(errorPayload("INSUFFICIENT_SCOPE", "Write access is required.", requestId), true);
        logOutcome("insufficient_scope", "INSUFFICIENT_SCOPE");
        const metadata = credentials.auth.resourceMetadataUrl;
        return {
          ...result,
          _meta: {
            "mcp/www_authenticate": [
              `Bearer error="insufficient_scope", scope="${scopes.join(" ")}", resource_metadata="${metadata}"`,
            ],
          },
        };
      }

      try {
        const result = toolResult(await tool.execute(input));
        const text = result.content[0];
        if (!write && text.type === "text" && text.text.length > MAX_BODY_BYTES / 3 &&
          new TextEncoder().encode(text.text).byteLength > MAX_BODY_BYTES) {
          logOutcome("error", "RESULT_TOO_LARGE");
          return toolResult(errorPayload("RESULT_TOO_LARGE", "Use a smaller page limit.", requestId), true);
        }
        logOutcome("success");
        return result;
      } catch (error) {
        if (isApiError(error) && error.status < 500) {
          logOutcome("error", error.code);
          return toolResult(errorPayload(error.code, error.message, requestId, error.details), true);
        }
        console.error("Connect MCP tool failed.", { tool: tool.name, request_id: requestId });
        logOutcome("error", "INTERNAL_ERROR");
        return toolResult(errorPayload("INTERNAL_ERROR", "The request could not be completed.", requestId), true);
      }
    });
  }

  return server;
}

function contentUpdate(input: z.infer<typeof dramaContentUpdate>) {
  if (input.drama_content) return { operation: "replace" as const, content: input.drama_content };
  if (input.patch) return { operation: "update" as const, patch: input.patch };
  throw new Error("Validated Drama Contents update has no replacement or patch.");
}
