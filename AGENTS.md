# Chorn Planet Connect

## Repository and branches

- Run Git, tests, and Wrangler from `.system/connect`, the root of the independent `chornplanet/connect` repository.
- `main` is the only long-lived branch and the only source for production releases. Start short-lived task branches from current `main` and open pull requests back to `main`.
- Protect `main` by requiring pull requests and the `Connect checks` status check from `.github/workflows/CICD.yml`. Enable GitHub's **Automatically delete head branches** setting for merged PRs.
- After a PR is merged, fetch and prune `origin`. Confirm the PR merged into `main` and the local branch has no unpublished work. Switch to `main`, update it with `git pull --ff-only`, and delete the merged local branch with `git branch -d`. If that refuses after a squash or rebase merge, verify that all local changes landed before deleting that specific branch. Preserve branches with open PRs or unmerged work.

## Development and checks

- Use Node.js 24 to match CI, the pnpm version declared in `package.json`, and the Wrangler version resolved by `pnpm-lock.yaml`. Install with `pnpm install --frozen-lockfile`.
- Before merging, run `git diff --check`, `pnpm check`, `pnpm test`, and `pnpm build`. CI runs the pnpm checks on PRs into `main` and pushes to `main`; `pnpm build` performs a Wrangler dry run.
- Use `pnpm dev` for local HTTP checks. Put the local `API_TOKEN` in the ignored `.dev.vars` file. Keep real tokens out of Git, command arguments, and logs. Review registry fixtures before publishing them to the public repository.
- D1 is the only people registry. Write through REST or MCP to preserve record versions and the change log. Do not add a checked-in registry or JSON import path.
- Keep roles extensible: validate the slug format without enumerating role values.
- Songs reference `population.people_id`. Create and change songs through REST or MCP so D1 records each version in `song_change_log`.
- Drama Trailers reference existing Drama cast and catalog songs. Write through REST or MCP to keep cast order, versions, and `drama_trailer_change_log` consistent.

## AI integrations

- Applications use REST; AI integrations use MCP. Both must use the shared validation and services. D1 is the source of truth for People, Songs, and Drama Trailers; R2 is the source of truth for Drama Contents. Do not fall back to repository JSON.
- Start with `tools/list` on the active connection. Follow live input and output schemas and consult `get_connect_capabilities` for domain rules. Never invent endpoints, tool names, fields, types, enum values, identifiers, or defaults. Missing tools do not establish that REST or D1 lacks the capability.
- Verify existing records and entity relationships before writing. For Drama, check that cast members are active and `is_drama=true`, and that any selected song is active. Check for duplicates before create and fetch the current record version before updates. Re-read and review on a version conflict.
- Verify persisted data after a successful write and only then report completion. Report unsupported capabilities, missing input, or unsuccessful calls explicitly instead of submitting speculative data.

## Production

- Worker: `d1-sqlite`; D1 binding: `DB` (`chornplanet`); domain: `https://connect.chornplanet.com`.
- Obtain explicit approval for remote migrations, production data changes, and deployment. Check pending migrations, follow the migration procedure in `README.md`, and preserve the existing domain and Worker secrets.
- After deployment, check `/health`, confirm `/v1/people` rejects unauthenticated requests, and verify authenticated reads without altering production records.
