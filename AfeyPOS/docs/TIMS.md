# KRA TIMS control units

AfeyPOS has a dedicated TIMS adapter, serializer, durable queue, API routes and fiscal monitor. TIMS stays separate from OSCU/VSCU and DigiTax eTIMS. The Tremol G03 adapter talks to the local ZFPLabServer Direct API and marks a transaction signed only after the G03 close reply supplies a nonzero CU invoice number and QR value.

## Tremol G03 with ZFPLabServer

The inspected Windows installation is ZFPLabServer **1.9.6.0**. Its `XML\\_ServerStartupSettings.xml` generation timestamp is **2509041522**, matching the supplied Kenya SDK package. The installed Definitions do not contain `SellPLUwithSpecifiedVAT`.

AfeyPOS uses `SellPLUfromExtDB_HS`, the command shown in the old POS communication log and defined in the installed SDK. It sends item name, price, HS code, quantity and discount/addition percentage. It does not send a separate VAT group; the CU selects the class from its programmed HS table. The installed `SellPLUfromExtDB` definition only lists VAT class A, so it is not used for every product class.

Before opening a receipt, AfeyPOS reads the live G03 HS table and checks the product HS code, configured rate and taxable/exempt state. It then reads the open receipt's group totals and compares them with the invoice before `CloseReceipt`. An item reply with `Res Code="0"` does not prove that the CU posted the item into the expected VAT class. A mismatch triggers cancellation and confirmation that the receipt is closed. An unconfirmed cancellation remains uncertain.

The reviewed SDK and user-supplied TSL workflow do not establish different G03 command sets for Type B and Type C. AfeyPOS stores the selected profile, but the selected profile is not CU-discovered identity. Both physical types require separate hardware acceptance tests.

### VAT and HS codes

The product's own VAT percentage selects the expected G03 rate; AfeyPOS reads the CU's actual values and does not program them. The customer-reported configuration is A=16%, B=8%, C/D/E=0%, but a saved screenshot is not live device verification. For 0% items, product tax treatment and the CU HS entry's exempt flag distinguish zero-rated, other/non-VAT and exempt items.

Product import accepts blank or NO HS CODE; import does not fail just because the HS value is absent. Fiscal signing still requires a matching HS entry on the G03. Blank HS works only when the CU has a blank-code taxable row programmed at the product's rate, normally 16%. Use the product HS picker or bulk assignment to choose an entry read from the connected CU.

For the reported error `expected A=...; CU readback A=0.00`, the CU did not add the line to class A. If the detail names `[HS missing]`, assign a CU-listed HS code or have the authorized provider program the blank-code row. If an HS is present, its device VAT rate and taxable/exempt flag must match the product. Do not resend earlier rejected invoices until each is checked in the device journal.

### Signed status and recovery

After `CloseReceipt`, AfeyPOS requires a nonzero 19-digit CU invoice number and a nonblank QR value. Missing or placeholder fields are not marked signed. A lost close response enters reconciliation. The electronic journal must be checked before any resend; the current Direct API adapter does not implement the SDK's multi-step EJ JSON data-read workflow as an automatic lookup.

Credit notes use `OpenCreditNoteWithFreeCustomerData` and require the original 19-digit CU invoice number. Direct debit-note, void and return workflows are not enabled. A POS-only return is not treated as a fiscal credit note.

`DailyReport` is the Z report and closes the fiscal day. `ReadEODAmounts` is used for a read-only totals query; AfeyPOS does not claim it prints an X report.

### Local connection

The ZFPLabServer URL is local to the shop computer (usually `http://127.0.0.1:4444`). The supplied shop TCP setup is `192.168.1.146:8000` with KeepPortOpen enabled. Keep the existing protected CU password in the integration secret store. Test is successful only when actual read-only CU commands return valid status and identity data; the ZFP HTTP service being online is not enough.

The last local read-only probe in this development session reached ZFPLabServer, but CU commands returned `ServSockConnectionFailed` / `Socket connect FAILED`. Physical Type B/Type C acceptance, live VAT/HS values, and an electronic-journal check are **NOT VERIFIED**. Restore the CU link and run Test before any controlled receipt.

See [ETR-CONNECT-TREMOL-G03.md](./ETR-CONNECT-TREMOL-G03.md) for setup details. See [ETIMS.md](./ETIMS.md) for the separate OSCU/VSCU and DigiTax integrations.

## Other TIMS devices

Add another manufacturer/model only after receiving its API/SDK and approval evidence. Document exact transport, authentication, request and response formats, status lookup, duplicate behavior and supported credit-note behavior. Add physical hardware tests for uncertain timeouts and duplicate prevention.
