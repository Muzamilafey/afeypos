# DigiTax Kenya eTIMS integration

AfeyPOS connects to DigiTax Kenya's OSCU API. DigiTax submits transactions to KRA and returns the resulting eTIMS data to AfeyPOS. This is a server integration: the DigiTax API key stays encrypted in the AfeyPOS database and is never sent to the browser.

## 1. Prepare the AfeyPOS installation

1. Use an AfeyPOS server with its database and background job worker running. Keep the till connected to its local AfeyPOS server so sales can be committed locally if the internet connection drops.
2. Set `API_PUBLIC_URL` to the externally reachable HTTPS base URL of the API if DigiTax callbacks are wanted. For example, `https://pos.example.co.ke`; if the API is mounted under a prefix, include that prefix. Restart AfeyPOS after changing it.
3. Give the integration administrator the `integrations.manage` permission and the sales team the normal checkout permissions.
4. Confirm that the company has completed DigiTax/KRA OSCU onboarding and has the correct API key for its Test or LIVE business.

The DigiTax key selects the API environment. AfeyPOS does not switch Test/LIVE by changing an environment dropdown. Use a Test key until the provider has confirmed the business setup, then replace it with the LIVE key through the integration settings.

## 2. Add DigiTax in AfeyPOS

1. Open **Settings > Integrations > Add integration > KRA eTIMS**.
2. Choose **DigiTax** as the provider, enter a recognizable name, and paste the API key. Do not paste a key into a product note, browser URL, or support ticket.
3. Select the branch or branches that this integration serves. Use one branch-scoped integration when each branch has its own DigiTax/KRA context.
4. Enter the business KRA PIN (`A` prefix for an individual or `P` for a business; both use 9 digits and a final letter), save the configuration, and choose **Test connection**. AfeyPOS calls DigiTax's `/etims-info` and `/branches` endpoints, checks the returned KRA PIN against the configured business PIN, and stores the returned business and branch metadata. This test does not submit a tax invoice.
5. Resolve any PIN or branch mismatch with the DigiTax account administrator before enabling sales submission.

DigiTax does not use the VSCU/OSCU device initializer used by other AfeyPOS providers. Do not press device initialization for this provider.

After **Test connection** succeeds, AfeyPOS saves the `business_id` returned by DigiTax's `/etims-info` endpoint. You can also find it in the DigiTax dashboard URL after `/apps/`, for example `business_01KK0ZMC0XTYBXXPBS8BN3SDTA`.

For a pending sale or credit note, AfeyPOS builds the DigiTax offline URL as `https://receipt.dg.tax/r/<business_id>/<trader_invoice_number>` and puts it in the receipt QR when the business ID is known. DigiTax allows trader invoice numbers up to 50 characters and currently supports only letters, digits, hyphens, underscores, periods, and commas in this URL. AfeyPOS generates a shorter URL-safe reference using letters, digits, and hyphens. The QR can be printed before DigiTax returns the final KRA verification link; DigiTax's URL can show the current transaction status and the completed eTIMS verification when available.

## 3. Prepare and register products

For every product that can appear on a taxable receipt:

1. Open **Inventory > Products**, edit the product, and leave **Send this product to KRA (eTIMS)** enabled.
2. When an enabled DigiTax integration is configured, enter an 8-digit UNSPSC-based class in **DigiTax item class code**. That field and its guide appear only while DigiTax is enabled. The separate **KRA item class (OSCU/VSCU)** field is for the active 10-digit KRA classifications used by direct OSCU/VSCU devices.
3. Check the VAT rate and tax category. AfeyPOS infers category B for 16% and E for 8%. For 0%, choose explicitly: A (exempt), C (zero-rated), or D (non-VAT). A category/rate mismatch blocks submission.
4. Choose the DigiTax item type (raw material, finished product, or service), package unit, quantity unit, and two-letter country-of-origin code. Check these against the business's KRA item setup; do not rely on defaults for a production catalog.
5. Save the product. In **KRA eTIMS**, use **Register all products** for initial setup, or let checkout register an item when it is first needed.
6. Wait for DigiTax/KRA to return a completed item and its real eTIMS item code. A queued or submitted item is not ready to invoice. AfeyPOS stores a per-integration item mapping and uses the AfeyPOS product ID as the item barcode for lookup and callbacks.

Products marked **Send this product to KRA (eTIMS)** off are omitted from fiscal submissions for DigiTax and other eTIMS providers. They remain part of the AfeyPOS sale and do not block checkout. At least one non-excluded product is needed to create a fiscal invoice; required mappings for the items that are sent must still be complete. Item stock quantity is sent when a stock-tracked item is first created; AfeyPOS does not claim ongoing two-way inventory synchronization with DigiTax.

### Choose a DigiTax item class

DigiTax requires an item class for raw materials, finished products, and services. Use the most specific available 8-digit class from its [Item Classification Table](https://ke.docs.digitax.tech/docs/items-item-classification-table). The broad values below are useful for testing or when they accurately describe an item; use a closer class for production products.

1. Search the product or service in the [UNGM UNSPSC reference](https://www.ungm.org/public/unspsc) or [USA UNSPSC reference](https://usa.databasesets.com/unspsc). Try a shorter term or synonym if the full name has no match.
2. Take the first four digits from the closest UNSPSC result, then search those digits in DigiTax's classification table.
3. Choose the closest matching DigiTax class. For example, UNSPSC `42142903` (eyeglass frames) can use the broader DigiTax class `42140000` when no closer entry is available.

Common codes from the DigiTax guide:

| Code | Common class |
| --- | --- |
| `99000000` | VAT Act |
| `99010000` | Goods |
| `99011000` | Exempt goods |
| `99020000` | Services |
| `99022000` | Zero-rated service |
| `99030000` | Goods or service |
| `50000000` | Food, beverage and tobacco |
| `53100000` | Clothing |
| `14000000` | Paper materials and products |
| `42120000` | Veterinary equipment and supplies |
| `81160000` | Information technology service delivery |
| `78000000` | Transportation, storage and mail |
| `95000000` | Land, buildings and structures |
| `85000000` | Healthcare services |
| `86000000` | Education and training services |
| `99021002` | Insurance and reinsurance services |
| `15000000` | Fuels, additives and lubricants |

## 4. What happens at checkout

1. AfeyPOS saves the sale locally and creates its fiscal queue record with a stable trader invoice reference (`AF-S-<sale id>`). A return uses `AF-C-<return id>`. Checkout returns without waiting for DigiTax; the background worker checks the durable queue every 500 ms.
2. The worker resolves each product's completed DigiTax item mapping and builds the sale from the saved quantities, prices, discounts, VAT, payment method, customer PIN/name, branch integration, and sale date.
3. AfeyPOS records that the request may have reached DigiTax before sending it. Automatic sale submission is capped at three create requests in total and reuses the same trader reference. It only resends when the prior request is known to have been rejected or not reached DigiTax.
4. After a queued response, AfeyPOS makes up to three quick status checks by the returned ID or trader reference. It continues durable status checks in the background if DigiTax is still pending. A callback only wakes a status check; AfeyPOS fetches the authoritative record before changing the fiscal state. An uncertain create request is never blindly repeated because that could create a duplicate invoice.
5. The sale is marked signed only after DigiTax reports `COMPLETED` and provides the invoice number, receipt signature, internal data, and eTIMS URL. AfeyPOS stores those values and prints them on the receipt. When automatic receipt printing starts while a DigiTax sale is pending, the till waits up to two seconds for the signature so they can be printed together; if DigiTax is still pending, receipt printing continues and a later reprint includes the signature.

A queued, pending, submitted, incomplete, or unknown result is not a signed KRA invoice. AfeyPOS shows a pending/reconciliation state and does not invent a KRA invoice number or signature.

Checkout is independent of DigiTax latency. The background worker starts promptly, but the DigiTax API and KRA signing time are outside AfeyPOS's control, so AfeyPOS cannot guarantee a signed receipt within three seconds. The till does not show retry progress; the existing fiscal administration pages retain transaction status and recovery details.

## 5. Offline behavior and receipts

AfeyPOS keeps a saved sale and its fiscal queue in its local database, so a till connected to its local server can finish checkout while the internet is unavailable. DigiTax is an online OSCU service and must be reachable before KRA can sign the transaction. AfeyPOS submits the saved fiscal job when connectivity returns; that queued job is not proof that KRA has signed it.

While DigiTax has not returned a completed KRA result, the receipt identifies the trader reference and can show DigiTax's offline receipt URL when a business ID is available. That URL is a DigiTax receipt lookup link, not an offline KRA signature. Once the completed response is stored, AfeyPOS prints the actual returned invoice number, signature/internal data, and eTIMS URL/QR.

This integration does not implement browser-only offline storage or independent offline KRA signing. Ensure the till can reach the local AfeyPOS server and database during a WAN outage.

## 6. Returns and credit notes

1. Create the return against the original AfeyPOS sale.
2. AfeyPOS waits until the original DigiTax sale is confirmed `COMPLETED` and has a DigiTax sale ID.
3. AfeyPOS submits the return to DigiTax's reverse-credit-note endpoint with the original sale ID, a stable credit-note trader reference, return date, and returned items.
4. AfeyPOS polls and stores the real DigiTax/KRA result using the same confirmation rules as a sale.

The currently documented DigiTax reverse-credit-note request does not expose a credit-note reason field. AfeyPOS retains the local return reason, but does not send an undocumented reason field.

## 7. Monitor and reconcile

- Open **KRA eTIMS** to review pending, signed, rejected, and failed transactions.
- Open **Settings > Tax & fiscal devices > Transactions** to inspect the saved request/response and retry or reconcile.
- Pending records retry with the background queue. DigiTax `FAILED` records can be retried after correcting the underlying validation issue.
- If a timeout or crash leaves it unclear whether DigiTax accepted a request, AfeyPOS searches by the same trader reference. If no record is visible, it moves the transaction to **requires reconciliation** and does not automatically create another invoice.
- For an uncertain transaction, check the DigiTax dashboard/API first. Use the audited **Resend** action only after confirming the original reference was not accepted. Use the DigiTax API result to resolve a completed transaction; AfeyPOS blocks manually typing DigiTax signature fields.
- An API `SUBMITTED` result without final eTIMS values needs DigiTax support. Do not mark it signed manually.

## 8. Production rollout checklist

1. Verify the Test API key, KRA PIN, DigiTax branches, product classes, VAT categories, units, and item registration.
2. Run a controlled test sale and return in the provider's test environment and confirm the real responses appear in AfeyPOS.
3. Verify receipt output for pending and completed transactions, including the QR destination.
4. Configure a public HTTPS `API_PUBLIC_URL` and confirm callback reachability if callbacks are used. Polling remains the source of truth.
5. Replace the Test key with the LIVE key in the encrypted integration setting after DigiTax confirms production activation.
6. Submit one authorized low-value production transaction and confirm the KRA invoice in both DigiTax and AfeyPOS before opening the till to normal trading.
7. Keep the local AfeyPOS server/database and background worker running, monitor the eTIMS queue, and retain the reconciliation procedure for internet outages and uncertain API outcomes.

## DigiTax and KRA references

- [DigiTax getting started](https://ke.docs.digitax.tech/docs/getting-started)
- [DigiTax create sale](https://ke.docs.digitax.tech/reference/post_sales)
- [DigiTax item creation](https://ke.docs.digitax.tech/reference/post_items) and [item attributes](https://ke.docs.digitax.tech/docs/item-attributes-items)
- [DigiTax transaction status](https://ke.docs.digitax.tech/docs/transaction-status), [callbacks](https://ke.docs.digitax.tech/docs/callback-urls), and [offline URLs](https://ke.docs.digitax.tech/docs/offline-urls)
- [DigiTax reverse credit note](https://ke.docs.digitax.tech/reference/post_reverse-credit-notes)
- [KRA system-to-system eTIMS integration](https://www.kra.go.ke/business/etims-electronic-tax-invoice-management-system/learn-about-etims/etims-system-to-system-integration)
