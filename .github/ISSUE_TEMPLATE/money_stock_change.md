---
name: Money / stock / access change
about: A change to pricing, reservations, payments, refunds, settlements, or who can see seller/warehouse data
labels: sensitive-review
---

**Change requested** (what and why)

**Flows affected** (e.g. checkout reservation, refund cap, seller settlement, warehouse scoping)

**Data affected** (tables/columns, constraints, ledgers)

**Risk if wrong** (overselling? double charge/refund? wrong payout? one seller seeing another's orders?)

**Acceptance criteria**
- [ ] Happy path tested
- [ ] Concurrency / duplicate-event case tested (race, retried request, duplicate webhook)
- [ ] Refused case tested (other seller / other warehouse → 404)
- [ ] Ledger, audit trail and reconciliation numbers verified
- [ ] Second reviewer approved
