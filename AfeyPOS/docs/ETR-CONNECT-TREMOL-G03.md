# Tremol G03 TIMS setup in AfeyPOS

AfeyPOS reaches the Kenya G03 through Tremol ZFP Lab Server's local Direct API. Configure it under **Settings → Integrations → KRA TIMS** as a Tremol G03 Type B or Type C device. This is the existing TIMS queue and fiscal ledger; it is not the KRA OSCU/VSCU integration.

## What AfeyPOS sends

- `settings(...)`, then read-only `ReadStatus`, `ReadCUnumbers`, `ReadVersion`, `ReadDateTime`, and `ReadCurrentReceiptInfo` for the handshake.
- `OpenReceipt` for a walk-in cash sale, `OpenInvoiceWithFreeCustomerData` when customer details are supplied, or `OpenCreditNoteWithFreeCustomerData` for a return tied to its original CU invoice number.
- `SellPLUfromExtDB` for each line, then `ReadStatus`, `ReadVATrates`, and `ReadCurrentReceiptInfo` to confirm the receipt is still open, the configured device rates are unchanged, and the posted totals match each VAT group before closing.
- `CloseReceipt`, whose documented result contains `InvoiceNum` and `QRcode`; `ReadDateTime` supplies the printed CU time.
- `DailyReport` for a Z report. X is a read-only `ReadEODAmounts` totals query; it does not print an X report.

The adapter does not send a separate `Payment` command in the supplied TSL G03 workflow. It does not invent status lookup, X/Z print, signature, or QR response fields. The electronic-journal JSON command returns a byte length and requires a follow-up data read, so a close timeout stays in manual reconciliation until the journal is checked.

## Configure the shop computer

1. Install ZFP Lab Server from the supplied SDK package on the Windows computer that runs AfeyPOS. Start it in the foreground during setup. The SDK documents the default API address as `http://127.0.0.1:4444` and exposes its command page and log there. Do not expose this local HTTP service to the public internet.
2. Power and connect the G03. For USB/serial, find its COM number in **Windows Device Manager → Ports (COM & LPT)**. The SDK examples use 115200 baud. For LAN, use the device's private IP, TCP port, and device password from TSL.
3. In **Settings → Integrations → KRA TIMS**, create a **Tremol ETR** integration, choose **Tremol G03**, select the correct Type B or Type C model, and set the business KRA PIN and CU serial exactly as registered/on the unit.
4. Set the bridge URL (usually `http://127.0.0.1:4444`), then choose USB/serial with COM and baud, or TCP/IP with the CU's private IP, TCP port, and device password. For the ZFPLabServer screen shown in the setup photo, use TCP, the displayed CU IP, port `8000`, the CU password, and turn on **Keep device port open**. AfeyPOS stores the TCP password as an encrypted integration secret and applies these settings through ZFPLabServer before its read-only handshake and fiscal commands.
5. Enable the integration. Set **KRA approved** only after TSL/KRA have approved and paired this CU for the business. AfeyPOS intentionally sends no request while the integration is disabled or this approval flag is false.
6. Save, then press **Test**. This applies the selected link and performs the read-only handshake. Check that the returned CU serial is exactly the configured serial and that the date/time is within five minutes. The handshake does not print or fiscalize a receipt.
7. In each product, set its KRA TIMS tax category and confirm the product's price tax treatment. KRA tax letters and the G03's VAT group letters are separate mappings. Afey reads `ReadVATrates` from the CU and sends `SellPLUfromExtDB` with the matching G03 `OptionVATClass` and `VATGrRate`. If one G03 group uniquely matches a KRA rate, Afey can use it automatically; where several groups share a rate (such as C/D/E at 0%), map the exact group confirmed by TSL. Non-standard G03 VAT groups require the product HS code and HS description. Do not use `SellPLUfromExtDB_HS` for production sales; it derives VAT from CU-programmed HS mappings and can put the line into the wrong group.
8. Run one controlled test invoice with TSL. Confirm the printed CU invoice number and QR, AfeyPOS signed result, device journal entry, and QR verification. Test an invoice customer and credit note only with TSL's approval and the original 19-digit CU invoice number.

## G03 command selection

The installed Windows definition at `C:\Program Files (x86)\ZFPLabServer\XML\SellPLUfromExtDB.xml` exposes VAT classes A–E and the `VATGrRate` field. The separate `SellPLUfromExtDB_HS` command does not carry an explicit VAT group and requires a valid CU-programmed HS mapping. Afey's production adapter therefore selects the explicit command. Verify any definition/server package changes against the actual XML installed alongside the running server; do not substitute a command from a different Definitions release.

The supplied `ZFP_SDK_KE_2509041522_ControlUnit` package reports ZFPLabServer 1.8.8 and generation timestamp `2509041522`; the currently installed Windows server reports 1.8.2 and timestamp `2205121054`. The SDK's generated `SellPLUfromExtDB` definitions expose only VAT Class A, while the installed Windows definition exposes A–E and the TSL workflow describes A–E. Do not replace the production definitions with this SDK package until Tremol/TSL confirms that its Windows definitions support this CU's configured groups, especially the 8% group B. The adapter sends `SellPLUfromExtDB`, not `SellPLUwithSpecifiedVAT`; seeing the latter command in a live error means the running AfeyPOS backend is still on an older build.

## Failure and recovery

- The handshake verifies reachability and CU identity. It does not by itself prove KRA pairing, printing, VAT acceptance, or approval for production.
- AfeyPOS serializes commands in-process and keeps the existing durable TIMS device lease, queue, and fiscal audit trail.
- If a command fails while the receipt remains open, the adapter attempts `CancelReceipt` and confirms it is closed before any retry. If cancellation cannot be confirmed, it stops as uncertain.
- If the `CloseReceipt` response is lost or missing the CU invoice number/QR, AfeyPOS does not resend automatically. Check the G03 electronic journal and manually reconcile the POS record before any resend.
- Keep the device time correct and run its required daily Z report. Z is a zeroing fiscal operation, so use it only when the manager intends to close the fiscal day.
- Product payment breakdown is not sent through this TSL receipt sequence; AfeyPOS records the payment in the POS ledger as usual.

