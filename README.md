# Chorn Planet Connect

Cloudflare Worker for Chorn Planet People, Songs, Wondergate Content, Wondergate Zones, Drama Pages, Drama Trailers, and Drama Contents.

D1 is the source of truth for People, Songs, the Wondergate Content plan, Wondergate Zones, Drama Trailers, and the Drama Pages registry.
R2 is the source of truth for Drama Page and Drama Contents JSON. Applications
use REST and AI clients use domain-specific MCP endpoints under Chorn Planet
Wondergate (Phase 1) and, during migration, legacy Connect; all use the same
validation and services. People mutations feed cursor-based synchronization;
Songs and Drama Trailers keep their atomic audit history in D1.

## Requirements

- Node.js 24
- pnpm 10.34.6 (declared in `package.json`)
- Wrangler 4.173.1 (installed by `pnpm install`)

## Setup

```sh
pnpm install --frozen-lockfile
cp .dev.vars.example .dev.vars
# Replace API_TOKEN in .dev.vars with a long random secret.
pnpm check
pnpm test
```

`.dev.vars` is ignored by Git. Never commit real tokens.

## Local development

```sh
pnpm db:migrate:local
pnpm dev
```

The Worker listens on `http://127.0.0.1:8787` by default. Local D1 and R2 state is stored under
`.wrangler/`, which is also ignored. A fresh local database starts empty;
create people through REST or MCP.

```sh
curl http://127.0.0.1:8787/health

curl -H "Authorization: Bearer $API_TOKEN" \
  http://127.0.0.1:8787/v1/people?limit=5
```

## Authentication

Every `/v1/*` endpoint and Drama Trailer REST endpoint requires:

```http
Authorization: Bearer <API_TOKEN>
```

`GET /health` is public. The Worker returns `401` with `WWW-Authenticate: Bearer`
when the token is missing or invalid. Secrets are read from the `API_TOKEN`
Worker secret/environment binding and are never returned in responses.

## MCP

Chorn Planet Wondergate is the canonical MCP product for AI and System
Intelligence integrations. Use Streamable HTTP with the exact endpoint URL for
the integration's catalog. The same Worker serves every endpoint with shared
validation and business services.

| Connector | URL | OAuth tools | Read-only key tools |
| --- | --- | ---: | ---: |
| Chorn Planet Wondergate — People (Phase 1) | `https://connect.chornplanet.com/wondergate/people` | 2 | 2 |
| Chorn Planet Wondergate — Drama Trailers | `https://connect.chornplanet.com/wondergate/drama-trailers` | 10 | 6 |
| Chorn Planet Wondergate — Drama Contents | `https://connect.chornplanet.com/wondergate/drama-contents` | 10 | 6 |
| Chorn Planet Wondergate — Drama | `https://connect.chornplanet.com/wondergate/drama` | 24 | 16 |
| Chorn Planet Wondergate — Music | `https://connect.chornplanet.com/wondergate/music` | 11 | 7 |
| Chorn Planet Wondergate — Content | `https://connect.chornplanet.com/wondergate/content` | 19 | 8 |
| Chorn Planet Wondergate — Zones | `https://connect.chornplanet.com/wondergate/zones` | 13 | 5 |
| Chorn Planet People (legacy) | `https://connect.chornplanet.com/mcp/people` | 10 | 7 |
| Chorn Planet Music (legacy) | `https://connect.chornplanet.com/mcp/music` | 10 | 6 |
| Chorn Planet Drama (legacy) | `https://connect.chornplanet.com/mcp/drama` | 19 | 11 |
| Chorn Planet Connect — Legacy | `https://connect.chornplanet.com/mcp` | 37 | 22 |

Wondergate Phase 1 exposes only `get_person` and `get_connect_capabilities`
with the server identity `chorn-planet-wondergate-people` and Wondergate product
identity (`One Gate. Infinite Worlds.`). The Drama rollout proceeds from Drama
Trailers to Drama Contents to integrated Drama, with direct MCP and actual
ChatGPT verification before advancing. Music releases independently and
requires its own direct MCP and ChatGPT verification. Wondergate has no
`/wondergate` aggregate endpoint, wildcard route, alias, or redirect. Each
endpoint may register at most 28 tools including `get_connect_capabilities`;
target catalog counts are People 10, Music 11, Drama 24, Drama Trailers 10,
Drama Contents 10, Content 19, and Zones 13. The distinct server identities are
`chorn-planet-wondergate-people`, `chorn-planet-wondergate-music`,
`chorn-planet-wondergate-drama`, `chorn-planet-wondergate-drama-trailers`,
`chorn-planet-wondergate-drama-contents`, `chorn-planet-wondergate-content`,
and `chorn-planet-wondergate-zones`.

People manages the [People registry](#people-tools), Music manages the [Songs
catalog](#songs), and Drama manages present-world [Drama Trailers](#drama-trailers)
and [Drama Contents](#drama-contents). Every catalog includes
`get_connect_capabilities`. Future Story is a separate domain. Drama validates
cast and soundtrack references in D1 through shared services; publication
documents stay in R2. Integrated Drama combines both Drama tool sets with
three read-only [Drama Page tools](#drama-pages), `get_person`, and `get_song`.
The People and Songs lookups let callers verify cast and soundtrack references
on the same connection. Wondergate Music includes `get_person` to verify a song's artist.
[Wondergate Content](#wondergate-content) manages the weekly editorial plan.
[Wondergate Zones](#wondergate-zones) manages the Thai zone catalog and its
nested zone categories.

Dedicated endpoints have a permanent 28-tool limit, including discovery, to
reduce tool context overhead and keep unrelated operations out of integrations.
This is a Connect standard independent of OpenAI Support Case #22946923.
Prefer Wondergate endpoints for new ChatGPT, Codex, Dot, and System
Intelligence integrations. Legacy domain endpoints and the backward-compatible
`/mcp` aggregate remain temporarily available only during the approved
migration; `/mcp` is exempt from the limit. Wondergate removes the legacy MCP
configuration and endpoints only at the approved cutover. When a catalog
approaches its ceiling, review its responsibilities before expanding it.

### Discover tools and schemas

Call `tools/list` on the active connection before choosing a tool. It returns
the live catalog and authoritative `inputSchema` definitions. Drama tools also
advertise their success `outputSchema`; check `isError` before interpreting
`structuredContent` as a successful result. Runtime checks enforce
relationships and cross-field rules described in the schemas.

The Worker builds the endpoint's credential-specific registry from one
canonical set of definitions. The SDK serves `tools/list` and dispatches `tools/call` from that
registry. There is one unpaginated catalog response with `Cache-Control: no-store`.
Legacy clients use `initialize`; newer stateless clients use `server/discover`.
The server advertises `tools.listChanged: false` because it has no persistent
stream to send `notifications/tools/list_changed`.

Call `get_connect_capabilities` with `{}` for the current catalog and contracts.
Dedicated endpoints reject unrelated `domain` filters. The legacy aggregate
endpoint still supports filters such as `{"domain":"drama"}`; the Music tool
group's filter accepts `"music"` or `"songs"`. Capabilities report `product`,
`product_name`, `server`, `mcp_server_name`, `active_domain`,
`active_subdomain`, `canonical_resource`, `max_tool_count`,
`registered_tool_count`, versions, and whether the current credential
authorizes each listed tool. The count is for the full endpoint catalog under
that credential, before any optional legacy filter. The contract is generated
from the same Zod schemas used by the tools. MCP schema version follows the
server version (`3.0.0` in this release; REST contract behavior is unchanged).
D1 records use `meta.version`; Drama Contents uses `meta.write_etag`.
Applications can use [`openapi.yaml`](./openapi.yaml) for the REST contract.

Structured MCP and OAuth diagnostics are controlled by `MCP_DIAGNOSTICS`
(`on` in `wrangler.jsonc`; set `off` to disable). Enabled logs are JSON records
with request IDs, endpoint metadata, MCP methods, tool names, tool counts,
statuses, sanitized OAuth resource URLs, and error codes. They never contain
tokens, authorization codes, secrets, cookies, headers, payloads, or input
data.

The OAuth token needs `people:read` to list or call tools and `people:write` in addition
to execute writes. Read-scope OAuth clients can see write tools with their
step-up requirements, but calls are denied without the required scope. The
separate read-only `X-API-Key` catalogs omit writes.

#### Install in ChatGPT

Add a custom MCP connector for the exact endpoint URL above, select OAuth, and
complete GitHub authorization separately for each connector. Wondergate
endpoints use the dedicated Wondergate GitHub OAuth application; legacy
endpoints continue to use the legacy Connect application during migration. In
a new conversation, select the connector and try `get_connect_capabilities`
with `{}` and a read operation. For Wondergate People Phase 1, use `get_person`
with a verified `people_id`; for Wondergate Drama Trailers, use
`get_drama_trailer` with `{"drama_trailer_id":"after-the-rain"}`; for integrated
Drama, try `get_drama_page` with `{"drama_id":"the-world-of-drama"}` and
`get_bilingual_drama_content` with
`{"drama_trailer_id":"the-day-no-one-sees-us"}`. Direct MCP checks and actual
ChatGPT discovery/callability verification are separate rollout gates; do not
treat one as proof of the other.

#### Troubleshoot missing ChatGPT tools

1. Connect an independent Streamable HTTP client, such as
   [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector), to
   the exact endpoint URL using OAuth. Record the negotiated protocol, server
   name and version, tool count, and any `nextCursor` from `tools/list`.
   Compare the listed tools and schemas with `get_connect_capabilities` using
   `{}` on the same connection. Wondergate People Phase 1 must list exactly
   `get_person` and `get_connect_capabilities` with server
   `chorn-planet-wondergate-people` version `3.0.0`. Integrated Drama must list
   24 OAuth tools with server `chorn-planet-wondergate-drama`; check a page
   document and a bilingual content read. Legacy Drama must list 19 tools.
2. A 28-tool legacy catalog matches the release before Drama Contents. If the
   direct authenticated response has the expected count but ChatGPT differs,
   check the installed connector instance, workspace approval and tool
   toggles, and whether the workspace plugin uses
   [dynamic discovery or a shared tool list](https://learn.chatgpt.com/docs/enterprise/apps-and-connectors#manage-dynamic-tools).
   `get_connect_capabilities` can reflect a live server even when a connector's
   callable catalog is older.
3. In a managed workspace, use its connector or admin settings to check tool
   visibility. OpenAI Support (Case #22946923) confirmed those admin steps do
   not establish a tool-list reset for personal Plus. If direct MCP works but
   a tool is unavailable in ChatGPT, record the separate results and use the
   authenticated MCP client to retrieve the data. Avoid repeating refresh,
   reinstall, or reauthorization for the same check.
4. With `MCP_DIAGNOSTICS=on`, inspect Worker logs for the request ID from
   `mcp.request` and `oauth.request` records. Logs contain safe metadata only;
   never add tokens, codes, cookies, headers, or payloads to diagnostic output.
   A catalog response to an unidentified client does not establish that
   ChatGPT requested, imported, or exposed those tools. Verify visibility
   and a successful tool call in a fresh ChatGPT conversation separately.

### People tools

| Tool | Access | Notes |
| --- | --- | --- |
| `search_people` | Read | Thai/English name search. Use a short term; D1 limits escaped patterns to 50 bytes including wildcards. |
| `get_person` | Read | Look up `people_id`; returns `person` and `meta`, including the current version. |
| `list_people` | Read | Paginated list using the REST filters, with JSON booleans for flags. |
| `check_duplicate_person` | Read | Checks a proposed new record using both localized name pairs, optional `people_id`, and optional `gendercide`. Reports the first conflict; it does not reserve identifiers. |
| `get_available_people` | Read | Lists active people whose flag for the selected project is false. A person can be assigned to other projects. |
| `get_population_statistics` | Read | Current counts, including every role present in active records, and age statistics. |
| `create_person` | Write | Accepts `{ person }` in the existing create format. D1 generates the numeric `id`. |
| `update_person` | Write | Accepts `{ people_id, version, patch }` using the existing patch format. |
| `assign_person_to_project` | Write | Accepts `{ people_id, project, version }`. Sets the selected `web`, `warrior`, `multiverse`, `style`, or `drama` flag. Other flags and `role` stay as stored. |

List tools default to five records and accept up to ten per call. Use
`meta.version` for update and assignment. On `VERSION_CONFLICT`, re-read the
person and review the newer state before retrying. Writes are recorded in the
same synchronization log as REST writes and are visible immediately to REST
and MCP readers.

### Client authentication

- **ChatGPT and Codex:** Select OAuth for the exact MCP URL and sign in through
  GitHub. The Worker issues and verifies its own resource-bound tokens using
  Workers OAuth Provider and `OAUTH_KV`. It supports authorization code with
  S256 PKCE, Client ID Metadata Documents (CIMD), and Dynamic Client
  Registration (DCR). The issuer is shared at
  `/.well-known/oauth-authorization-server`. Each endpoint has its own
  protected-resource metadata, for example
  `/.well-known/oauth-protected-resource/wondergate/people`; legacy endpoints
  expose metadata under `/mcp/...` during migration. Pass the exact MCP URL as
  the OAuth `resource`. Authorization requests without a configured resource
  are rejected, and tokens and refresh grants are bound to the exact endpoint
  with no implicit default or legacy-grant fallback. Tokens cannot be reused
  for another endpoint.
  Wondergate endpoints use the dedicated Wondergate GitHub OAuth application;
  if its credentials are missing, sign-in fails closed without falling back to
  Connect credentials. Legacy endpoints use the legacy Connect application
  only during migration. Metadata advertises `people:read` and `people:write`.
  The default and minimum required scope is `people:read`. Read-only accounts
  should request only that scope. Writes require an approved account and a
  grant including both scopes. For a write-capable Codex connection, request
  `codex mcp login <name> --scopes people:read,people:write`; the GitHub account
  must also have write permission in the allowlist.
- **GetDot:** In the MCP Context Connector, set the exact endpoint URL and
  configure `X-API-Key` using a dedicated secret provisioned as
  `MCP_DOT_READ_TOKEN`. Only read tools are advertised or callable with this
  credential. The REST `API_TOKEN` is separate and cannot authenticate to MCP.
- **Local use:** Set `MCP_PUBLIC_ORIGIN=http://127.0.0.1:8787` in the ignored
  `.dev.vars` (the production origin is the default). Set `MCP_DIAGNOSTICS=off`
  to silence local structured logs. For local browser-based clients, add the
  exact trusted origin to `MCP_ALLOWED_ORIGINS` (a comma-separated list) if it
  sends an `Origin` header. Use development credentials in Inspector and only
  test mutations against isolated local D1. For real local sign-in use separate
  GitHub OAuth Apps: legacy Connect with callback
  `http://127.0.0.1:8787/oauth/github/callback` (`GITHUB_CLIENT_ID` and
  `GITHUB_CLIENT_SECRET`), and Wondergate with callback
  `http://127.0.0.1:8787/wondergate/oauth/github/callback`
  (`WONDERGATE_GITHUB_CLIENT_ID` and `WONDERGATE_GITHUB_CLIENT_SECRET`). Put
  their credentials and the test allowlist in `.dev.vars`. Automated tests
  simulate GitHub. Production API keys belong in Worker Secrets and in the
  connector's private configuration, never in prompts or tool arguments.

#### Production OAuth setup

1. Register the dedicated `Chorn Planet Wondergate` GitHub OAuth App with
   homepage `https://www.chornplanet.com/` and exact callback
   `https://connect.chornplanet.com/wondergate/oauth/github/callback`. Keep
   `Chorn Planet Connect` registered with exact callback
   `https://connect.chornplanet.com/oauth/github/callback` only while legacy
   endpoints remain. Leave wildcard matching and Device Flow off and enable
   expiring user tokens. The Worker uses the GitHub token only to look up the
   GitHub account ID.
2. After deployment approval, create a dedicated Workers KV namespace for
   `OAUTH_KV` and put its ID in `wrangler.jsonc`. Attach `connect.chornplanet.com`
   to `chornplanet-connect`. The `chornplanet-data-api` Worker calls the
   `DramaPublication` entrypoint through its `CONNECT_DRAMA` service binding.
3. Set Workers Secrets `WONDERGATE_GITHUB_CLIENT_ID`,
   `WONDERGATE_GITHUB_CLIENT_SECRET`, `GITHUB_CLIENT_ID`,
   `GITHUB_CLIENT_SECRET`, and `MCP_GITHUB_ADMINS`. The legacy pairs are
   required only while legacy `/mcp` endpoints remain; remove them at the
   approved cutover. The allowlist is a JSON object keyed by numeric GitHub
   user IDs, with `"read"` or `"write"` as the value. For the approved
   production account use `{"177541703":"write"}`. Preserve
   `MCP_DOT_READ_TOKEN` and existing REST secrets. Stage secrets with the
   deployment version from a protected file or secure input.
4. Verify OAuth sign-in and direct MCP reads first, then verify actual ChatGPT
   discovery and callability for the active phase. Update GetDot to the new MCP
   URL when its catalog is approved, and check REST health and authenticated
   reads. Exercise successful writes only in local D1. The Wondergate rollout
   needs no D1 migration; remove legacy endpoints, callback configuration, and
   secrets only in the approved cutover phase.

### Required AI integration rules

1. Discover the active MCP catalog before running operations.
2. Retrieve and follow the authoritative input and response contracts.
3. Use canonical names and data types.
4. Never invent endpoints, tools, fields, enums, identifiers, or defaults.
5. An absent tool does not establish that the corresponding REST or database capability is absent.
6. Verify existing records and related entities before a write.
7. Check for duplicates before creating a record.
8. Fetch the current `meta.version` before a versioned update.
9. Read back persisted data after a successful write.
10. Report missing information or unsupported capabilities explicitly; do not submit speculative payloads.
11. Claim completion only after a successful response from Connect and the required persisted-data verification.

## Data model

REST and MCP use the same canonical people record fields.

| Field | Notes |
| --- | --- |
| `id` | Positive integer, canonical population number. Generated by D1; clients cannot supply it. |
| `people_id` | Globally unique lowercase slug. Generated from the English name when omitted, or supplied explicitly. Immutable. |
| `gendercide` | Globally unique legacy `w####`/`m####` value. Generated from the next sequence number when omitted. Immutable. |
| `age` | Optional non-negative integer. Omitted from responses when unknown. |
| `is_web`, `is_warrior`, `is_multiverse`, `is_style`, `is_drama` | Boolean project flags. |
| `role` | Lowercase kebab-case slug, 1–100 characters, or `null`. Examples: `singer`, `musician`, `actor`, `backup-vocalist`. |
| `th_info`, `en_info` | Localized objects: `nickname`, `firstname`, `gender`, `mean`, optional `personality`, optional `motivation`. |

Gender pairs must agree: `ผู้หญิง` → `Female`, `ผู้ชาย`/`ภิกษุ` → `Male`,
and `ภิกษุณี` → `Female`. A supplied `gendercide` must start with `w` for female
values and `m` for male values.

REST and MCP trim surrounding whitespace from roles and accept lowercase ASCII
letters and digits separated by single hyphens. Assign a new role by creating or
updating a person. D1 stores the value directly; new roles require no code
change, migration, or redeployment. Set `role` to `null` to clear it.

Duplicate detection uses separate keys for active Thai and English full names
(`nickname + firstname`). The keys use NFC normalization, Unicode 17.0 full
default case folding, and trimmed Unicode whitespace collapsed to one space.
The stored display names and People JSON format are unchanged. Individual
nicknames and firstnames may repeat. Soft-deleted names can be reused;
`people_id` and `gendercide` remain unique across deleted rows.

## Versioning and errors

Each record has `meta.version`, `meta.created_at`, `meta.updated_at`, and
`meta.deleted_at`. `PATCH` and `DELETE` require a version using either:

```http
If-Match: "3"
```

or:

```text
?version=3
```

A missing version returns `428 PRECONDITION_REQUIRED`. A stale version returns
`409 VERSION_CONFLICT` with `details.current_version`. Successful mutations
return `ETag` and `X-Record-Version` headers.

Errors use a stable shape:

```json
{
  "error": {
    "code": "DUPLICATE_NAME",
    "message": "An active person with this full name already exists.",
    "details": { "field": "en_info", "people_id": "kaew-pawonrat" },
    "request_id": "0f1d..."
  }
}
```

Database errors and secrets are never exposed. Every response includes
`X-Request-Id` and `Cache-Control: no-store`.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness and D1 check (no auth). |
| `GET` | `/v1/people` | Paginated list with project, role, gender, flag, sort, and deleted filters. |
| `POST` | `/v1/people` | Create a person. |
| `GET` | `/v1/people/search` | Thai/English name search. |
| `GET` | `/v1/people/statistics` | Active and total counts, with `by_role` computed from active records (including `null` when present). |
| `GET` | `/v1/people/changes` | Pull changes after a cursor. |
| `POST` | `/v1/people/sync` | Apply idempotent changes and pull server changes. |
| `GET` | `/v1/people/{people_id}` | Single person. |
| `PATCH` | `/v1/people/{people_id}` | Partial update with version check. |
| `DELETE` | `/v1/people/{people_id}` | Soft delete with version check. |

People responses include `person.image`, a read-only `{ count, srcs }` object. Each URL in `srcs` can be used as a reference for the selected `people_id`; people without images return `{ "count": 0, "srcs": [] }`. The People Wondergate `get_person` tool returns the same field. Import images through Hub's `POST /v1/people/create`; Connect verifies the R2 object before adding the reference to the versioned person record.

When registering a Wonderverse character, `POST /v1/people` also accepts the `reference_image` query parameter, for example `/assets/wonderverse/desktop/welcome-to-the-floating-metropolis.webp`. Connect verifies the existing WebP in R2 and stores `https://assets.chornplanet.com/wonderverse/desktop/welcome-to-the-floating-metropolis.webp` in the initial person record and change log.

The full contract is in [`openapi.yaml`](./openapi.yaml).

### List and search

```sh
curl -H "Authorization: Bearer $API_TOKEN" \
  "http://127.0.0.1:8787/v1/people?project=web&gender=female&page=1&limit=20"

curl -H "Authorization: Bearer $API_TOKEN" \
  "http://127.0.0.1:8787/v1/people/search?q=Kaew&lang=en"

curl -H "Authorization: Bearer $API_TOKEN" \
  "http://127.0.0.1:8787/v1/people/search?q=%E0%B9%81%E0%B8%81%E0%B9%89%E0%B8%A7&lang=th"
```

Use `?role=singer` in REST or `{ "role": "singer" }` in `list_people` for an
exact role match. `project` first matches the flags `web`, `warrior`,
`multiverse`, `style`, and `drama`; otherwise it matches a role after trimming
and lowercasing the input. Valid slugs with no matches return an empty list.
Use `role=warrior` to match the role rather than the `warrior` project flag.
Search matches Thai and English names and returns the stored role.
`gender` accepts `male` or `female` (`Male`/`Female` are also accepted).

### Create

```sh
curl -X POST \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "is_web": true,
    "is_warrior": false,
    "is_multiverse": false,
    "role": null,
    "is_style": false,
    "is_drama": false,
    "th_info": {
      "nickname": "ใหม่",
      "firstname": "ใจดี",
      "gender": "ผู้หญิง",
      "mean": "ใจที่งดงาม"
    },
    "en_info": {
      "nickname": "Mai",
      "firstname": "Jaidee",
      "gender": "Female",
      "mean": "A beautiful heart"
    }
  }' \
  http://127.0.0.1:8787/v1/people
```

`people_id` and `gendercide` may be omitted and are generated. `id` is always
generated.

### Update and delete

```sh
curl -X PATCH \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -H 'If-Match: "1"' \
  -d '{"is_drama": true, "th_info": {"mean": "ความหมายใหม่"}}' \
  http://127.0.0.1:8787/v1/people/mai-jaidee

curl -X DELETE \
  -H "Authorization: Bearer $API_TOKEN" \
  -H 'If-Match: "2"' \
  http://127.0.0.1:8787/v1/people/mai-jaidee
```

Deletes are soft deletes. `GET` returns `404` by default; add
`?include_deleted=true` to read the deleted record and its `deleted_at`.

## Synchronization

`GET /v1/people/changes?cursor=0&limit=100` returns the latest change per person
after the cursor. Start at `0` to receive the complete population. Advance using
`cursor.next`; stop when `cursor.has_more` is false. Deleted people are included
with `meta.change_type = "delete"` and `meta.deleted_at` set.

`POST /v1/people/sync` accepts up to 50 operations:

```json
{
  "cursor": 0,
  "limit": 100,
  "changes": [
    {
      "operation_id": "client-2026-12-13-0001",
      "action": "upsert",
      "person": {
        "is_web": true,
        "is_warrior": false,
        "is_multiverse": false,
        "role": null,
        "is_style": false,
        "is_drama": false,
        "th_info": {
          "nickname": "ใหม่",
          "firstname": "ใจดี",
          "gender": "ผู้หญิง",
          "mean": "ใจที่งดงาม"
        },
        "en_info": {
          "nickname": "Mai",
          "firstname": "Jaidee",
          "gender": "Female",
          "mean": "A beautiful heart"
        }
      }
    },
    {
      "operation_id": "client-2026-12-13-0002",
      "action": "delete",
      "people_id": "mai-jaidee",
      "version": 1
    }
  ]
}
```

Each result reports `applied`, `conflict`, `not_found`, or `validation_error`.
Replaying an `operation_id` returns the original result with `replayed: true`
and does not apply the change again. A mutation and its change-log row commit in
the same D1 batch. Deleted people cannot be restored through sync.

## Songs

Migration `0004_songs.sql` adds `songs` and `song_change_log`. `songs` has an
auto-incrementing numeric `id`, an immutable unique `song_id`, and a required
`people_id` foreign key to `population.people_id`. Physical deletion of the
referenced artist is restricted. Soft-deleting a person leaves their existing
songs intact; creating, editing, or restoring a song requires an active artist.
When editing, clients may reassign a song to another active artist.

The table stores `genre`, `versions`, `mood`, and `rhythm` as JSON text with
SQLite shape checks. It also stores a normalized title key, record version, and
UTC `created_at`, `updated_at`, and `deleted_at` timestamps. Each write and its
audit entry commit in one D1 batch. The audit stores the operation, version,
before/after song snapshots, changed field names, and time. Song history does not
advance the People change feed.

### Song JSON Standard

Send the song object on create. D1 assigns the numeric ID. A create returns
`201`, `Location`, and the record below; get, update, delete, and restore use the
same record shape. Arrays and `rhythm` are native JSON values.

```json
{
  "data": {
    "song": {
      "song_id": "example-first-light",
      "people_id": "example-artist",
      "song_name": "แสงแรก — First Light",
      "language": "th",
      "genre": ["Thai Pop"],
      "versions": ["Warm Pop", "Modern Pop"],
      "format": "short-hook",
      "duration_seconds": 60,
      "theme": null,
      "mood": ["Hopeful"],
      "rhythm": { "tempo": "Moderate", "bpm": 96, "time_signature": "4/4" },
      "lyrics": "[Verse]\nแสงแรกของวัน\n\n[Chorus]\nA new day"
    },
    "meta": {
      "id": 1,
      "version": 1,
      "created_at": "2026-12-14T04:00:00.000Z",
      "updated_at": "2026-12-14T04:00:00.000Z",
      "deleted_at": null
    }
  }
}
```

`song_id` is a 3–120 character lowercase kebab-case slug. The route names
`search`, `statistics`, and `check-duplicate` are reserved. `language` is a
structurally valid language tag (e.g. `th`, `en`, `zh-Hant`), stored lowercase.
Duration must be a positive integer and BPM, when supplied, a positive number.
Music labels are extensible. Category arrays accept up to 50 nonblank strings
(each up to 100 characters); an empty array is accepted. `rhythm` is an object
and may contain extra JSON properties. Lyrics must be nonblank and may contain
up to 50,000 characters; Unicode, spaces, and line breaks are preserved. Duration
and rhythm may be production targets. Version entries are labels, not recordings.

Song IDs stay reserved after deletion. An artist may have only one active song
per title after Unicode NFC, case folding, and whitespace normalization.
Different artists may share a title; a deleted song may be restored only if its
artist is active and its title is still available for that artist.

### REST and MCP

All `/v1/songs` requests use `Authorization: Bearer $API_TOKEN`. MCP uses the
existing OAuth scopes (`people:read` and `people:write`) and read-only key.
Song write tools are unavailable to read-only clients. MCP lists and searches
default to five records and return up to ten per call.

| REST | MCP | Behavior |
| --- | --- | --- |
| `POST /v1/songs` | `create_song` | Create from the Song JSON; MCP accepts `{ song }`. |
| `GET /v1/songs/{song_id}` | `get_song` | Get by ID. Use `include_deleted=true` to retrieve a deleted song. |
| `GET /v1/songs` | `list_songs` | Paginate, filter, and sort. |
| `GET /v1/songs/search` | `search_songs` | `q` matches a song title or ID, artist ID, or Thai/English artist name. |
| `GET /v1/songs/check-duplicate` | `check_duplicate_song` | Check `song_id`, `people_id`, and `song_name`. Optional `exclude_song_id` ignores the current record when editing. |
| `PATCH /v1/songs/{song_id}` | `update_song` | Update only supplied fields; MCP accepts `{ song_id, version, patch }`. |
| `DELETE /v1/songs/{song_id}` | `delete_song` | Soft-delete; MCP accepts `{ song_id, version }`. |
| `POST /v1/songs/{song_id}/restore` | `restore_song` | Restore; MCP accepts `{ song_id, version }`. |
| `GET /v1/songs/statistics` | `get_song_statistics` | Calculate current statistics from D1. |

List filters: `people_id`, `language`, `genre`, `versions`, `format`, `mood`,
`min_duration`, `max_duration`, and `status=active|deleted|all`. Search accepts
the same status values. Array filters match an exact label; duration bounds are
inclusive. List uses `sort=id|song_id|song_name|duration_seconds|created_at|updated_at`
and `order=asc|desc`. REST `page` defaults to 1 and `limit` defaults to 20 (max
100). Lists return `{ data, pagination }`; search also returns `{ query: { q } }`.

```sh
curl -H "Authorization: Bearer $API_TOKEN" \
  'http://127.0.0.1:8787/v1/songs?people_id=tham-tham&language=th&min_duration=45'

curl -X PATCH -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' -H 'If-Match: "1"' \
  -d '{"mood":["Hopeful","Warm"]}' \
  'http://127.0.0.1:8787/v1/songs/example-first-light'
```

Updates, deletes, and restores require `If-Match` or a `version` query
parameter. Error envelopes match People. Invalid data or an inactive artist
returns `400`; unknown songs return `404`; duplicate ID/name and stale versions
return `409` (stale versions include `details.current_version`); missing
versions return `428`. Duplicate checks report conflicts without reserving
an ID or title.

Statistics report total, active, and deleted counts. Unique artists,
`version_entries`, category breakdowns, and duration min/max/average use active
songs. A song contributes once per distinct genre or mood; `version_entries`
counts every element in `versions`. Duration aggregates are `null` when there
are no active songs.

### Release and initial registration

Run `pnpm db:migrate:local` and verify locally first. For an approved production
release, record a D1 recovery bookmark, confirm the pending migration, apply
`0004_songs.sql` with `pnpm db:migrate:remote`, then deploy the verified `main`
Worker. This additive migration needs no People backfill. Verify authenticated
Songs and People reads, MCP discovery, and the expected unauthorized response.

Register the initial THAM song through REST after release. Confirm `tham-tham`
is active and look up `tham-yang-wai-pai-tor` with `include_deleted=true` first.
If the active record already matches the approved song, return its existing
`meta.id`. If it differs or is deleted, stop for review. Otherwise check for
duplicates, POST the approved payload once, read it back, and compare all
fields and statistics. If a concurrent create returns a duplicate conflict,
look up the requested ID again and only treat it as success if the active
record matches. Registration does not change the People record.

## Wondergate Content

D1 is the source of truth for the bilingual editorial categories,
subcategories, and recurring weekly schedule. Migration `0024_content_plan.sql`
seeds eight categories, six `entertainment` subcategories, and 21 weekly slots.
Migration `0025_drama_content_subcategories.sql` seeds 14 existing `life` and
`love` subcategories in fresh databases and leaves existing rows untouched.
The plan's launch baseline is 14 items per week and its initial target is 21.

Use `GET /v1/content` for the active plan and its weekly totals. If it returns
`RESULT_TOO_LARGE`, use the paginated resource lists below. Lists use `page`
and `limit` (default 25, maximum 100) and return `{ data, pagination }`.
Single records and the plan return `{ data }`.

| Collection | Item key | Filters |
| --- | --- | --- |
| `/v1/content/categories` | `/{content_id}` | `include_deleted` |
| `/v1/content/subcategories` | `/{content_id}/{sub_category_id}` | `content_id`, `include_deleted` |
| `/v1/content/schedule` | `/{day}/{time}` | `day`, `content_id` |

- Categories have immutable lowercase slugs, a `short` label, Thai and
  English `{ name, description }` fields, `sort_order`, and weekly counts.
  `begin_per_week` is the editorial launch baseline. `ratio` is the category's
  share of the active target total, rounded to one decimal percentage point
  (0 for a deleted category or a zero target total). `scheduled_per_week`
  counts actual slots independently.
- Subcategories have immutable slugs scoped to their `content_id`, an English
  `sub_category` label, `description_en`, `description_th`, and `sort_order`.
  Active English labels are unique within a category, ignoring ASCII case.
- Schedule keys use `mon` through `sun` and local 24-hour `HH:MM` in
  `Asia/Bangkok`. Responses include `day_en`, `day_th`, and `timezone`. Slots
  are ordered Monday first, then by time. The schedule does not publish content.

Use `POST` on a collection to create and `GET`, `PATCH`, or `DELETE` on an
item to read, update, or delete it. `PATCH`, `DELETE`, and `POST .../restore`
require the latest `If-Match` version or `version` query parameter. Read
soft-deleted categories or subcategories with `include_deleted=true` and
restore them at the corresponding item's `/restore` path. A category cannot
be deleted while it has active subcategories, assigned slots, or active
Drama Trailer references (`CONTENT_CATEGORY_IN_USE`). A subcategory referenced
by an active trailer cannot be deleted (`CONTENT_SUBCATEGORY_IN_USE`).
Subcategory and slot writes require an active parent category.
Schedule updates can reassign the category; to move a slot, delete it and
create another at the new weekday and time. Schedule deletes are permanent.

REST uses the existing Bearer API token. MCP uses `/wondergate/content` with
its exact OAuth resource and the existing Wondergate scopes. Use `tools/list`
and `get_connect_capabilities({ "domain": "content" })` to discover the
catalog. `get_content_plan` reads the same plan as REST. Read-only keys can
see the seven read tools and capability discovery; OAuth writes require both
`people:read` and `people:write`.

For approved rollout, verify the seed locally, record a D1 recovery bookmark,
apply the additive migration before deploying the Worker, then verify
authenticated REST reads, direct MCP discovery, and the ChatGPT connection.

## Wondergate Zones

D1 is the source of truth for Thai Wondergate Zones and their categories;
repository JSON is not read at runtime. The checked-in `json/zone.th.json` is
the refactored seed template. Migration `0032_zones.sql` seeds 39 zones
(`zones.id` 1–39) and 195 zone categories (`zone_categories.id` 1–195) in
ascending zone and item order. The legacy `zone_no` field and string IDs were
removed; Thai values are stored directly in `zone_name`, `name`, `mood`, and
`reference`, while `critical` and `scenes` remain JSON.

Use `/v1/zones` or `/v1/zones/th`; both paths return and mutate the same Thai
catalog. Thai is the default language, and `/v1/zones/en` and its descendants
do not exist yet. Lists use `page` and `limit` (default 25, maximum 100) and
return `{ data, pagination }`. Single records return `{ data }`.

| Collection | Item key | Filters |
| --- | --- | --- |
| `/v1/zones` (alias `/v1/zones/th`) | `/{zone_id}` | `zone_group`, `include_deleted` |
| `/v1/zones/categories` (alias `/v1/zones/th/categories`) | `/categories/{zone_category_id}` | `zone_id`, `include_deleted` |

- Zone fields are `zone_name`, `zone_group`, and `recommended_outfits`.
  `zones.id` is an immutable auto-increment integer. Zone responses include
  nested `items` containing their zone categories, ordered by numeric ID.
- Zone categories have immutable numeric IDs, immutable `zone_id`,
  `name`, `recommended_outfits`, `critical` (`{ "tiktok_shorts": string }`),
  non-empty `scenes` array, `mood`, and `reference`. A category can be created
  or restored only while its parent zone is active (`INVALID_ZONE`).

Use `POST` on a collection to create and `GET`, `PATCH`, or `DELETE` on an item
to read, update, or delete it. `PATCH`, `DELETE`, and `POST .../restore` require
the latest `If-Match` version or `version` query parameter. Both tables use
soft deletes. Read deleted records with `include_deleted=true` and restore
them at the item's `/restore` path; restoring an active record returns
`ZONE_NOT_DELETED` or `ZONE_CATEGORY_NOT_DELETED`. A zone cannot be deleted
while it has active categories (`ZONE_IN_USE`). Deleted zone responses include
their deleted categories; category writes require an active parent zone.

REST uses the existing Bearer API token. MCP uses `/wondergate/zones` with the
server identity `chorn-planet-wondergate-zones`, its exact OAuth resource, and
the existing Wondergate `people:read` / `people:write` scopes. Use `tools/list`
and `get_connect_capabilities({ "domain": "zones" })` to discover the catalog:
`list_zones`, `get_zone`, `list_zone_categories`, `get_zone_category`,
`create_zone`, `update_zone`, `delete_zone`, `restore_zone`,
`create_zone_category`, `update_zone_category`, `delete_zone_category`,
`restore_zone_category`, and `get_connect_capabilities` (13 tools total).
Read-only keys see the four read tools plus capability discovery.

For approved rollout, verify the seed locally, record a D1 recovery bookmark,
apply the additive migration before deploying the Worker, then verify
authenticated REST reads and writes, direct MCP discovery, and the ChatGPT
connection.

## Drama Trailers

Drama Trailers record present-world fictional stories inspired by real issues.
Keep factual reporting under `original_news_source`, and fictional content
under `inspiration`, `plot`, and `storyboard`. The API validates structure;
editorial verification of the source and approval to publish remain separate.

### Storage and contract

Migration `0005_drama_trailers.sql` adds:

| Table | Contents |
| --- | --- |
| `drama_trailers` | D1 numeric `id`, unique immutable `drama_trailer_id`, Thai and English titles, `year`, `month`, Content Plan `content_id` and `sub_category_id`, nullable `publish_plan_date`, inspiration, plot, concluding remarks, production status, readiness and publication flags, record version and UTC timestamps. Stores `original_news_source`, `genre`, `storyboard`, and `soundtrack` as checked JSON text. |
| `drama_trailer_people` | Ordered cast. Foreign keys to the trailer and `population.people_id`; both cast IDs and positions are unique per trailer. Physical deletion of referenced records is restricted. |
| `drama_trailer_change_log` | Per-version create, update, delete, and restore history, including before/after snapshots and changed fields. Written in the same D1 transaction as the trailer and cast. |

Cast `people_id` is returned as an ordered string array built from
`drama_trailer_people`. Each ID must refer to an active person with
`is_drama=true` when the trailer is created, edited, or restored. The selected
`soundtrack.song_id` references the existing Songs catalog via a foreign key
derived from the soundtrack JSON. It must be active when set; a draft without
a selected song can use `song_id: null`. An unavailable cast member or song
keeps its historical link. An active trailer can be edited to replace an
ineligible reference, and a deleted trailer can be restored once its existing
references are eligible again. Deleting the trailer remains possible. Trailer operations do not
change People or Songs or advance the People change feed.

Migration `0006_drama_trailer_lead_character_role.sql` adds
`lead_character_role` as checked JSON. `people_id[0]` identifies the lead;
the field describes that character's role or occupation in this story and
is independent of Population `role`. Send `{"th":"ไรเดอร์ส่งอาหาร","en":"Food Delivery Rider"}`:
both values are trimmed, nonblank strings of up to 200 characters.

Migration `0019_drama_trailer_parent_ep.sql` adds immutable `parent_id` and
read-only `ep`; `0020_drama_trailer_self_parent_episodes.sql` converts roots
to self-parented trailers and renumbers existing children per parent. Existing
trailers are roots with `parent_id` equal to their own `drama_trailer_id` and
`ep: 1`. On create, omit `parent_id`, send `null`, or send the new trailer's
own ID to create a root trailer; any other `parent_id` must reference an
existing, non-deleted Drama Trailer. Root trailers receive `ep: 1`. A child
receives the highest `ep` among its parent trailer and all trailers sharing
that parent's ID (including soft-deleted trailers) plus 1, so the first child
of a root receives `ep: 2`. `parent_id` and `ep` cannot be changed by PATCH or
MCP update, and clients cannot supply `ep`.

For a manual D1 correction after migration `0022`, an operator can move an
active trailer with no children to an active parent using the next episode
number. The same statement must set both fields. Verify the two trailer
records and existing episodes first; for example, if episode 2 is still next:

```sql
UPDATE drama_trailers
SET parent_id = 'the-heart-shaped-cookie', ep = 2
WHERE id = 31 AND drama_trailer_id = 'no-rush-to-love';
```

The database increments the record version and adds an audit entry. Existing
audit snapshots are preserved. Moves that would require renumbering descendants
or use an incorrect episode number are rejected.

Send the trailer object directly on REST create, omitting `id`, `ep`, and `meta`.
Single-record REST and MCP responses use `{ data: { drama_trailer, meta } }`,
with the assigned numeric `id` inside `drama_trailer` and `version`,
`created_at`, `updated_at`, and `deleted_at` inside `meta`. The production
reference JSON is in [`tests/fixtures/after-the-rain.json`](./tests/fixtures/after-the-rain.json);
its `id: null` placeholder is omitted in create requests. Nested JSON is
returned as native objects and arrays.

- IDs are lowercase kebab-case, including after soft deletion. `search`,
  `statistics`, and `check-duplicate` are reserved. Year is an integer from
  1–9999, month is 1–12.
- `original_news_source`: `publisher`, `news_summary`, HTTP(S) `link`,
  `published_date` and nullable `event_date` (`YYYY-MM-DD`), and a two-letter
  uppercase `country_code`. Do not infer the event date from the publication date.
- `storyboard`: one or more `{ image_number, scenes_events, mood }` objects,
  numbered sequentially from 1 in array order. Use 8–10 for production as a
  guideline. `genre` is an array of labels.
- `soundtrack`: `song_id`, `music_version`, `selection_reason`, and an array
  `matching_lyrics` of `{ section, image_numbers, lyrics }`. Scene references
  must exist. Without a selected song, send an empty `matching_lyrics` array;
  `music_version` and `selection_reason` can be `null`. Use the Songs API for
  song titles, artist metadata, and canonical lyrics.
- `status`: `draft`, `planned`, `in-production`, `produced`, `published`, or
  `archived`. Changing status does not publish the trailer.

Creates require `drama_trailer_id`, `title_th`, `title_en`, `year`, `month`,
`original_news_source`, `people_id`, `lead_character_role`, `content_id`, `sub_category_id`, `genre`,
`inspiration`, `plot`, `storyboard`, `concluding_remarks`, `soundtrack`, and
`status`; `parent_id` is optional and creates a self-parented root when omitted,
`null`, or equal to the new trailer's ID. Use matching active Content Plan IDs
on create, patch, and restore. A PATCH can omit either ID if the resulting pair
is valid. Responses include `category` (the category's `short` label) and
`sub_category` (the subcategory label). Create and PATCH reject these label fields.
An inactive or unknown category returns `400 INVALID_CONTENT_CATEGORY`; an
inactive, unknown, or mismatched subcategory returns `400 INVALID_CONTENT_SUBCATEGORY`.

`publish_plan_date` is the planned publication day (`YYYY-MM-DD`) and is
always returned. Omit it or send `null`
on create for an unplanned trailer. On PATCH, send a date to set it, `null` to
clear it, or omit it to preserve it. Multiple trailers may share a date.
Setting it does not publish a trailer or reserve a weekly Content Plan slot.
Read `is_published` to see whether Connect confirmed inclusion in
`drama/overview.json`. The flag is read-only and clears on readiness loss.

`tagline_th`, `tagline_en`, and trailer `duration` are unsupported;
a song's `duration_seconds` does not describe the trailer. Derive
`scene_count` from `storyboard.length`.

Migration `0026_drama_trailer_content_taxonomy.sql` replaces legacy taxonomy
columns using the verified mapping and aborts if any existing row is unmapped.
It preserves historical search keys and leaves publication dates null. For an
approved release, take a D1 recovery bookmark and coordinate applying `0025`
then `0026` with deploying the compatible Worker: the old Worker uses the
removed columns. Verify row counts, foreign keys, and authenticated reads
after the cutover.

Migration `0027_remove_drama_trailer_publication_flags.sql` drops the three
channel flags and their indexes. REST and MCP reject those fields in writes
and filters, and trailer statistics no longer include channel counts. Existing
audit entries and trailer dates were preserved. For an approved rollout,
take a private D1 export and a Time Travel bookmark, then deploy the compatible
Worker from `main` before applying `0027`: the new Worker works with either
schema, while the previous Worker needs the old columns. Verify authenticated
REST and MCP reads, the schedule view, and foreign keys after the migration.

Migration `0028_drama_trailer_publish_plan_date.sql` initialized the plan date
from the previous date field, including for soft-deleted trailers. See the
[media readiness rollout](#media-readiness-rollout) for the follow-up migrations.

### REST and MCP

REST paths below are relative to `/v1/drama/trailers`; `/v1/drama_trailers`
and `/api/drama/trailers` serve the same contract. MCP exposes the trailer
tools through `/wondergate/drama-trailers`, `/wondergate/drama`, and legacy `/mcp/drama` during
migration, using the existing `people:read` / `people:write` scopes.

| REST | MCP | Behavior |
| --- | --- | --- |
| `GET /` | `list_drama_trailers` | Paginate, filter, and sort. |
| `GET /search` | `search_drama_trailers` | Search and apply list filters. |
| `GET /statistics` | `get_drama_trailer_statistics` | Totals and active-record breakdowns. |
| `GET /{drama_trailer_id}` | `get_drama_trailer` | Read one record; `include_deleted=true` includes a deleted record. |
| `POST /check-duplicate` | `check_duplicate_drama_trailer` | Accepts `{ drama_trailer_id }`; includes deleted IDs, does not reserve the ID. |
| `POST /` | `create_drama_trailer` | Create; MCP accepts `{ drama_trailer }`. |
| `PATCH /{drama_trailer_id}` | `update_drama_trailer` | Change supplied fields; MCP accepts `{ drama_trailer_id, version, patch }`. |
| `DELETE /{drama_trailer_id}` | `delete_drama_trailer` | Soft-delete; MCP accepts `{ drama_trailer_id, version }`. |
| `POST /{drama_trailer_id}/restore` | `restore_drama_trailer` | Restore; MCP accepts `{ drama_trailer_id, version }`. |

List and search accept `year`, `month`, `content_id`, `sub_category_id`, `genre`,
`people_id`, `status`, and `include_deleted`. REST accepts `true` or `false`
for `include_deleted`; MCP uses a boolean. Sort with `sort=id|drama_trailer_id|title_th|title_en|year|month|created_at|updated_at`
and `order=asc|desc`. Responses use `{ data, pagination }`; search also echoes
`query.q`. `q` matches normalized substrings in the Thai and English titles,
ID, taxonomy IDs and labels, preserved legacy taxonomy terms, news summary,
inspiration, and plot. REST pages
default to 20 (max 100), MCP to 5 (max 10).

For schedule planning, list or search by exact `publish_plan_date` or set
inclusive `publish_plan_date_from` and/or `publish_plan_date_to` bounds.
Date filters combine with other filters and exclude unplanned trailers.
The start date cannot be later than the end date. With
`sort=publish_plan_date`, unplanned trailers appear last in either direction.

Statistics report `total`, `active`, `deleted`, and active-only breakdowns
`by_year`, `by_month` (calendar month across years), `by_category`,
`by_sub_category`, and `by_status`. The taxonomy breakdowns include their
labels and canonical IDs, including the parent `content_id` for subcategories.

Fetch the record before updating, deleting, or restoring. Pass `If-Match`
or `?version=` to REST and `version` to MCP. PATCH replaces any supplied
nested object or array as a whole. A patch may omit `lead_character_role`;
when supplied it must contain both translations. Review the role when changing
the first cast member. Missing versions return
`428 PRECONDITION_REQUIRED`; stale versions return `409 VERSION_CONFLICT` with
`details.current_version`. Re-read and review before retrying. Ineligible cast
or unavailable songs return `400 INVALID_DRAMA_CAST` or `400 INVALID_SONG`.
A missing, deleted, or self-referencing parent returns
`400 INVALID_PARENT_TRAILER`. A missing role or invalid translation is a validation error; the D1
required-role guard reports `400 INVALID_LEAD_CHARACTER_ROLE`.
Duplicate IDs return `409 DUPLICATE_DRAMA_TRAILER_ID`; restoring an already
active trailer returns `409 DRAMA_TRAILER_NOT_DELETED`.

**Create through MCP:** Start with `get_connect_capabilities` using
`{"domain":"drama"}`. Call `get_drama_trailer` with `include_deleted: true`
and `check_duplicate_drama_trailer` with the proposed canonical ID. A
missing record and `duplicate: false` allow a create attempt; they do not
reserve the ID. Check each cast member with `get_person` and any soundtrack
with `get_song`. Pass the complete approved record as `{ "drama_trailer": … }`
to `create_drama_trailer`, omitting `id` and `meta`. The
[`after-the-rain` fixture](./tests/fixtures/after-the-rain.json) shows a
complete example once `id: null` is removed; that ID is already registered
in production. Use the fixture only with isolated test D1. After a successful
create, read back the record and compare the intended values.

**Update through MCP:** Read the record and verify any changed cast or
soundtrack references. For example, if an isolated test record with ID
`after-the-rain` has `meta.version: 1`, `update_drama_trailer` can accept
`{"drama_trailer_id":"after-the-rain","version":1,"patch":{"publish_plan_date":"2026-11-10"}}`.
Use the current version and approved plan date in real calls. If a
conflict occurs, fetch and review the current record before retrying.
After success, read back the new version and confirm the updated fields.
The same validation runs on REST and MCP writes; there is no dry-run tool.

```sh
curl -H "Authorization: Bearer $API_TOKEN" \
  'http://127.0.0.1:8787/v1/drama/trailers?year=2026&status=published'

curl -X PATCH -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' -H 'If-Match: "1"' \
  -d '{"status":"produced"}' \
  'http://127.0.0.1:8787/v1/drama/trailers/example-trailer'
```

### Migration and reference registration

Run `pnpm db:migrate:local` and `pnpm test` first. For an approved production
release, pause Drama writes, take a private D1 export and a Time Travel
bookmark, and confirm `0006` is the only pending migration. Apply it with
`pnpm db:migrate:remote` before deploying the verified `main` Worker. The
migration matches existing IDs and first cast members against the reviewed
roles below. It aborts if any row is unmatched and preserves metadata and
historical change-log snapshots. The old Worker cannot create trailers once
the migration has applied.

| Drama Trailer ID | Thai | English |
| --- | --- | --- |
| `after-the-rain` | เจ้าของร้านอาหาร | Restaurant Owner |
| `every-step-still-matters` | อดีตเกษตรกร | Former Farmer |
| `for-the-one-who-waits` | แม่ค้าขายอาหาร | Food Vendor |
| `the-day-no-one-sees-us` | ผู้สำเร็จการศึกษาใหม่ที่กำลังหางาน | Recent Graduate Seeking Work |

Before resuming writes, verify authenticated REST and MCP reads and discovery,
check the ordered cast against the backup, and confirm no
migrations are pending.

To register the reference after the migration, verify the existing active
Drama cast `phak-phakathon`, `min-minthida` and active song
`tham-yang-wai-pai-tor`, then run with `API_TOKEN` set:

```sh
node scripts/register-drama-trailer.mjs tests/fixtures/after-the-rain.json
```

The command defaults to local Connect. An explicitly approved production
registration can pass `https://connect.chornplanet.com` as the second argument.
It checks for an existing record including deleted ones, creates via REST if
absent, and verifies the exact payload and assigned ID. Repeating it with the
same payload reuses the ID. If a record differs or is deleted, it stops for
review. The fixture is not a runtime data source.

## Drama Contents

Drama Contents replaces the `web.drama.th`, `short.drama.th`, and
`pinned.drama.th` authoring templates. Each active Drama Trailer can have one
immutable `(drama_trailer_id, language)` identity per exact lowercase `th` or `en`.
Connect uses D1 for trailer, cast, and soundtrack master data. It provides no
automatic translation or language fallback.

### Storage and configuration

Set `R2_DATA_BUCKET` in the ignored `.env` or deployment environment to the
existing private data bucket in the Connect account. `pnpm run deploy` validates
the name and builds Wrangler's `DRAMA_CONTENT_BUCKET` binding from it.
`pnpm dev` uses local emulation; tests use an isolated bucket.
Keep the Drama Contents prefix excluded from the existing read gateway and keep
direct bucket access private. Clients need only the existing REST or MCP credentials.

Keys have the form `drama/life-story-{year + 543}/{drama_trailer_id}/{language}.json`
using the trailer's registered Gregorian year. For example,
`drama/life-story-2569/the-day-no-one-sees-us/th.json`. Migration `0009`
adds `drama_trailers.data_path`, a generated JSON field. Migration `0010`
adds `story`; migration `0011` adds `image` and `video` in the same directory.
The paths include a leading `/` and are calculated for existing and new trailers.
Omit `data_path` and `is_cdn_data` in create and update requests. Apply `0011`
before deploying the Worker that uses all five paths.
Trailer year changes are rejected while either language object exists, including
a soft-deleted object. A per-trailer Durable Object serializes these operations
with content writes; it stores no publication data. When releasing `2.1.0` on a
database that has completed the R2 cutover, apply `0009` before deploying the Worker.

### JSON and hashtags

The eleven fields below are required for new documents and full replacements
and serialized in this order as two-space
UTF-8 JSON (`application/json; charset=utf-8`). Extra fields are rejected.
Quote and pinned comment are limited to 2,000 characters, long story to 50,000,
short story to 20,000, and serialized JSON to 512 KiB. Text, line breaks, and
Unicode are preserved. Render prose with context-appropriate escaping and tags
separately.

| Field | Role |
| --- | --- |
| `drama_trailer_id`, `language` | Immutable trailer ID and exact payload language (`th` or `en`). |
| `title` | Localized story title, up to 300 characters. Use one line without brand suffix, emoji, soundtrack, or hashtags. |
| `quote` | Standalone quotation for publication. |
| `long_story` | Complete narrative with its dialogue and paragraph breaks. `story` is unsupported. |
| `short_story` | Concise narrative for YouTube Shorts, TikTok, and other short-form channels. |
| `music_template` | The same Thai-first bilingual title and soundtrack block in both languages. |
| `pinned_comment` | Standalone pinned comment for publication. |
| `tags`, `tags_short`, `tags_mandatory` | Long-form, short-form, and common brand hashtags, respectively. |

Connect adds four read-only fields to the stored document: `cast` (localized
names in trailer cast order), `soundtrack` (catalog song and artist credit, or
`null` when no song is selected), `category`, and `sub_category` (the trailer's
joined Content Plan labels). Omit them from write requests. They reflect the
source records when the document is created, replaced, or edited. Existing
R2 documents keep their stored values until rewritten.

Keep the title, music block, pinned comment, and hashtags out of both narratives.
`music_template` is a single JSON string with LF line breaks and no final
newline, in this format:

```text
🎬 {Thai title}
{English title}

🎵 {song name} — {artist nickname}
```

The localized `title` must match its template line. With a selected soundtrack,
both title lines must match the registered trailer, and the credit must use
the active catalog song name and the artist’s English nickname (Thai fallback).
For a trailer without a selected soundtrack, Connect validates format and
title consistency; verify the credits before submission.

Thai example for `POST /v1/drama/contents/th` (requires its matching trailer and soundtrack):

```json
{
  "drama_trailer_id": "every-step-still-matters",
  "language": "th",
  "title": "ทุกก้าวยังมีความหมาย",
  "quote": "ยังมีความหวังเสมอ ❤️",
  "long_story": "กานต์ธรรู้สึกว่าทางกลับบ้านช่างไกลเหลือเกิน\n\nพลอยไพลินจึงชวนเขาค่อย ๆ เดินไปด้วยกัน",
  "short_story": "ไม่ต้องเดินให้เร็ว แค่ค่อย ๆ ก้าวไปด้วยกันก็พอ 🤍",
  "music_template": "🎬 ทุกก้าวยังมีความหมาย\nEvery Step Still Matters\n\n🎵 ยังไหว...ไปต่อ — THAM",
  "pinned_comment": "คุณจะเริ่มใหม่อย่างไร?",
  "tags": ["#กำลังใจ", "#เริ่มต้นใหม่", "#THAM"],
  "tags_short": ["#กำลังใจ", "#เริ่มต้นใหม่", "#เรื่องเล่า", "#หนังสั้น"],
  "tags_mandatory": ["#ChornPlanetDrama"]
}
```

Hashtags start with `#`, contain a letter or number, and have no whitespace.
Each input array is limited to 50 tags, each at most 100 characters.
`tags_mandatory` must include `#ChornPlanetDrama`. With a soundtrack,
`tags` must contain a hashtag matching either registered artist
nickname (case-insensitive, ignoring nickname whitespace). Website tags are
`unique(tags + tags_mandatory)`; YouTube Shorts and TikTok use
`unique(tags_short + tags_mandatory)`, which must contain exactly five tags.
First occurrence wins in both sets; stored arrays retain their original
order and duplicates. Tags are never appended to the narrative.

### REST and MCP

REST requires `Authorization: Bearer <API_TOKEN>` and uses the paths below
relative to `/v1/drama/contents`. MCP discovery is available under
`get_connect_capabilities` with `{"domain":"drama"}` on the active Drama catalog
(`/wondergate/drama-contents`, `/wondergate/drama`, or legacy `/mcp/drama` during migration).
MCP uses `people:read` for reads, plus `people:write`
for writes. The read-only key can call read tools. The existing People, Songs,
and Trailer tools retain their contracts. REST/OpenAPI, the MCP server, and the
capability schema are `3.0.0`; REST contract behavior is unchanged from
`2.5.0`. Creation clients must supply `title` and `music_template`.

| REST | MCP |
| --- | --- |
| `POST /` or `POST /{language}` | `create_drama_content` |
| `GET /` | `list_drama_contents` |
| `GET /statistics` | `get_drama_content_statistics` |
| `POST /check-duplicate` | `check_duplicate_drama_content` |
| `GET /{drama_trailer_id}` | `get_bilingual_drama_content` |
| `GET /{drama_trailer_id}/{language}` | `get_drama_content` |
| `PUT` or `PATCH /{drama_trailer_id}/{language}` | `update_drama_content` |
| `DELETE /{drama_trailer_id}/{language}` | `delete_drama_content` |
| `POST /{drama_trailer_id}/{language}/restore` | `restore_drama_content` |

`POST /v1/drama/drama_contents/th` and `/en` are create aliases. The route
language must match the document. Add `?validate_only=true` to a create route
to validate a payload and resolve the key without creating or reserving it.
`check-duplicate` accepts `{ "drama_trailer_id": "...", "language": "th" }`
and includes deleted records. On `DUPLICATE_DRAMA_CONTENT`, read with
`include_deleted=true` and review whether it should be restored.

English example for `POST /v1/drama/contents/en`. For MCP
create, wrap the Thai or English document in `{ "drama_content": … }`.

```json
{
  "drama_trailer_id": "every-step-still-matters",
  "language": "en",
  "title": "Every Step Still Matters",
  "quote": "“There is still hope.”",
  "long_story": "The walk home felt too far for Kanthon.\n\nPloypailin asked him to take it one step at a time with her.",
  "short_story": "There is no need to hurry. We can take the next step together. 🤍",
  "music_template": "🎬 ทุกก้าวยังมีความหมาย\nEvery Step Still Matters\n\n🎵 ยังไหว...ไปต่อ — THAM",
  "pinned_comment": "What would you do? 🤍",
  "tags": ["#NewBeginnings", "#THAM"],
  "tags_short": ["#EveryStepStillMatters", "#NewBeginnings", "#Shorts", "#Encouragement"],
  "tags_mandatory": ["#ChornPlanetDrama"]
}
```

CREATE returns `201` with `Location` and `ETag`. Single-document operations
return `{ data: { drama_content, meta, publication_tags } }`. `meta` contains
the actual R2 `object_key`, `etag`, `size_bytes`, and `uploaded_at`, plus
`write_etag`, `deleted_at`, and `parent_deleted_at`. The Connect `ETag` header
and `meta.write_etag` combine the R2 ETag and upload revision so the
precondition changes even when document bytes stay the same. Responses with
this header set `Cache-Control: no-store, no-transform` to preserve the
strong validator through the edge.

Send that exact quoted value as REST `If-Match` or MCP `etag` for updates,
deletes, and restores. Numeric `?version=`, `X-Record-Version`, and D1-assigned
IDs no longer apply to Drama Contents. PUT replaces the full document and
requires both identity fields to match the path. PATCH merges editable fields
and replaces supplied arrays. MCP update accepts either `drama_content` or
`patch`. A missing precondition returns `428`; `409 ETAG_CONFLICT` requires
reading and reviewing the latest state before retrying. After a failed write
verification, read back before making any further changes.

Delete marks R2 metadata and reserves the same identity. Use
`include_deleted=true` to read the deleted document and acquire its current
write ETag before restoring it. Parent soft deletion hides both documents
from active reads. An active parent is required for create, update and
restore; deletion remains available for a hidden child.

Bilingual GET returns `availability.th`, `availability.en`, `documents.th`,
`documents.en`, and `complete`. Only two valid, active documents are
complete. It also returns `assets.image` and `assets.video` with their R2
keys and availability, plus `is_cdn_data` for the five-object set.

### Derived media manifests and readiness

Migration `0014` adds the read-only `is_asset_image` and `is_asset_video`
booleans to trailer records. They default to `false`. Set `R2_ASSET_BUCKET`
alongside `R2_DATA_BUCKET` for local development and deployment. After the
parent project's asset preparation, call authenticated
`POST /v1/drama/trailers/{drama_trailer_id}/asset-readiness`.
Connect reads both manifests from the data bucket and verifies the WebP and
Open Graph variants and the intro MP4 independently in the asset bucket.
Each result reports its own status and unavailable paths. Hub checks original
PNGs on the local mount; those files are excluded from R2 asset readiness.
GET and list return the last verified flags; they do not scan R2. A replaced
manifest or soft-deleted trailer clears the relevant readiness flags without
incrementing the editorial version. `is_cdn_data` still measures JSON and
derived-object availability independently.

An active content write generates `image.json` and `video.json` alongside the
language documents. The image manifest describes a square image, a desktop
image with an Open Graph variant, and ten vertical images. The video manifest
describes the short intro. Their paths are based on the trailer's Buddhist
Era year and ID. These are metadata files; no PNG, WebP, or MP4 is created.

Writes report `is_cdn_data` and, on active writes, `assets.image` and
`assets.video` (`generated`, `not_modified`, or `failed`). The trailer's
read-only `is_cdn_data` defaults to false and becomes true after Connect verifies
both active enriched language documents, Thai `story.txt`, and both media
manifests. A soft deletion clears readiness; restore rechecks it. This flag
does not change the trailer's editorial version. A failed derived write
does not undo the saved language document; retry with a fresh write ETag.
Use Connect for writes and deletions so it can keep D1 readiness in sync.

List accepts `drama_trailer_id`, `language`, `include_deleted`, `page`, `limit`,
`sort=drama_trailer_id|language|uploaded_at`, and `order=asc|desc`, and returns
`{ data, pagination }`. REST defaults to 20 (max 100); MCP defaults to 5
(max 10). List and statistics use bounded R2 metadata scans joined to D1
trailer data; list downloads only the requested page. If the scan limit is
reached, list by trailer. Statistics measure coverage of active trailers from
object metadata and do not revalidate every JSON body. Full-text search is
retired: REST `/search` returns `410`, and MCP no longer advertises it.

### Derived `story.txt`

Connect stores the following objects in the same private `R2_DATA_BUCKET`:

```text
drama/life-story-{trailer.year + 543}/{drama_trailer_id}/th.json
drama/life-story-{trailer.year + 543}/{drama_trailer_id}/en.json
drama/life-story-{trailer.year + 543}/{drama_trailer_id}/story.txt
```

`story.txt` is generated as soon as canonical Thai content is saved.
English content is independent and its writes leave the story object alone.
The file uses UTF-8 without a BOM, LF
line endings, `Content-Type: text/plain; charset=utf-8`, and
`Content-Language: th`. It has a final LF:

```text
title:
{th.title}

story:

{th.long_story}

{th.music_template}

tags:
{Thai website hashtags separated by single spaces}
```

Connect uses the template string once, preserving internal narrative
paragraph breaks and normalizing line endings for the text file. Hashtags
are the first occurrence of each entry in Thai `tags` followed by
`tags_mandatory`. Quote, short story, pinned comment, and `tags_short`
are excluded.

The per-trailer write coordinator synchronizes the file on Thai create,
update, delete and restore, and on trailer delete and restore. It removes
the file when Thai content or the trailer is deleted. Trailer writes keep
their existing response; story failures are logged. After a title, song or
artist edit, update the stored Thai title and template as appropriate to
refresh the file.

Thai write responses include `data.story_text`; English writes, GET, list and validation-only
responses omit it. HTTP `201` or `200` confirms the
language JSON write; check the separate story result:

| `story_text.status` | Meaning |
| --- | --- |
| `generated` | The file was written and read back. `etag` and `size_bytes` describe the verified R2 object. |
| `not_modified` | The existing file already matches the expected bytes and metadata. |
| `pending` | The Thai document or trailer is inactive; `missing` identifies `th` or `trailer`. |
| `failed` | The JSON write succeeded, but the file could not be synchronized. `error` contains a code and message. An earlier copy may still exist. |
| `migration_required` | Thai content is legacy and needs a reviewed upgrade before it can generate the file. |

`object_key` identifies the derived object when its path can be resolved.
For `failed`, review the current JSON and retry a `PUT` with that document
and its latest `meta.write_etag`. A duplicate `POST` still returns `409`.
Replaying `PUT` with the same document and a fresh validator writes the same
story bytes without replacing an identical story object.

Local example (set `API_TOKEN` securely and use canonical JSON files):

```sh
base=http://127.0.0.1:8787/v1/drama/contents
curl --fail-with-body -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' --data-binary @th.json "$base/th"
curl --fail-with-body -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' --data-binary @en.json "$base/en"
# Retry after reading and reviewing the current document and its quoted ETag.
curl --fail-with-body -X PUT -H "Authorization: Bearer $API_TOKEN" \
  -H "If-Match: $WRITE_ETAG" -H 'Content-Type: application/json' \
  --data-binary @th.json "$base/$DRAMA_TRAILER_ID/th"
```

### Migration, registration, and legacy cutover

Legacy R2 objects missing `title` and `music_template` remain readable with their original
text and allow delete and restore. `PATCH` without both fields on a legacy
object returns `409 DRAMA_CONTENT_MIGRATION_REQUIRED`. An ETag-guarded
canonical `PUT` or a complete upgrade patch can add the fields and move
embedded publication blocks out of the narratives. If you get
`VALIDATION_ERROR`, review its field paths: use `long_story` (never `story`),
provide both fields, move the publication block to `music_template`, and
verify the trailer titles and soundtrack credit. Matching artist hashtags
belong in `tags`.

Use `scripts/migrate-drama-content.mjs` to dry-run explicitly selected
trailers through REST. Update existing canonical documents through the same
tool to add missing derived fields and manifests. Review the proposed values, removed footer text and
narrative lengths before an authorized `--apply`. The tool skips deleted
records, does not invent metadata, and stops work on a document when it
encounters ambiguous content or a write conflict. It applies Thai first
using the current strong write ETag and verifies each successful replacement.

```sh
node scripts/migrate-drama-content.mjs --trailer the-day-no-one-sees-us
# After review, use the same command with --apply on the approved origin.
```

Before an approved production backfill, capture a D1 Time Travel bookmark,
export D1, and back up the affected R2 objects privately. Apply `0011`, deploy
the read-compatible Worker, and verify legacy reads before applying the
reviewed dry run. Verify both languages and the three derived objects per
trailer after applying. Use an enrichment-compatible Worker for recovery;
earlier versions reject the four new fields.

For historical D1-to-R2 cutovers:

Run `pnpm db:migrate:local` and the checks below. For the authorized R2 cutover,
check both legacy D1 tables, take a private export and Time Travel bookmark,
and verify the data gateway excludes the Drama Contents prefix. Deploy
verified `main` with `pnpm run deploy`, which provisions the write coordinator.
Verify authenticated REST and MCP behavior before applying `0008` with
`pnpm db:migrate:remote`. Confirm no migrations are pending. The migration
refuses to drop a nonempty table. If legacy data exists, stop: back up and
validate its parent relationships, convert the publication JSON, preserve
deletion state, and verify every R2 copy and the archived audit history
before scheduling a reviewed removal. Avoid concurrent legacy writes during
cutover. After `0008`, recover by fixing the R2-backed release forward; an old
D1-backed Worker cannot serve Drama Contents with the tables removed.

Pass both approved JSON files to the reference script with `API_TOKEN`
securely set:

```sh
node scripts/register-drama-content.mjs /path/to/th.json /path/to/en.json
```

The script defaults to local Connect. For approved production registration
pass `https://connect.chornplanet.com` as the third argument. The script
preflights both documents and reads any existing objects before creating
either language. It reports verified identical documents, stops on any
difference or failed write, compares every field after creation, and reports
each JSON key and ETag plus the story status returned by new writes. A run
that only finds existing JSON does not regenerate `story.txt`. The parent
site's legacy reader and published files remain in place until a separately
verified site cutover.

## Drama media workflow

Send the production batch requests to `https://connect.chornplanet.com` with
the Connect API bearer and no body:

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/build_webp/start` | Hub checks local base PNGs and uploads missing WebP/Open Graph variants and the intro MP4. Connect verifies image and video readiness independently. When both and `is_cdn_data` are ready, Connect regenerates the Drama overview, synchronizes publication, and cleans R2 base PNGs. Hub then runs local cleanup. |
| `POST /v1/build_webp/clean_images` | Hub cleans verified leftovers for completed trailers. Connect then completes any remaining R2 base PNG cleanup. No encoding or upload is requested. |
| `GET /v1/build_webp/jobs/<trailer-slug>` | Shows `status`, the current `hub_phase`, and `detail` on failure. `completed` means the whole job succeeded, including local cleanup. Media readiness and publication can become true earlier. |

POST responses summarize accepted work, including `pending_upload` and
`pending_cleanup`. If media is ready before bilingual content, finish the
content and repeat the batch (`FINALIZATION_PENDING_CONTENT` on the Hub job).
Repeating `clean_images` after a standalone cleanup
succeeds returns `completed_cleanup` without starting a new job. Use
`?force=true` to clean again if new local leftovers were added. Repeat the
same POST after fixing a failed job. Connect retries unacknowledged
dispatches each minute; Hub retries unacknowledged
callbacks from its SQLite state. If Hub reports `LOCAL_MOUNT_UNAVAILABLE`,
restore the WSL mount and retry. If local cleanup reports a failure, compare
the retained local files with their corresponding R2 objects before retrying.

### Local integration

Follow the [Hub README](https://github.com/chornplanet/hub#develop-in-wsl) for
the disposable media root and `.env`. In Connect, set `HUB_URL=http://127.0.0.1:8787`
in `.dev.vars` and match the two Hub bearer values. Run:

```sh
pnpm db:migrate:local
LOCAL_R2_S3=1 pnpm dev --port 8788 --test-scheduled
```

Register a fixture trailer and its Thai content at `http://127.0.0.1:8788`,
then call the same media endpoints on that local Connect instance. The
existing trailer-scoped POST variants remain available for targeted testing.

### Production cutover

After explicit approval, deploy and verify the Access-protected Hub first.
Pause media submissions, let the legacy WSL runner finish active jobs, and
stop it before enabling Hub. Review pending D1 migrations, record a recovery
bookmark, and apply the approved migrations including `0023`. Deploy checked
Connect `main` using the usual Worker deployment procedure. Configure:

- `HUB_URL=https://hub.chornplanet.com`
- `HUB_JOB_TOKEN` and `HUB_CALLBACK_TOKEN`, matching the two distinct Hub values
- `HUB_ACCESS_CLIENT_ID` and `HUB_ACCESS_CLIENT_SECRET` from the Hub Access policy

Set the tokens through the Worker secrets store. Stage and review the Worker
version before switching production traffic. Verify Connect health and auth,
run the approved media batch, and follow the per-trailer jobs until complete.
Spot-check manifest markers, uploaded asset types, readiness, the Drama
overview, and verified local cleanup. Run standalone cleanup again to verify
the completed job is safe to repeat.

The polling routes are retained for cutover rollback. For rollback, pause
new jobs and drain Hub work where possible before removing `HUB_URL` or
rolling back the Worker. Resume the legacy runner from its previous checkout
only after Hub is stopped. Migration `0023` is additive and can stay applied.

### Media readiness rollout

1. For an approved release, pause Drama writes and media submissions. Drain
   running jobs and callbacks, record the current `overview.json` membership,
   and take a private D1 export and Time Travel bookmark. Confirm `0029` is
   the only pending migration for this release. It adds `is_published` and
   resets old local base PNG flags for independent verification by Hub.
2. Apply `0029`, deploy the checked Connect Worker from `main`, then deploy
   the matching Hub from `main`. Verify health and authenticated REST and
   Wondergate discovery before resuming media work. Connect accepts the older
   Hub callback format during the cutover.
3. Run the approved production batch `POST /v1/build_webp/start?reconcile=true`
   to recheck active trailers, including those with existing R2 media. Wait
   for Hub callbacks and review job details. Regenerate the overview through
   `POST /v1/drama/overview` to finish the publication backfill, including if
   there are no jobs to publish. Compare the resulting membership with the
   recorded overview and verify D1 flags, planned dates, and representative
   public Drama pages before proceeding.
4. Apply `0030` in a follow-up release after reconciliation passes. Confirm it
   is the only pending migration and take a new recovery bookmark first. This
   removes the legacy date and generation marker columns while preserving
   historical audit entries. Rolling back to a Worker version predating the
   cutover also requires restoring schema compatibility.

## Drama Pages

`/v1/drama` manages localized landing-page documents. Apply migrations `0012`
and `0013` before deploying the Worker. D1 holds the registry with an
auto-incrementing `id`, an immutable `drama_id`, and generated `data_path` values
such as `/drama/the-world-of-drama/en.json`. The JSON documents live in the
private `R2_DATA_BUCKET`, at keys like `drama/the-world-of-drama/en.json`
without a leading slash. Use REST with the usual bearer token for page writes
and overview regeneration. Integrated Wondergate Drama exposes these reads:

| MCP tool | Example arguments | Returns |
| --- | --- | --- |
| `list_drama_pages` | `{"is_cdn":true,"limit":5}` | Paginated registry records; flags use JSON booleans. |
| `get_drama_page` | `{"drama_id":"the-world-of-drama"}` | Registry record with language paths and CDN readiness. |
| `get_drama_page_document` | `{"drama_id":"the-world-of-drama","language":"th"}` | The exact stored Thai or English document and R2 metadata, with no fallback. |

Annual IDs such as `life-story-2569` and `life-story-2570` use the same API.
Their documents sit at `drama/{drama_id}/{language}.json`, alongside trailer
directories under the same year (for example,
`drama/life-story-2569/{drama_trailer_id}/th.json`).

| Method and path (relative to `/v1/drama`) | Behavior |
| --- | --- |
| `POST /` | Register `{ "drama_id": "the-world-of-drama" }`; returns `201` and the registry version. |
| `GET /` | List registry records; accepts `page`, `limit`, `sort=id\|drama_id\|created_at\|updated_at`, `order=asc\|desc`, `is_cdn`, and `include_deleted`. |
| `GET /{drama_id}` | Read the registry record (`data.drama`) and version (`data.meta.version`). |
| `DELETE /{drama_id}` | Soft-delete the registry record, hiding its documents without changing them. |
| `POST /{drama_id}/restore` | Restore the registry record and recheck both documents. |
| `POST /{drama_id}/{language}` | Create one document for an active registry record. Returns `201`; a duplicate, including a soft-deleted document, returns `409`. |
| `GET /{drama_id}/{language}` | Read the stored JSON (`data.document`) and its current write ETag (`data.meta.write_etag`). |
| `PUT` or `PATCH /{drama_id}/{language}` | Replace the complete document, or update supplied top-level fields. Supplied nested objects and arrays replace their previous values. |
| `DELETE /{drama_id}/{language}` | Mark the document deleted in R2 metadata, retaining its bytes and identity. |
| `POST /{drama_id}/{language}/restore` | Restore the document for an active registry record. |

Registry delete and restore require the current version in `If-Match` or
`?version=`. The registry ID and paths cannot be edited. Document updates,
deletes, and restores require the exact quoted `If-Match` from a document
response. Both item GETs support `include_deleted=true`. A hidden document
can still be deleted with its current write ETag. Documents accept exact `en`
or `th`, immutable payload identities matching the URL, and the strict
metadata and hero shape in [OpenAPI](./openapi.yaml).

`is_cdn` defaults to `false` and becomes `true` after Connect verifies both
active language documents for an active page. Deletes clear it and restores
recheck it. Document writes return the flag as `data.is_cdn`. Readiness does
not change the registry version. Use Connect for writes so it can keep this
flag current. If a write returns a readiness error, read back the document
and registry before retrying. A duplicate POST can recheck readiness without
overwriting the object; edits should use the current ETag.

After applying local migrations and starting `pnpm dev`, the requested
English and Thai payloads can be submitted from this repository:

```sh
base=http://127.0.0.1:8787/v1/drama
curl --fail-with-body -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"drama_id":"the-world-of-drama"}' "$base"
for language in en th; do
  curl --fail-with-body -H "Authorization: Bearer $API_TOKEN" \
    -H 'Content-Type: application/json' \
    --data-binary "@tests/fixtures/drama-page-the-world-of-drama.$language.json" \
    "$base/the-world-of-drama/$language"
done
curl --fail-with-body -H "Authorization: Bearer $API_TOKEN" "$base/the-world-of-drama"
```

## People migrations

`migrations/0001_create_population.sql` creates the legacy table.
`migrations/0002_people_api.sql` adds versions, timestamps, soft deletes, unique
name indexes, the change log, and sync operation tracking. It also seeds one
`create` change per existing person so cursor `0` returns the full population.
`migrations/0003_people_name_keys.sql` adds the internal normalized keys,
partial unique indexes, and guards for activation. `pnpm db:migrate:local`
applies migrations and then audits, backfills, and activates the keys on local D1.

`migrations/0031_population_image.sql` adds the People reference image field
with an empty default for existing rows. Apply it before deploying a Worker
that serves the new field. It needs no name-key cutover or image backfill.

Write through REST or MCP so name keys, record versions, and change-log entries
stay consistent.

Remote migrations, population writes, and deployment require explicit approval.
The cutover sequence for an approved target is:

1. Audit a fresh read-only snapshot before scheduling the cutover. Use the SQL
   from `node prepare_name_keys.ts snapshot-sql` with Wrangler D1 `execute
   --json --command`, and save the JSON privately (for example under
   `.wrangler/`). Run `node prepare_name_keys.ts prepare <snapshot.json>
   <cutover.sql>` to report collision groups by locale and record ID and
   generate SQL only if there are no collisions or invalid keys.
2. Pause population writes through REST (including sync) and MCP.
   Record the target's D1 recovery point, apply the additive migration, and
   regenerate cutover SQL from a fresh snapshot. Resolve any reported records
   explicitly before proceeding; the tool never merges or deletes them.
3. Apply the cutover file as one transactional D1 import (Wrangler D1
   `execute --file`), or execute its statements in one D1 `batch()`. Do not run
   the statements individually. The cutover verifies that the snapshot still
   matches, fills the keys, and switches from the old indexes. It does not
   change population versions, timestamps, or the change log.
4. Verify all rows were backfilled, activate the compatible Worker at 100%,
   and verify the endpoint before resuming writes. Keep writes paused on a
   failed cutover. Rolling back to the old Worker alone after activation is
   insufficient: database guards reject legacy writes with missing or stale keys.

Do not run `pnpm db:migrate:remote` or deploy from the development checkout
without explicit approval. Do not modify production data during local verification.

## Drama reads through the data gateway

The parent site keeps using `CHORN_DATA_URL=https://data.chornplanet.com`
with its existing `x-api-key` header. This repository also manages the
`chornplanet-data-api` gateway in `wrangler.data-gateway.jsonc`. Requests for
annual Drama JSON are forwarded through the `CONNECT_DRAMA` service binding
to Connect's `DramaPublication` entrypoint. It serves annual and active
trailer JSON listed in R2's `drama/overview.json` and excludes soft-deleted
objects. Other JSON paths retain the existing gateway behavior.

For an approved release, deploy Connect first with `pnpm run deploy`, then
deploy the gateway from the same verified `main` checkout:

```sh
pnpm exec wrangler deploy --config wrangler.data-gateway.jsonc --keep-vars
```

Keep the gateway's existing `CONTENT_API_KEY` secret. Verify that authenticated
reads return both annual language documents and a trailer's JSON manifests
through `data.chornplanet.com`. Verify that a request without a key gets
`401`, an unlisted trailer gets `404`, and an unrelated JSON path still works.

## Checks

```sh
pnpm check   # Worker and Node TypeScript projects
pnpm test    # Vitest in workerd with local D1, real migrations, and isolated R2
pnpm build   # Wrangler dry run for Connect and the data gateway
```

Tests seed the original schema with synthetic people, apply the remaining
migrations and activate normalized keys, then exercise auth, MCP, CRUD, search,
statistics, the change feed, and sync. Storage is isolated per test file.
Drama Contents tests cover the removal migration, configured bucket, exact
Unicode read-back, bilingual availability, ETag conflicts, lifecycle, and
shared REST/MCP operations. Story tests cover both submission orders,
formatted-story normalization, concurrent writes, exact R2 bytes and
metadata, lifecycle synchronization, and retry after a partial failure.

The `2.0.0` release passed TypeScript checks, all 124 tests, the local
migration and HTTP checks, and the Worker dry-run build. In production on
2026-12-14, both legacy tables were empty and `0008` removed them after the
R2 Worker was verified. Both approved language documents for
`the-day-no-one-sees-us` matched the authorized REST read-back and the
downloaded R2 bytes. Production OAuth discovery and anonymous rejection
passed; authenticated MCP tools were exercised locally.

`json/multiverse.people.th.json` is a retained archive of Multiverse character
metadata. The Worker does not read it.

Wrangler uses `tsconfig.bundle.json` to resolve runtime dependencies from this
project's pnpm installation, even when a parent directory contains a Yarn
Plug'n'Play manifest.

# MCP Inspector

Launch MCP Inspector directly, targeting your Wondergate endpoint:

```sh
npx -y @modelcontextprotocol/inspector@latest --server-url "https://connect.chornplanet.com/wondergate/drama" --transport http
```
