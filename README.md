# Chorn Planet People API

Cloudflare Worker and D1 store for the Chorn Planet population registry.

The Worker exposes a versioned REST API over the existing `population` data, keeps
`json/population.json` compatible exports, and records every mutation in an atomic
change log for cursor-based synchronization. D1 is the write source of truth. The
legacy JSON registry and import scripts remain available for bootstrap and review.

## Requirements

- Node.js 22+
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
pnpm dev
```

The Worker listens on `http://127.0.0.1:8787` by default. D1 state is stored under
`.wrangler/`, which is also ignored.

```sh
curl http://127.0.0.1:8787/health

curl -H "Authorization: Bearer $API_TOKEN" \
  http://127.0.0.1:8787/v1/people?limit=5
```

## Authentication

Every `/v1/*` endpoint requires:

```http
Authorization: Bearer <API_TOKEN>
```

`GET /health` is public. The Worker returns `401` with `WWW-Authenticate: Bearer`
when the token is missing or invalid. Secrets are read from the `API_TOKEN`
Worker secret/environment binding and are never returned in responses.

## MCP

Use Streamable HTTP at `https://connect.chornplanet.com/mcp`. The Worker supports the
current stateless protocol and `initialize` for older Streamable HTTP clients.
Each request carries one JSON-RPC message. There are no server-side sessions or
cached People records.

| Tool | Access | Notes |
| --- | --- | --- |
| `search_people` | Read | Thai/English name search. Use a short term; D1 limits escaped patterns to 50 bytes including wildcards. |
| `get_person` | Read | Look up `people_id`; returns `person` and `meta`, including the current version. |
| `list_people` | Read | Paginated list using the REST filters, with JSON booleans for flags. |
| `check_duplicate_person` | Read | Checks a proposed new record using both localized name pairs, optional `people_id`, and optional `gendercide`. Reports the first conflict; it does not reserve identifiers. |
| `get_available_people` | Read | Lists active people whose flag for the selected project is false. A person can be assigned to other projects. |
| `get_population_statistics` | Read | Current counts and age statistics. |
| `create_person` | Write | Accepts `{ person }` in the existing create format. D1 generates the numeric `id`. |
| `update_person` | Write | Accepts `{ people_id, version, patch }` using the existing patch format. |
| `assign_person_to_project` | Write | Accepts `{ people_id, project, version }`. Sets the selected `web`, `warrior`, `multiverse`, `style`, or `drama` flag. Other flags and `role` stay as stored. |

List tools default to five records and accept up to ten per call. Use
`meta.version` for update and assignment. On `VERSION_CONFLICT`, re-read the
person and review the newer state before retrying. Writes are recorded in the
same synchronization log as REST writes and are visible immediately to REST
and MCP readers.

### Client authentication

- **ChatGPT and Codex:** Select OAuth for the MCP URL and sign in through GitHub.
  The Worker issues and verifies its own resource-bound tokens using Workers
  OAuth Provider and `OAUTH_KV`. It supports authorization code with S256 PKCE,
  Client ID Metadata Documents (CIMD), and Dynamic Client Registration (DCR).
  Discovery is at `/.well-known/oauth-authorization-server` and
  `/.well-known/oauth-protected-resource/mcp`. The default is `people:read`.
  For a write-capable Codex connection, request
  `codex mcp login <name> --scopes people:read,people:write`; the GitHub account
  must also have write permission in the allowlist.
- **GetDot:** In the MCP Context Connector, set the same URL and configure
  `X-API-Key` using a dedicated secret provisioned as `MCP_DOT_READ_TOKEN`.
  Only the six read tools are advertised or callable with this credential.
  The REST `API_TOKEN` is separate and cannot authenticate to MCP.
- **Local use:** Set `MCP_RESOURCE_URL=http://127.0.0.1:8787/mcp` in the
  ignored `.dev.vars`. For local browser-based clients, add the exact trusted
  origin to `MCP_ALLOWED_ORIGINS` (a comma-separated list) if it sends an
  `Origin` header. Use development credentials in Inspector and only test
  mutations against isolated local D1. Use a separate GitHub OAuth App with the
  exact callback `http://127.0.0.1:8787/oauth/github/callback` and put its
  credentials and the test allowlist in `.dev.vars` for real local sign-in.
  Automated tests simulate GitHub. Production API keys belong in Worker
  Secrets and in the connector's private configuration, never in prompts or
  tool arguments.

#### Production OAuth setup

1. Register `Chorn Planet Connect` in GitHub with homepage
   `https://connect.chornplanet.com` and exact callback
   `https://connect.chornplanet.com/oauth/github/callback`. Leave wildcard matching
   and Device Flow off. Expiring GitHub access tokens are supported; the Worker
   uses the token only to look up the GitHub account ID.
2. After deployment approval, create a dedicated Workers KV namespace for
   `OAUTH_KV` and put its ID in `wrangler.jsonc`. Attach `connect.chornplanet.com`
   to `d1-sqlite`. Keep the previous domain until clients are verified on the
   new hostname and its removal is approved.
3. Set Workers Secrets `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and
   `MCP_GITHUB_ADMINS`. The allowlist is a JSON object keyed by numeric GitHub
   user IDs, with `"read"` or `"write"` as the value. For the approved production
   account use `{"177541703":"write"}`. Preserve `MCP_DOT_READ_TOKEN` and
   existing REST secrets. Stage secrets with the deployment version from a
   protected file or secure input.
4. Verify OAuth sign-in and read-only calls in ChatGPT and Codex, update GetDot
   to the new MCP URL, and check REST health and authenticated reads. Exercise
   successful writes only in local D1. The OAuth rollout needs no D1 migration.

## Data model

`population.json` field names, order, types, ids, `people_id`, and `gendercide`
are preserved.

| Field | Notes |
| --- | --- |
| `id` | Positive integer, canonical population number. Generated by D1; clients cannot supply it. |
| `people_id` | Globally unique lowercase slug. Generated from the English name when omitted, or supplied explicitly. Immutable. |
| `gendercide` | Globally unique legacy `w####`/`m####` value. Generated from the next sequence number when omitted. Immutable. |
| `age` | Optional non-negative integer. Omitted from responses when unknown. |
| `is_web`, `is_warrior`, `is_multiverse`, `is_style`, `is_drama` | Boolean project flags. |
| `role` | One of `warrior`, `monastic`, `lanna`, `thai-everyday-heroes`, `chorn-planet-heroes`, or `null`. |
| `th_info`, `en_info` | Localized objects: `nickname`, `firstname`, `gender`, `mean`, optional `personality`, optional `motivation`. |

Gender pairs must agree: `ผู้หญิง` → `Female`, `ผู้ชาย`/`ภิกษุ` → `Male`,
and `ภิกษุณี` → `Female`. A supplied `gendercide` must start with `w` for female
values and `m` for male values.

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
| `GET` | `/v1/people/statistics` | Active and total counts. |
| `GET` | `/v1/people/export` | Active population as a `population.json` attachment. |
| `GET` | `/v1/people/changes` | Pull changes after a cursor. |
| `POST` | `/v1/people/sync` | Apply idempotent changes and pull server changes. |
| `GET` | `/v1/people/{people_id}` | Single person. |
| `PATCH` | `/v1/people/{people_id}` | Partial update with version check. |
| `DELETE` | `/v1/people/{people_id}` | Soft delete with version check. |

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

`project` accepts `web`, `warrior`, `multiverse`, `style`, `drama`, or a role
value. `gender` accepts `male` or `female` (`Male`/`Female` are also accepted).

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

### Export compatibility

```sh
curl -H "Authorization: Bearer $API_TOKEN" \
  http://127.0.0.1:8787/v1/people/export \
  -o population.json
```

The export contains active rows ordered by `id`, uses two-space indentation, and
ends with a newline. It is byte-identical to the existing
`json/population.json` for the seeded population.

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

## Migrations

`migrations/0001_create_population.sql` creates the legacy table.
`migrations/0002_people_api.sql` adds versions, timestamps, soft deletes, unique
name indexes, the change log, and sync operation tracking. It also seeds one
`create` change per existing person so cursor `0` returns the full population.
`migrations/0003_people_name_keys.sql` adds the internal normalized keys,
partial unique indexes, and guards for activation. `pnpm db:migrate:local`
applies migrations and then audits, backfills, and activates the keys on local D1.

Local sequence for a database that already contains the imported population:

```sh
pnpm db:migrate:local
```

For an empty local database only (create the legacy table, import the JSON population, then
apply the API migration so it seeds the change log):

```sh
pnpm db:bootstrap:local
```

The import script is legacy bootstrap tooling; use it before activating name
keys. After the API is live, write through the API so name keys, record versions,
and change-log entries stay consistent.

Remote migrations, population writes, and deployment require explicit approval.
The cutover sequence for an approved target is:

1. Audit a fresh read-only snapshot before scheduling the cutover. Use the SQL
   from `node prepare_name_keys.ts snapshot-sql` with Wrangler D1 `execute
   --json --command`, and save the JSON privately (for example under
   `.wrangler/`). Run `node prepare_name_keys.ts prepare <snapshot.json>
   <cutover.sql>` to report collision groups by locale and record ID and
   generate SQL only if there are no collisions or invalid keys.
2. Pause population writes, including REST, MCP, sync, and direct imports.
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

Do not run `pnpm db:migrate:remote`, `pnpm db:import:remote`, or deploy from the
development checkout without explicit approval. Do not modify production data
during local verification.

## Checks

```sh
pnpm check   # Worker and Node TypeScript projects
pnpm test    # Vitest in workerd with local D1 and real migrations
pnpm build   # wrangler deploy --dry-run
```

Tests replay the production sequence: create the table, import the 269-row JSON
fixture, apply the migrations and activate normalized keys, then exercise auth,
MCP, CRUD, search, statistics, export, change feed, and sync. Storage is isolated
per test file.

## Legacy registry tooling

```sh
pnpm registry:check
pnpm registry:apply
pnpm import:generate
```

These scripts inspect or update `json/population.json` and generate idempotent
import SQL under `.wrangler/`. They do not call the API and are not part of the
runtime path.

Wrangler uses `tsconfig.bundle.json` to resolve runtime dependencies from this
project's pnpm installation, even when a parent directory contains a Yarn
Plug'n'Play manifest.
