import { McpServer, requireScopes, type AuthInfo, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { errorPayload, isApiError } from "../lib/errors";
import { escapeLike, MAX_BODY_BYTES } from "../lib/http";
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
  checkDuplicatePerson,
  createPerson,
  getPerson,
  getStatistics,
  listPeople,
  PROJECT_FLAGS,
  searchPeople,
  updatePerson,
} from "../services/people.service";
import { READ_SCOPE, WRITE_SCOPE } from "./auth";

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
const duplicateInput = z.strictObject({
  people_id: peopleIdSchema.optional(),
  gendercide: gendercideSchema.optional(),
  th_info: thaiInfoSchema.pick({ nickname: true, firstname: true }),
  en_info: englishInfoSchema.pick({ nickname: true, firstname: true }),
});

function toolResult(data: object, isError = false): CallToolResult {
  const text = JSON.stringify(data);
  return { structuredContent: { ...data }, content: [{ type: "text", text }], isError };
}

export function peopleMcpServer(
  db: D1Database,
  credentials: { kind: "dot" } | { kind: "oauth"; auth: AuthInfo },
  era: "legacy" | "modern",
  requestId: string,
) {
  const server = new McpServer({ name: "chorn-planet-people", version: "1.0.0" }, {
    instructions: "Read current population data from D1. Before updating or assigning a person, fetch the record and use its meta.version. On VERSION_CONFLICT, fetch it again and review the change before retrying.",
  });

  function register<Input>(
    name: string,
    description: string,
    inputSchema: z.ZodType<Input>,
    execute: (input: Input) => Promise<object>,
    write = false,
  ) {
    if (write && credentials.kind === "dot") return;
    const scopes = write ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
    const securitySchemes = credentials.kind === "oauth" ? [{ type: "oauth2", scopes }] : undefined;

    server.registerTool(name, {
      description,
      inputSchema,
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
        console.error("People MCP tool failed.", { tool: name, request_id: requestId });
        return toolResult(errorPayload("INTERNAL_ERROR", "The request could not be completed.", requestId), true);
      }
    });
  }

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

  return server;
}
