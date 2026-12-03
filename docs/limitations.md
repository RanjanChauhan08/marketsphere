# Known limitations, mocks and assumptions

MarketSphere is complete as an educational system, but it is **not** a production commerce platform. What is real,
what is simulated, and what is missing:

## Simulated (clearly labelled in the UI as "Sandbox · synthetic data")

| Area | Reality in this project |
|---|---|
| Payments | **SandPay** (`services/sandbox`) is a sandbox written for this project. It models intents, test cards, async success, refunds, signed webhooks, retries, duplicates and outages, but it is not a PSP: no card network, no 3-D Secure, no chargebacks/disputes from the bank, no settlement files. Only published test card numbers are accepted. |
| Shipping | **SandShip** generates labels and tracking numbers and moves parcels through statuses (manually or on a timer). No rates, no pickup booking, no real addresses validation. |
| Object storage | **SandStore** stores files on a local volume (Docker) or container disk (Render free: lost on restart). In production this would be S3/GCS with signed URLs. |
| Email | SMTP to Mailpit locally. No real email provider is configured; on Render, emails are recorded in the notification log only. |
| Seller KYC | the onboarding form validates the *format* of a (synthetic) GSTIN and an account's last 4 digits; there is no verification with any authority and no real payout. Settlement "payment" is a manual reference recorded by an admin. |
| Data | every person, seller, product, review and order is synthetic (`@marketsphere.test`). |

## Not implemented (out of scope, documented trade-offs)

- Taxes (GST calculation and invoices), multi-currency, gift cards, wallet/store credit.
- Splitting one order *line* across warehouses: each line is reserved in a single warehouse that can cover the whole
  quantity (otherwise `OUT_OF_STOCK`); different lines may come from different warehouses, and a shipment contains
  items from one warehouse (`MIXED_WAREHOUSES`).
- Real-time push (WebSockets): order and shipment pages poll every few seconds.
- Customer-facing address book and wish lists; product questions & answers.
- Search is PostgreSQL full-text + trigram (measured to be fast at 20k products, see INC-4); a dedicated search engine
  would be needed for millions of products, facets and synonyms.
- The recommender keeps its model in memory (rebuilt from PostgreSQL every 15 minutes); a multi-replica deployment
  would rebuild it per replica.
- Legal audit-retention beyond the backup retention (object-lock storage) is described, not automated.
- MFA is email one-time codes; no TOTP/WebAuthn.

## Hosting limits of the live demo (Render free plan)

Services sleep after 15 minutes idle (first request can take about a minute while five services wake up); no Redis
(jobs run inside the API process); no persistent disk (sandbox state and uploaded images reset on restart); the free
PostgreSQL is shared with another project as a **separate database** and has no managed backups. The VM deployment
(`docker-compose.prod.yml`) has none of these limits.

## Assumptions

- Prices include tax; one currency (INR); prices and amounts are integer paise.
- A reservation lasts 15 minutes; unpaid orders are then cancelled and stock returns to sale.
- Commission is charged on the item value after discount (whoever issued the code) and is given back on refunded value
  (settlement engine). Marketplace-funded promotions are therefore partly borne by sellers — a simplification.
- Returns are accepted within 30 days of delivery; the refund is issued when the warehouse receives the item.
