# DigiTax eTIMS production audit

**Audit date:** 8 December 2026  
**Target:** `C:\Users\ikraa\afeypos\AfeyPOS`  
**Scope:** DigiTax Kenya eTIMS implementation plus its interaction with AfeyPOS checkout, the local branch server, receipt output, and existing fiscal administration.

## Executive result

The DigiTax OSCU integration is implemented in AfeyPOS and its focused mocked API flows pass. A configured provider API key is encrypted at rest; real provider responses are required before an invoice is marked fiscalized. Local checkout and the fiscal queue use AfeyPOS's persistent branch database, so a WAN outage can leave saved sales queued for later signing while the till can still reach that branch server.

**This is not a live KRA certification or production activation.** No DigiTax account credentials were available, so no real DigiTax/KRA transaction was submitted. Production use still depends on DigiTax onboarding, the correct LIVE key/business setup, validated product mappings, and a controlled live sale verified in both DigiTax and AfeyPOS.

## Requirement audit

| Area | Result | Evidence / boundary |
|---|---|---|
| Official DigiTax OSCU API and authentication | **PASS (mock verified)** | Uses the documented Kenya v2 API base and `X-API-Key`; settings test reads business and branch details; sale, item, status lookup, and reverse-credit-note paths are implemented. No live credential was used. |
| Credential protection and administrator access | **PASS** | API key is stored through AfeyPOS's existing encrypted secret store and is not returned to the browser. Existing `integrations.manage` authorization protects configuration and reconciliation actions. |
| Test/LIVE environment safety | **PARTIAL** | DigiTax chooses environment by API key. AfeyPOS displays the selected environment label and warns that the key must match; it cannot independently prove whether a provider key targets Test or LIVE. |
| Business and branch isolation | **PARTIAL** | Existing AfeyPOS deployment is one business per installation. A business can use branch/till-scoped integrations and per-integration item mappings; separate installations/databases isolate different businesses. Multiple businesses in one AfeyPOS installation are not supported. |
| Product registration and tax mapping | **PASS for registration; PARTIAL for inventory sync** | Products carry KRA class, tax type, item type, package/unit, and origin. Invalid/missing mappings block invoice submission, and uncertain item creation is not duplicated automatically. Initial stock quantity is sent when creating an item; ongoing DigiTax inventory synchronization is not implemented. |
| Checkout, durable queue, retries, and duplicate control | **PASS in focused flow** | AfeyPOS saves sales locally before the API call, uses a stable trader reference, persists jobs, backs off and recovers queued work, and searches by that reference after uncertain outcomes. Uncertain invoices are not blindly resent; explicit resend is audited and guarded. |
| Confirmation state and returned tax data | **PASS in mocked flow** | `COMPLETED` plus the required provider invoice/signature/internal-data/URL fields is required before local status becomes signed. Pending and unknown outcomes remain visibly pending/reconciliation states. |
| Offline sales and restart recovery | **PARTIAL / deployment-dependent** | Sales survive WAN and DigiTax outages when the till can reach its local AfeyPOS branch server and MongoDB. The branch/HQ sync is durable and resumes from cursors. If the browser cannot reach the local server/database, checkout cannot operate; this is not browser-only offline storage or offline KRA signing. |
| Offline URL and receipt behavior | **PASS in focused receipt flow** | Pending receipts are labeled as DigiTax pending, include the stable trader reference and the DigiTax lookup URL when business metadata exists. The offline URL is not described as a KRA signature. Confirmed receipts use provider-returned values. |
| Returns and credit notes | **PARTIAL** | Reverse-credit notes reference a completed original DigiTax sale and use a stable credit-note reference. The documented request does not expose a reason field, so AfeyPOS keeps the reason locally instead of sending an undocumented field. |
| Callback reliability | **PARTIAL by provider documentation** | The callback route uses an opaque tenant token and only wakes the durable worker; the worker polls DigiTax and trusts the fetched provider record, not callback status fields. DigiTax's referenced callback documentation does not define a cryptographic signature verification mechanism. |
| Inventory and branch synchronization | **PASS for existing branch model; PARTIAL for multi-till isolation** | AfeyPOS applies local stock movements at checkout. Its branch server sync assigns stock ownership by branch and reports conflicts rather than allowing a branch to overwrite another branch's stock. A till still depends on its local branch server. |
| Fiscal dashboard and recovery | **PARTIAL** | Fiscal Devices now exposes date, branch, cashier, till, status, and invoice/reference filters plus CSV export (up to 500 returned records). Existing pages show device health, queue counts, transaction details, attempts, response logs, reconciliation, and date-based reports. A persistent DigiTax-specific state chip and next-retry display are not present in the shared app shell. |
| Automated tests | **PASS for focused DigiTax/ETR paths; PARTIAL for full suite** | Mock tests cover connection metadata, item mapping, uncertain sale without duplicate POST, callback wake-up with authoritative status polling, pending/confirmed receipts, credit note, ETR compatibility, and checkout. No test sends a production transaction. Full-suite and isolated sync-suite caveats are below. |
| Backup and recovery procedures | **PASS by existing AfeyPOS operations docs** | Follow [Backup and restore](BACKUP.md) and [Branch sync](SYNC.md). Keep branch databases and the configured backup directory on durable storage. |

## Implemented request flow

1. An administrator adds **KRA eTIMS > DigiTax**, scopes it to branch/tills, and enters the API key. The key is encrypted by the existing integration configuration service.
2. **Test connection** calls DigiTax business and branch information endpoints, checks the KRA PIN, and records business/branch metadata. It does not submit an invoice.
3. Product data carries the required KRA/DigiTax classification. The first required checkout or **Register all products** operation registers the item, then waits for DigiTax's completed item record and ID.
4. Checkout commits the AfeyPOS sale and a persistent fiscal job in the local database. The job receives a deterministic `AF-S-…` reference; a return gets `AF-C-…`.
5. The worker submits one documented provider request. Before a request that could have reached DigiTax, it persists an uncertainty marker. Polling and reconciliation use the stable reference to prevent duplicate invoices.
6. A callback only schedules a status fetch. Only the authoritative DigiTax API response can finalize the local invoice as signed.
7. Pending and confirmed receipt output are separate. The pending QR points to DigiTax's documented receipt lookup URL, not a fabricated KRA receipt. Confirmed output uses the actual response fields.

## Verification run

- `npm run typecheck` — **PASS** for shared, server, web, bridge, and shop workspaces.
- `npm run test -w @afeypos/server -- tests/fiscal.test.ts tests/digitax.test.ts tests/digitax-flow.test.ts` ? **16/16 passed**, including the new filter options and combined date/branch/till/cashier search assertion.
- `npm run test -w @afeypos/server -- tests/etr.test.ts` ? **9/9 passed** after correcting the simulator assertion.
- Earlier focused run of ETR, eTIMS, checkout, DigiTax unit and flow files had 38 passed and one stale ETR simulator assertion failed. The other files passed in that run; the ETR file passed in its subsequent isolated rerun. Checkout was 14/14, eTIMS 9/9, DigiTax unit 6/6, and DigiTax flow 1/1.
- Earlier full server run — 378 passed, 7 failed, 15 skipped. Six failures were resolved through the ETR shared-payload fix and test corrections; focused reruns pass. The remaining branch-sync setup timed out while waiting for a spawned branch server. A standalone `sync.test.ts` run hung before reporting test progress and was stopped; end-to-end branch sync is therefore **not re-verified in this final run**.
- `git diff --check` — **PASS**; Git only reports expected line-ending normalization warnings on three edited files.

## Not verified for production

- DigiTax Test and LIVE API keys, onboarding state, production permissions, account-specific branch IDs, and a real completed KRA invoice.
- Actual receipt-printer QR scanning and DigiTax/KRA verification from a production receipt.
- KRA/DigiTax product-class and VAT decisions for this merchant's real catalog.
- Process/Windows restart recovery against a production MongoDB deployment. The durable queue and recovery code are exercised through application tests, but the full system restart scenario was not separately run here.
- Full branch synchronization regression, due to the test harness setup hang above.

## Production activation checklist

1. Read [DigiTax integration setup](DIGITAX-ETIMS.md), [AfeyPOS deployment](INSTALL.md), and [Windows setup](INSTALL-WINDOWS.md) as applicable.
2. Complete DigiTax/KRA OSCU onboarding and obtain the correct Test key and business/branch records.
3. Add the integration in AfeyPOS; confirm the PIN and branch returned by **Test connection** match the registered business.
4. Validate every taxable product's KRA item class, tax type, item type, unit, origin, price/tax treatment, then register items and wait for completed IDs.
5. Submit a controlled Test sale and return. Inspect the DigiTax transaction, AfeyPOS fiscal log, pending/confirmed receipts, and scanned URL.
6. Configure the public HTTPS `API_PUBLIC_URL` if callbacks are enabled; polling still remains authoritative.
7. Obtain DigiTax production activation, replace the Test key with the LIVE key, and verify the key/account details before enabling the integration for tills.
8. With merchant authorization, perform one low-value LIVE sale and verify it in DigiTax and AfeyPOS before normal trading. Keep the local branch server/database and worker online, monitor fiscal queues, and retain the uncertain-submission reconciliation steps in the setup guide.

## Key files

### Added

- `server/src/integrations/digitax/client.ts`
- `server/src/modules/etims/digitaxFiscal.ts`
- `server/src/modules/etims/digitaxCallback.ts`
- `server/tests/digitax.test.ts`
- `server/tests/digitax-flow.test.ts`
- `docs/DIGITAX-ETIMS.md`
- `docs/DIGITAX-ETIMS-AUDIT.md`

### Modified

- `server/src/app.ts`
- `server/src/integrations/fiscal/adapter.ts`
- `server/src/models/catalog.ts`
- `server/src/models/sales.ts`
- `server/src/modules/catalog/routes.ts`
- `server/src/modules/etims/adapters.ts`
- `server/src/modules/etims/fiscalRoutes.ts`
- `server/src/modules/etims/routes.ts`
- `server/src/modules/etims/service.ts`
- `server/src/modules/hardware/receipt.ts`
- `server/src/modules/settings/routes.ts`
- `server/tests/checkout.test.ts`
- `server/tests/etims.test.ts`
- `server/tests/etr.test.ts`
- `server/tests/fiscal.test.ts`
- `web/src/pages/Etims.tsx`
- `web/src/pages/inventory/ProductWizard.tsx`
- `web/src/pages/inventory/Products.tsx`
- `web/src/pages/settings/FiscalDevices.tsx`
- `web/src/pages/settings/Settings.tsx`

No database migration is required. New Mongoose fields are optional, so existing records remain readable.

## Official references

- [DigiTax getting started](https://ke.docs.digitax.tech/docs/getting-started)
- [DigiTax create sale](https://ke.docs.digitax.tech/reference/post_sales)
- [DigiTax item creation](https://ke.docs.digitax.tech/reference/post_items) and [item attributes](https://ke.docs.digitax.tech/docs/item-attributes-items)
- [DigiTax transaction status](https://ke.docs.digitax.tech/docs/transaction-status), [callbacks](https://ke.docs.digitax.tech/docs/callback-urls), and [offline URLs](https://ke.docs.digitax.tech/docs/offline-urls)
- [DigiTax reverse credit note](https://ke.docs.digitax.tech/reference/post_reverse-credit-notes)
- [KRA system-to-system eTIMS](https://www.kra.go.ke/business/etims-electronic-tax-invoice-management-system/learn-about-etims/etims-system-to-system-integration)
