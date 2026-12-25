# Tremol G03 TIMS integration

AfeyPOS talks to the Kenya Tremol G03 through the local ZFPLabServer Direct API. The adapter uses the existing TIMS queue, ledger, audit log and reconciliation flow. It does not replace OSCU/VSCU or DigiTax eTIMS.

## Protocol verified from the supplied SDK and installed server

The installed Windows server reports product version **1.9.6.0**. Its `_ServerStartupSettings.xml` has definitions generation timestamp **2509041522**, which matches the supplied `ZFP_SDK_KE_2509041522_ControlUnit` package. The installed XML contains `SellPLUfromExtDB_HS`; `SellPLUwithSpecifiedVAT` is not a command in these definitions. Do not add that missing command by hand.

The installed `SellPLUfromExtDB_HS` arguments are `NamePLU`, `Price`, `HSCode`, `Quantity`, and `DiscAddP`. It has no VAT-group argument. The G03 uses the HS entry programmed on the CU to determine taxable/exempt treatment and rate. `ReadHScodeNumber` plus `ReadHScode(HS_Number)` exposes the CU's entries, including code, name, exempt flag, unit and VAT rate. The adapter reads this table before opening a sale, checks each product's assigned code/rate, and checks the open receipt's VAT-group subtotals before `CloseReceipt`.

The installed `SellPLUfromExtDB` definition exposes only VAT class A in its argument enumeration. It is not a safe generic replacement for the HS command across A/B/C/D/E on this installed definition set. The integration therefore follows the old POS's supported `SellPLUfromExtDB_HS` path. A `Code="0"` item reply means the command was accepted by ZFPLabServer; it does not prove the CU posted the expected VAT amount.

The supplied ZIP also contains Tremol's Node.js client wrapper and demo. That wrapper sends the same ZFPLabServer Direct API commands using synchronous `XMLHttpRequest`; AfeyPOS keeps its existing asynchronous Direct API transport so the central API and durable fiscal queue do not block a Node.js worker while the device responds. This does not implement the CU's serial/TCP binary protocol in AfeyPOS; ZFPLabServer and the matching vendor Definitions remain responsible for that layer.

The TSL workflow screenshots supplied with this work show the order: initialize, settings, `ReadStatus`, open receipt/invoice, sell PLUs, validate VAT, close receipt, read CU date/time and print. The provided SDK supports the exact commands above. No evidence in the reviewed SDK or supplied screenshots establishes a distinct G03 Type B versus Type C command set. AfeyPOS stores the selected profile, but it must not be presented as CU-discovered identity. Physical acceptance for each variant remains separate and unverified until each unit is tested.

## Connection setup

1. Install and start ZFPLabServer on the shop computer that runs AfeyPOS. Its local Direct API is `http://127.0.0.1:4444`. Keep this service private to the shop computer/LAN.
2. In the TIMS integration settings, choose the G03 profile and TCP/IP, then enter the CU IP, TCP port, CU password and expected serial. For the supplied setup these are `192.168.1.146`, port `8000`, KeepPortOpen enabled, and local ZFPLabServer at `127.0.0.1:4444`. Keep the current protected password; do not copy it into logs or documentation.
3. Save and press **Test**. A successful test requires actual read replies from `ReadStatus`, `ReadCUnumbers`, `ReadVersion`, `ReadDateTime`, current receipt info and `ReadVATrates`. A running ZFPLabServer alone is not a successful connection. The test is read-only and does not sign a sale.
4. The CU serial returned by the device must match the saved serial. Correct clock drift through the approved TSL/KRA procedure; AfeyPOS blocks a sale when the CU time cannot be read or differs by more than five minutes.
5. Set KRA approval only after the device has actually been paired/approved for production.

## Product HS codes and VAT

Use **Refresh G03 list** on the product form or the product bulk action to read the current CU HS table. Bulk product import accepts blank/NO HS CODE and does not block importing just because an HS code is absent. That does not make a product signable: signing requires a matching CU-programmed entry. Blank HS is allowed only if the CU has a blank-code taxable row programmed at that product's rate (normally class A at 16%).

Product VAT percentage is checked against the live `ReadVATrates` result. The documented local setup has been reported as A=16%, B=8%, C/D/E=0%, but AfeyPOS reads the actual CU values and does not silently remap them. For zero-percent products, the product tax treatment distinguishes zero-rated, other/non-VAT and exempt; the chosen HS code must match the CU's rate and exempt flag. A mismatch blocks before `OpenReceipt`.

If an open receipt's `ReadCurrentReceiptInfo` totals do not match the expected groups, AfeyPOS attempts `CancelReceipt` and confirms the receipt is closed. The sale is not marked signed. Fix the exact product-to-HS assignment or the CU's HS/rate programming first. For the current reported error, expected A > 0 with CU A=0 means the item was not posted into A. If the message says `HS missing`, assign a CU-listed HS code to that product or have the approved blank-code row programmed on the CU. Do not resend the already rejected historical invoices until their journal state is verified.

## Fiscal documents and recovery

- Cash sales use `OpenReceipt`; sales with buyer details use `OpenInvoiceWithFreeCustomerData`; a credit note uses `OpenCreditNoteWithFreeCustomerData` and the original 19-digit CU invoice number.
- `CloseReceipt` is accepted as signed only when the response includes a nonzero 19-digit `InvoiceNum` and a nonblank `QRcode`. A missing response or incomplete signature becomes reconciliation-required.
- The adapter does not claim an automatic invoice lookup. The SDK's `ReadEJByTraderSystemInvNum_JSON` is a length/header workflow followed by a data read; the current HTTP adapter does not implement that documented follow-up. A timeout after close must be checked in the CU electronic journal before a resend.
- `DailyReport` is the Z report. It is a fiscal-day closing operation and should be run only by an authorized manager. AfeyPOS uses `ReadEODAmounts` for a read-only totals query; it does not claim that this prints an X report.
- G03 debit note, void and direct return workflows are not enabled by this adapter. Do not treat a POS-only return as a fiscal credit note.

## Verification and current limitation

Automated tests cover request parsing, the supported item command, HS/rate preflight, VAT readback, cancellation, signature validation and safe uncertain states. These tests use a simulated Direct API and do not prove hardware compatibility.

During the latest local check, the ZFPLabServer HTTP endpoint answered, but its read-only CU commands returned `ServSockConnectionFailed` / `Socket connect FAILED`. Therefore the physical CU, its live HS table, its VAT groups and a fiscal journal entry could not be verified in this session. Production signing is **NOT VERIFIED**. Restore the TCP connection in ZFPLabServer and run **Test** before any controlled receipt. Never use one of the prior reconciliation-required invoices as a test resend.
