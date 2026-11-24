# Contributing

1. Pick or open an issue (templates: bug, feature, **money / stock / access change**, incident).
2. Branch from `main`: `feat/<scope>-<topic>`, `fix/<topic>`; hotfixes from the release tag ([git workflow](docs/git-workflow.md)).
3. Commit with Conventional Commits and a scope from `.commitlintrc.json`, e.g. `feat(checkout): …`, `fix(inventory): …`.
4. Before pushing: `npm run lint && npm run typecheck && npm test` in `apps/api` and `apps/web`;
   `ruff check . && ruff format --check . && pytest` in `services/engine`, `services/recommender`, `services/sandbox`.
5. Database changes: a **new** migration file, backwards compatible with the running release; never edit an applied
   one (the runner and CI reject it).
6. API changes: `npm run openapi` in `apps/api` (the spec is generated from the code) and
   `python scripts/openapi_to_postman.py`.
7. Changes to pricing, stock reservation, payments/refunds, settlements, webhooks, permissions/ownership or the schema
   need the explicit review in the PR template; the *Money / stock / access review* check blocks merging until someone
   other than the author approves the latest commit.
8. Synthetic data and sandbox providers only. Never commit secrets, real card numbers or personal data.
