import { McpServer, requireScopes, type AuthInfo, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ApiError, errorPayload, isApiError } from "../lib/errors";
import { escapeLike, MAX_BODY_BYTES } from "../lib/http";
import {
  dramaContentBilingualResult, dramaContentIdentity, dramaContentInput, dramaContentList, dramaContentPage, dramaContentPatch,
  dramaContentResult, dramaContentStatisticsResult, dramaContentWriteTag,
  duplicateDramaContentResult,
} from "../schemas/drama-content.schema";
import {
  checkDuplicateDramaContent, getBilingualDramaContent, getDramaContent, getDramaContentStatistics, listDramaContents,
} from "../services/drama-content.service";
import { dramaWriter, unwrapDramaWrite } from "../services/drama-writes";
import type { AppEnv } from "../types/env";
import {
  dramaTrailerIdInput, dramaTrailerInput, dramaTrailerList, dramaTrailerMcpFilters, dramaTrailerPatch,
  dramaTrailerRecord, dramaTrailerSearch,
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
  checkDuplicateDramaTrailer, createDramaTrailer,
  getDramaTrailer, getDramaTrailerStatistics, listDramaTrailers,
} from "../services/drama-trailer.service";
import { READ_SCOPE, WRITE_SCOPE } from "./auth";
import { capabilityGuide, capabilityInput, connectInstructions, connectServerInfo, type CapabilityDomain } from "./capabilities";
import { MAX_DOMAIN_TOOLS, type McpEndpoint } from "./domains";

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
    by_category: z.array(z.strictObject({ category: z.string(), count })),
    by_sub_category: z.array(z.strictObject({ sub_category: z.string(), count })),
    by_status: z.array(z.strictObject({ status: dramaTrailerRecord.shape.drama_trailer.shape.status, count })),
    publication: z.strictObject({
      youtube: count, tiktok: count, web: count, any_channel: count, all_channels: count, no_channel: count,
    }),
  }),
});

function toolResult(data: object, isError = false): CallToolResult {
  const text = JSON.stringify(data);
  return { structuredContent: { ...data }, content: [{ type: "text", text }], isError };
}

export function connectMcpServer(
  env: AppEnv,
  credentials: { kind: "dot" } | { kind: "oauth"; auth: AuthInfo },
  era: "legacy" | "modern",
  requestId: string,
  endpoint: McpEndpoint,
) {
  const { DB: db } = env;
  const serverInfo = { ...connectServerInfo, name: endpoint.name };
  const server = new McpServer(serverInfo, {
    instructions: connectInstructions,
    capabilities: { tools: { listChanged: false } },
  });
  const configuredNames = new Set<string>();
  const catalog: Array<{
    name: string;
    description: string;
    domain: CapabilityDomain;
    access: "read" | "write";
    authorized: boolean;
    inputSchema: z.ZodType;
    outputSchema?: z.ZodType;
  }> = [];

  function registerTool<Input>(
    domain: CapabilityDomain,
    name: string,
    description: string,
    inputSchema: z.ZodType<Input>,
    execute: (input: Input) => Promise<object>,
    write = false,
    outputSchema?: z.ZodType,
  ) {
    if (endpoint.group && domain !== endpoint.group && domain !== "connect") return;
    if (configuredNames.has(name)) throw new Error(`Duplicate MCP tool: ${name}`);
    configuredNames.add(name);
    if (endpoint.group && configuredNames.size > MAX_DOMAIN_TOOLS) {
      throw new Error(`${endpoint.domain} exceeds the ${MAX_DOMAIN_TOOLS}-tool limit.`);
    }
    if (write && credentials.kind === "dot") return;
    catalog.push({
      name, description, domain, access: write ? "write" : "read",
      authorized: !write || (credentials.kind === "oauth" && credentials.auth.scopes.includes(WRITE_SCOPE)),
      inputSchema, outputSchema,
    });
    const scopes = write ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
    const securitySchemes = credentials.kind === "oauth" ? [{ type: "oauth2", scopes }] : undefined;

    server.registerTool(name, {
      description,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: !write, openWorldHint: false },
      _meta: securitySchemes ? { securitySchemes } : undefined,
      scopeChallenge: write && era === "modern" ? requireScopes(READ_SCOPE, WRITE_SCOPE) : undefined,
    }, async (input) => {
      if (write && credentials.kind === "oauth" && !credentials.auth.scopes.includes(WRITE_SCOPE)) {
        const result = toolResult(errorPayload("INSUFFICIENT_SCOPE", "Write access is required.", requestId), true);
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
        const result = toolResult(await execute(input));
        const text = result.content[0];
        if (!write && text.type === "text" && text.text.length > MAX_BODY_BYTES / 3 &&
          new TextEncoder().encode(text.text).byteLength > MAX_BODY_BYTES) {
          return toolResult(errorPayload("RESULT_TOO_LARGE", "Use a smaller page limit.", requestId), true);
        }
        return result;
      } catch (error) {
        if (isApiError(error) && error.status < 500) {
          return toolResult(errorPayload(error.code, error.message, requestId, error.details), true);
        }
        console.error("Connect MCP tool failed.", { tool: name, request_id: requestId });
        return toolResult(errorPayload("INTERNAL_ERROR", "The request could not be completed.", requestId), true);
      }
    });
  }

  const forDomain = (domain: CapabilityDomain) => <Input>(
    name: string, description: string, input: z.ZodType<Input>, execute: (input: Input) => Promise<object>,
    write = false, output?: z.ZodType,
  ) => registerTool(domain, name, description, input, execute, write, output);
  const register = forDomain("people");
  const song = forDomain("songs");
  const drama = forDomain("drama");

  register("search_people", "Search Thai or English names. Results are paginated.", searchInput, async (query) => ({
    ...await searchPeople(db, query),
    query: { q: query.q, lang: query.lang },
  }));
  register("get_person", "Get a person and the version needed for updates.", z.strictObject({
    people_id: peopleIdSchema,
    include_deleted: optionalFlag,
  }), async (input) => ({ data: await getPerson(db, input.people_id, input.include_deleted) }));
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

  drama("get_drama_trailer", "Get a Drama Trailer, its ordered cast, and the version needed for changes.",
    dramaTrailerIdInput.extend({ include_deleted: optionalFlag }),
    async ({ drama_trailer_id, include_deleted }) => ({ data: await getDramaTrailer(db, drama_trailer_id, include_deleted) }),
    false, dramaResult);
  drama("list_drama_trailers", "List Drama Trailers by period, category, cast, status, or publication channels.",
    dramaTrailerList.extend(dramaTrailerMcpFilters), (query) => listDramaTrailers(db, query), false, dramaPage);
  drama("search_drama_trailers", "Search Thai and English Drama Trailer text; filter by period, cast, or publication.",
    dramaTrailerSearch.extend(dramaTrailerMcpFilters), (query) => listDramaTrailers(db, query),
    false, dramaPage.extend({ query: z.strictObject({ q: z.string() }) }));
  drama("check_duplicate_drama_trailer", "Check whether an ID is already used, including by deleted trailers.",
    dramaTrailerIdInput, async ({ drama_trailer_id }) => ({ data: await checkDuplicateDramaTrailer(db, drama_trailer_id) }),
    false, dramaDuplicateResult);
  drama("get_drama_trailer_statistics", "Count Drama Trailers by period, category, status, and publication channels.",
    z.strictObject({}), async () => ({ data: await getDramaTrailerStatistics(db) }), false, dramaStatisticsResult);
  drama("create_drama_trailer", "Create a present-world Drama Trailer with existing Drama cast and an optional catalog song.",
    z.strictObject({ drama_trailer: dramaTrailerInput }),
    async ({ drama_trailer }) => ({ data: await createDramaTrailer(db, drama_trailer) }), true, dramaResult);
  drama("update_drama_trailer", "Fetch the trailer first and use its current version. On conflict, re-read and review before retrying.",
    dramaVersion.extend({ patch: dramaTrailerPatch }), async ({ drama_trailer_id, version, patch }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "update", patch })),
    }), true, dramaResult);
  drama("delete_drama_trailer", "Fetch the trailer first, then soft-delete using its current version. Re-read and review on conflict.",
    dramaVersion, async ({ drama_trailer_id, version }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "delete" })),
    }), true, dramaResult);
  drama("restore_drama_trailer", "Fetch the deleted trailer with include_deleted=true before restoring. Re-read and review on conflict.",
    dramaVersion, async ({ drama_trailer_id, version }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, drama_trailer_id).changeTrailer(drama_trailer_id, version, { operation: "restore" })),
    }), true, dramaResult);

  drama("get_drama_content", "Read publication content and its current write ETag by trailer and exact language.",
    dramaContentIdentity.extend({ include_deleted: optionalFlag }),
    async ({ include_deleted, ...identity }) => ({ data: await getDramaContent(env, identity, include_deleted) }),
    false, dramaContentResult);
  drama("get_bilingual_drama_content", "Read both language documents and publication completeness without language fallback.",
    dramaTrailerIdInput, async ({ drama_trailer_id }) => ({ data: await getBilingualDramaContent(env, drama_trailer_id) }),
    false, dramaContentBilingualResult);
  drama("list_drama_contents", "List publication content by trailer, exact language, or deletion visibility.",
    dramaContentList.extend(dramaContentMcpFilters), (query) => listDramaContents(env, query), false, dramaContentPage);
  drama("check_duplicate_drama_content", "Check a trailer and language identity, including soft-deleted records.",
    dramaContentIdentity, async (identity) => ({ data: await checkDuplicateDramaContent(env, identity) }),
    false, duplicateDramaContentResult);
  drama("get_drama_content_statistics", "Count records and measure active trailer coverage by language.",
    z.strictObject({}), async () => ({ data: await getDramaContentStatistics(env) }), false, dramaContentStatisticsResult);
  drama("create_drama_content", "Create and verify one language document for an active trailer. Thai writes also synchronize story.txt.",
    z.strictObject({ drama_content: dramaContentInput }),
    async ({ drama_content }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, drama_content.drama_trailer_id).createContent(drama_content)),
    }), true, dramaContentResult);
  drama("update_drama_content", "Send meta.write_etag as etag and either a full drama_content replacement or a patch. Thai writes also synchronize story.txt.",
    dramaContentUpdate, async (input) => ({
      data: await unwrapDramaWrite(dramaWriter(env, input.drama_trailer_id).changeContent(
        { drama_trailer_id: input.drama_trailer_id, language: input.language }, input.etag,
        contentUpdate(input),
      )),
    }), true, dramaContentResult);
  drama("delete_drama_content", "Soft-delete publication content using meta.write_etag. Re-read and review on conflict.",
    dramaContentPrecondition, async ({ etag, ...identity }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, identity.drama_trailer_id).changeContent(identity, etag, { operation: "delete" })),
    }), true, dramaContentResult);
  drama("restore_drama_content", "Read with include_deleted=true and use meta.write_etag. The parent trailer must be active.",
    dramaContentPrecondition, async ({ etag, ...identity }) => ({
      data: await unwrapDramaWrite(dramaWriter(env, identity.drama_trailer_id).changeContent(identity, etag, { operation: "restore" })),
    }), true, dramaContentResult);

  registerTool("connect", "get_connect_capabilities", "Discover this endpoint's tools, contracts, and integration guidance.",
    capabilityInput, async ({ domain }) => {
      if (endpoint.group && domain && domain !== endpoint.group) {
        throw new ApiError(400, "MCP_DOMAIN_MISMATCH", `This endpoint serves the ${endpoint.domain} catalog. Omit domain to discover it.`);
      }
      return {
        ...capabilityGuide(endpoint.group ?? domain),
        server: serverInfo,
        active_domain: endpoint.domain,
        max_tool_count: endpoint.group ? MAX_DOMAIN_TOOLS : null,
        registered_tool_count: catalog.length,
        ...(endpoint.domain === "people" && { people_contract: {
          storage: "Cloudflare D1", identity: "people_id", update_precondition: "meta.version",
        } }),
        ...(endpoint.domain === "music" && { music_contract: {
          storage: "Cloudflare D1", identity: "song_id", update_precondition: "meta.version",
        } }),
        tools: catalog.filter((tool) => endpoint.group || !domain || tool.domain === domain)
          .map(({ inputSchema, outputSchema, ...tool }) => ({
            ...tool,
            inputSchema: z.toJSONSchema(inputSchema, { io: "input" }),
            ...(outputSchema && { outputSchema: z.toJSONSchema(outputSchema) }),
          })),
      };
    });

  return server;
}

function contentUpdate(input: z.infer<typeof dramaContentUpdate>) {
  if (input.drama_content) return { operation: "replace" as const, content: input.drama_content };
  if (input.patch) return { operation: "update" as const, patch: input.patch };
  throw new Error("Validated Drama Contents update has no replacement or patch.");
}
