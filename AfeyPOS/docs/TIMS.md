# KRA TIMS control units

AfeyPOS has a dedicated TIMS adapter, serializer, background queue, API routes, and fiscal monitor. TIMS stays separate from OSCU/VSCU and DigiTax eTIMS. The Tremol G03 adapter talks to a local ZFPLabServer Direct API and only marks a transaction signed after the G03 close reply supplies a real CU invoice number and QR value.

## Tremol G03 with ZFPLabServer

The shop PC installation inspected for this integration is ZFPLabServer 1.8.2 with Definitions 2205121054. Its local `XML` folder contains definitions for `SellPLUfromExtDB` and `SellPLUfromExtDB_HS`; it does not contain `SellPLUwithSpecifiedVAT`. The two supported item commands are selectable in the TIMS integration settings:

- **SellPLUfromExtDB** sends an explicit G03 VAT class and rate. This is the default.
- **SellPLUfromExtDB_HS** sends the HS code and relies on the HS-code tax mapping already programmed on the G03.

The legacy HS mode requires every item to carry a valid `XXXX.XX.XX` HS code. AfeyPOS compares the receipt VAT subtotals with the expected G03 groups before closing. A mismatch causes a receipt cancellation attempt and is never reported as fiscalized. Do not choose this mode until the matching HS entries and rates are programmed on the control unit.

### VAT mapping

KRA tax types and G03 VAT group letters are different mappings. AfeyPOS reads the actual G03 rates and validates the rate expected for every sale line. If several G03 groups share a rate (for example C, D, and E all at 0%), set each KRA tax type to the exact G03 group confirmed by your Tremol/KRA setup in Administration → Integrations → TIMS → Configure. AfeyPOS does not program or change G03 VAT rates.

For the reported device setup, the observed rates are G03 A=16%, B=8%, C/D/E=0%. This makes standard 16% and 8% groups identifiable by rate; the exempt, zero-rated, and non-VAT KRA types still need their exact C/D/E mapping confirmed. A mismatched mapping blocks before a receipt is opened.

### Signed status and recovery

An item command returning `Res Code="0"` only means the line was accepted. It does not prove the receipt was closed or signed. The old POS excerpt supplied for this work shows `SellPLUfromExtDB_HS` returning Code 0, but its reported `InvoiceNum` is nineteen zeroes and its QR value is blank. AfeyPOS treats that answer as uncertain, never signed.

After `CloseReceipt`, AfeyPOS requires a nonzero 19-digit CU invoice number and a nonblank QR value. If the close response is lost, missing, or placeholder data, the sale goes to reconciliation. The G03 electronic journal must be checked before any retry because ZFPLabServer does not expose a verified direct invoice lookup in this integration.

### Local connection

The ZFPLabServer URL is local to the till computer (usually `http://127.0.0.1:4444`). Keep the configured device link unchanged when using the existing TCP connection (`192.168.1.146:8000`, KeepPortOpen enabled). The TCP password remains in the integration's protected secret storage. The read-only Test/Read serial actions do not open or fiscalize a receipt.

The installed definitions are vendor files and are not modified by AfeyPOS. Tremol documents ZFPLabServer as the Direct API translating requests through its server definitions and publishes its ZFPLAB libraries and version information at [Tremol ZFPLAB libraries](https://tremol.bg/en/support/zfplab/bg/2005141555).

## Other TIMS devices

For another manufacturer/model, add a dedicated driver only after receiving its API/SDK and KRA approval evidence. Document the exact transport, authentication, request and response formats, status lookup, duplicate behavior, and credit-note support. Add hardware checks against the vendor test environment or physical device, including uncertain timeouts and duplicate prevention.

See [ETIMS.md](./ETIMS.md) for the separate OSCU/VSCU and DigiTax implementations.
