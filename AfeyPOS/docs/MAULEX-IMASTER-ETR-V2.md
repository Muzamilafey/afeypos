# Maulex iMaster ETR Print Server (V2) in AfeyPOS

AfeyPOS now has a selectable **Maulex iMaster ETR Print Server (V2)** profile under **Settings → Integrations → KRA eTIMS → ETR device**. It uses AfeyPOS's existing fiscal sale and credit-note orchestration and its local HTTP ETR adapter.

## What the profile implements

- Defaults the server address to `http://127.0.0.1:8080`, matching the supplied Maulex `PC_Settings.ini` and `PS_Settings.ini` snapshots. Change this when the print server runs on another reachable shop computer.
- Sends AfeyPOS's normalized ETR invoice as an HTTP `POST` with JSON to the configured invoice path.
- Parses the Maulex-style `res=OK&qrcode=...` query-string response as well as JSON and key/value responses.
- Recognizes `DeviceInvoiceNo` / `DeviceInvoiceNumber` as the signed device invoice number.
- Requires an explicit `res=OK` and a device invoice number before recording fiscal success. Missing or non-OK results are treated as ambiguous and require reconciliation before retry.
- Uses AfeyPOS's existing fiscal persistence, sale/credit-note routing, receipt metadata, and recovery safeguards.
- Keeps the status lookup optional. If the iMaster build has no documented status endpoint, an unanswered request is not automatically resent.

## Configure

1. Install and configure a vendor-supported, version-matched iMaster ETR Print Server on the shop computer. The provided bundle contains interactive and Windows-service binaries with different versions; do not mix releases or start both on the same port.
2. Configure and start exactly one server mode, the attached ZFP/ETR device, the iMaster server listener, and AfeyPOS's shop server. Confirm that the iMaster listener is reachable from the AfeyPOS shop server.
3. In AfeyPOS, create or edit an **ETR device** integration and set its connection to the local HTTP program.
4. Select **Maulex iMaster ETR Print Server (V2)**. The address defaults to `http://127.0.0.1:8080` when blank.
5. Obtain the invoice endpoint path and request contract for this exact iMaster server release from the vendor. Enter the confirmed path in **Path invoices are sent to**. Do not assume `/invoice`.
6. Enter the business KRA PIN, branch, and device serial. Save, initialize the device, and confirm that AfeyPOS can reach the listener.
7. Before production, fiscalize an approved test sale and verify the iMaster device journal, returned invoice number and QR, persisted AfeyPOS sale metadata, and printed receipt. Verify credit notes separately if the vendor confirms they are supported by this server/API.
8. Configure a status path only if the vendor documents its method, response, and lookup semantics. Without it, operators must reconcile unanswered requests against the device journal before any retry.

## Protocol boundary / production gate

The Maulex folder contains deployed binaries and INI snapshots, not source code or an HTTP specification. It confirms a listener configured for port `8080` and embedded response markers including `res=OK`, `DeviceInvoiceNo`, and `qrcode`; it does **not** establish the endpoint path, HTTP method, request payload shape, authentication, credit-note support, or status/idempotency contract. AfeyPOS's implementation therefore posts its existing normalized ETR JSON request and makes the endpoint path configurable, but compatibility of that request with a given iMaster build must be confirmed with the vendor or a known-good installation before live use. The UI calls out this production gate.

The reference `PS_Settings.ini` also contains machine-specific device settings and a password field. Do not copy those values into AfeyPOS configuration or source control. Configure secrets and physical device connectivity using the vendor's protected setup process.

## Recovery

- A confirmed `res=OK` with a device invoice number is recorded as signed.
- A connection loss, malformed reply, missing invoice number, or non-OK/missing `res` after submission may mean the device received the invoice. Check the device journal and reconcile in AfeyPOS before retrying.
- A configured status path is queried only when its semantics are confirmed by the vendor. A query that cannot prove the result does not authorize a resend.
- Printer failure is handled separately from fiscalization; reprint the saved successful fiscal result instead of sending the invoice again.

## Validation scope

This profile was implemented from the configuration snapshots and binary response strings in the Maulex bundle. No live iMaster listener or fiscal device was available during implementation, and the bundle does not include an API contract. Therefore the endpoint path, wire compatibility, device fiscalization, credit notes, and end-to-end printer behavior still require vendor confirmation and a controlled hardware/sandbox checkout.
