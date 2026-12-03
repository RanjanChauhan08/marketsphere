# A15 — Marketplace incident simulation

**Built.** Six incidents reproduced against the real services, each with detection, root cause, fix and regression
test: overselling, stale stock, payment/order mismatch, slow search, failed shipping callback, duplicate refund. Three
of them led to real code changes in this repository (after-commit cache invalidation + UI fix, payment reconciliation
before expiry, search planner cost + LATERAL stock), the first shipped as the `v1.0.1` hotfix.

**Where.** `apps/api/tests/drills/incidents.drill.ts` (`npm run incident-drill`), [incidents/](../incidents/README.md),
[runbook](../operations/runbook.md). **Evidence.** `evidence/incident-drill.json`, `evidence/test-runs/incident-drills.txt`.

Back to the [assessment index](../assessments.md) · [README](../../README.md)
