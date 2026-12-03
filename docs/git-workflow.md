# Git collaboration and reviews (Assessment 10)

## Branches and protection (`main`)

Apply the ruleset in [`github-ruleset.json`](github-ruleset.json) (GitHub → Settings → Rules → Rulesets → Import):
pull request required; **1 approval from a code owner, plus a second non-author approval for money / stock / access /
schema changes** (enforced by the `Money / stock / access review` workflow); stale approvals dismissed on push; last
push must be approved; conversations resolved; required checks (CI jobs, commitlint, review gate); linear history;
no force pushes or deletion.

Branch naming: `feat/<scope>-<topic>`, `fix/…`, `docs/…`, `chore/…`, `hotfix/…` (from a release tag). Branches are
short-lived and merged with `--no-ff` (merge commits keep the PR boundary visible in history).

## Pull requests

[`pull_request_template.md`](../.github/pull_request_template.md) asks for: what/why + linked issue, type, a
**money, stock and access impact** section (conditional stock update + ledger kept, integer paise, refunds capped and
idempotent, race/duplicate tests added, second reviewer), a **migration review** checklist (new file only, additive,
constraints kept, locks considered, rollback plan) and the usual test/lint/OpenAPI/Postman checklist.

[`CODEOWNERS`](../.github/CODEOWNERS) routes permissions, ownership, auth, inventory, orders, webhooks, settlements,
the pricing engine, migrations, CI and infrastructure to the owners.

[`.github/workflows/sensitive-review.yml`](../.github/workflows/sensitive-review.yml) detects those paths, labels the
PR `sensitive-review`, posts a reviewer checklist and **fails until someone other than the author approves the
latest commit**.

## Issues

Templates: bug, feature, **money / stock / access change** (flows affected, data, risk if wrong, race/duplicate +
refused-case tests, second reviewer) and **incident** (severity, impact, timeline, detection, root cause, actions).
PRs close issues (`Closes #…`). Labels: `sensitive-review` (automatic), `incident`, `bug`, `enhancement`.

## Reviewed migrations

- The runner stores a checksum per applied migration and refuses to start when a released file changed.
- CI `migrations` job: apply all to an empty database → apply again (must be a no-op) → seed → on PRs fail if an
  existing migration file was modified or deleted.
- Deploys migrate **before** switching images, so every migration must be backwards compatible with the running
  release (expand/contract). Example in this history: `007_search_performance.sql` only changes planner costs and
  adds an index (`IF NOT EXISTS`) — safe to apply while v1.0.x is serving traffic.

## Commits and releases

Conventional Commits (`.commitlintrc.json`, checked by `commitlint.yml`) with scopes `api, web, engine,
recommender, sandbox, auth, catalog, inventory, checkout, payments, shipping, returns, settlements, seller,
warehouse, support, admin, db, deploy, ci, docs, deps, infra, release`. Releases are annotated tags `vMAJOR.MINOR.PATCH`;
pushing a tag runs `release.yml` (build, scan, sign, push to GHCR, GitHub release, staging deploy).

## Hotfix workflow (as it happened in this history)

INC-2 (stale stock in search) was found after `v1.0.0`: the search-cache version was bumped *inside* the stock
transaction, so a search running between the bump and the commit could re-cache old availability.

```bash
git switch -c hotfix/stale-search-after-commit v1.0.0      # from the released tag, not from main
# fix: bump the catalog version only after COMMIT (db/tx.ts afterCommit) + regression test
git commit -m "fix(inventory): invalidate the search cache only after the stock change commits"
git switch main && git merge --no-ff hotfix/stale-search-after-commit
git tag -a v1.0.1 -m "v1.0.1: hotfix stale stock in cached search (INC-2)"
# release.yml builds/signs v1.0.1 → staging; production via deploy.yml (approval); rollback = deploy v1.0.0
```

Post-mortem: [incidents/INC-2-stale-stock.md](incidents/INC-2-stale-stock.md). `git log --graph --oneline` shows
the hotfix branch and both tags; the repository bundle in the submission keeps the full history.
