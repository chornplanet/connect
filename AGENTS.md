# Chorn Planet Connect

## Repository and branches

- Run Git, tests, and Wrangler from `.system/connect`, the root of the independent `chornplanet/connect` repository.
- `main` is the only long-lived branch and the only source for production releases. Start short-lived task branches from current `main` and open pull requests back to `main`.
- Protect `main` by requiring pull requests and the `Connect checks` status check from `.github/workflows/CICD.yml`. Enable GitHub's **Automatically delete head branches** setting for merged PRs.
- After a PR is merged, fetch and prune `origin`. Confirm the PR merged into `main` and the local branch has no unpublished work. Switch to `main`, update it with `git pull --ff-only`, and delete the merged local branch with `git branch -d`. If that refuses after a squash or rebase merge, verify that all local changes landed before deleting that specific branch. Preserve branches with open PRs or unmerged work.

## Simply branch management

When asked to commit, merge to `main`, and clean the local branch:

1. Verify the changes and commit only the requested scope on the task branch.
2. Switch to local `main` and merge the task branch, preferring a fast-forward.
3. Verify the task commit is in `main`, then delete the merged local branch with
   `git branch -d <branch>`. If it is already merged, skip the commit and merge.

This is a local workflow. Publishing still follows the pull request process.
Pushing, deleting remote branches, and deploying require separate approval.

## Development and checks

- Use Node.js 24 to match CI, the pnpm version declared in `package.json`, and the Wrangler version resolved by `pnpm-lock.yaml`. Install with `pnpm install --frozen-lockfile`.
- Before merging, run `git diff --check`, `pnpm check`, `pnpm test`, and `pnpm build`. CI runs the pnpm checks on PRs into `main` and pushes to `main`; `pnpm build` performs a Wrangler dry run.
- Use `pnpm dev` for local HTTP checks. Put the local `API_TOKEN` in the ignored `.dev.vars` file. Keep real tokens out of Git, command arguments, and logs. Review registry fixtures before publishing them to the public repository.
- D1 is the only people registry. Write through REST or MCP to preserve record versions and the change log. Do not add a checked-in registry or JSON import path.
- Keep roles extensible: validate the slug format without enumerating role values.
- Songs reference `population.people_id`. Create and change songs through REST or MCP so D1 records each version in `song_change_log`.
- Drama Trailers reference existing Drama cast and catalog songs. Write through REST or MCP to keep cast order, versions, and `drama_trailer_change_log` consistent.
- Treat `story.txt` as a derived R2 object. Generate it through the per-trailer coordinator from the saved Thai `title`, `long_story`, `music_template`, and website hashtags (`tags` plus `tags_mandatory`). English writes are independent. Verify the template against D1 when a soundtrack is selected. Preserve `data_path`, keep legacy JSON readable, and upgrade it only through a reviewed ETag-guarded write. Check `story_text.status` before reporting the file as saved.
- Drama Pages (`/v1/drama`) use D1 for the registry and R2 for the page documents. Use REST for writes so `is_cdn` is true only for an active page with both verified, active Thai and English documents.

## AI integrations

- Applications use REST; AI integrations use MCP. Both must use the shared validation and services. D1 is the source of truth for People, Songs, and Drama Trailers; R2 is the source of truth for Drama Contents. Do not fall back to repository JSON.
- Start with `tools/list` on the active connection. Follow live input and output schemas and consult `get_connect_capabilities` for domain rules. Never invent endpoints, tool names, fields, types, enum values, identifiers, or defaults. Missing tools do not establish that REST or D1 lacks the capability.
- Verify existing records and entity relationships before writing. For Drama, check that cast members are active and `is_drama=true`, and that any selected song is active. Check for duplicates before create and fetch the current record version before updates. Re-read and review on a version conflict.
- Verify persisted data after a successful write and only then report completion. Report unsupported capabilities, missing input, or unsuccessful calls explicitly instead of submitting speculative data.

## Wondergate Architecture

Chorn Planet Wondergate is the canonical MCP product for AI and System
Intelligence (SI) integrations. Wondergate uses domain-based catalogs to reduce
tool context overhead, establish clear boundaries, and support expansion
without duplicating handlers.

- Canonical MCP endpoints live under `/wondergate/<catalog>`. There is no
  `/wondergate` aggregate endpoint, wildcard route, legacy alias, redirect, or
  catch-all MCP route. Register each endpoint explicitly.
- Target catalogs and tool ceilings, including `get_connect_capabilities`:
  People 10, Music 11, Drama 24, Drama Trailers 10, Drama Contents 10, and Content 19.
  Every endpoint may expose at most 28 registered tools, including capability
  discovery.
- Each endpoint has a distinct MCP server identity:
  `chorn-planet-wondergate-people`, `chorn-planet-wondergate-music`,
  `chorn-planet-wondergate-drama`, `chorn-planet-wondergate-drama-trailers`,
  `chorn-planet-wondergate-drama-contents`, and `chorn-planet-wondergate-content`.
  Never reuse a legacy identity.
- Define every tool once in the canonical registry with shared validation,
  execution, and services. Endpoint catalogs select from that registry; do not
  duplicate canonical tool handlers. Resolve cross-domain relationships through
  shared services and verified identifiers.
- Share one OAuth issuer and implementation across endpoints, but use each
  exact endpoint URL as its canonical OAuth resource. Bind access tokens and
  refresh grants to the exact resource with no implicit default or legacy-grant
  fallback. Wondergate endpoints use the dedicated Wondergate GitHub OAuth
  application (`WONDERGATE_GITHUB_CLIENT_ID` and
  `WONDERGATE_GITHUB_CLIENT_SECRET`) and callback
  `/wondergate/oauth/github/callback`; never fall back to legacy Connect
  credentials. Legacy Connect endpoints use the legacy GitHub OAuth application
  and `/oauth/github/callback` only during migration.
- Preserve existing REST API contracts, D1 and R2 data, identifiers, services,
  validation, soft-delete/restore, and publication behavior. Wondergate routing
  introduces no separate store; new domains use the same services and data as REST.
- Use REST for application-to-application communication and MCP for AI and SI
  integrations. D1 is the source of truth for structured master data. R2 is
  authoritative for designated content documents and media. Do not duplicate
  authoritative stores.
- Keep structured diagnostics lightweight and safe. Log request IDs, endpoint
  metadata, tool names, counts, statuses, sanitized resource URLs, and error
  codes only. Never log tokens, authorization codes, secrets, cookies, headers,
  payloads, or user data.
- Roll out Wondergate sequentially and change catalog visibility only after
  direct MCP verification and actual ChatGPT verification for the approved
  phase. Direct MCP tests never establish ChatGPT integration. Do not remove
  legacy `/mcp` endpoints, OAuth resources, secrets, or configuration until the
  approved cutover phase.

This is a permanent architectural decision, regardless of how OpenAI Support
Case #22946923 is resolved.

## Production

- Worker: `chornplanet-connect`; D1 binding: `DB` (`chornplanet`); domain: `https://connect.chornplanet.com`.
- Obtain explicit approval for remote migrations, production data changes, and deployment. Check pending migrations, follow the migration procedure in `README.md`, and preserve the existing domain and Worker secrets.
- For production Drama media, use only the batch endpoints on `https://connect.chornplanet.com`: `POST /v1/build_webp/start` to start processing eligible trailers and `POST /v1/build_webp/clean_images` to clean completed trailers. Do not append a trailer ID or run either operation through a command that calls the trailer-scoped endpoints. WSL runs the production media jobs; it does not send these requests to localhost.
- After deployment, check `/health`, confirm `/v1/people` rejects unauthenticated requests, and verify authenticated reads without altering production records.
