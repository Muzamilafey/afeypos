# Tremol G03 ETR Connect setup in AfeyPOS

AfeyPOS exposes **Tremol G03 (ETR Connect: configure USB or LAN)** under **Settings → Integrations → KRA eTIMS → ETR device**. This uses the existing Tremol ZFP Lab Direct API adapter and adds the G03 physical link setup from the supplied guide.

## What the connector does

- Uses the local ZFPLabServer HTTP API (default `http://127.0.0.1:4444`) as the bridge to the G03.
- Supports serial/USB (`COM` port and baud) and TCP/IP (private LAN IP, port, protected device password).
- Calls ZFP `settings(...)` during initialization and before every sale preflight, so a restarted bridge or changed link cannot silently route a sale to a different device.
- Provides a finddevice() action in the integration form and returns only allowlisted connection/device fields. Passwords and unrelated response fields never reach the UI.
- Reads version, CU/fiscal-memory serials, device status, PLU data, VAT rates and payment slots. Before a sale it verifies the configured PLUs, VAT class mapping, status, open-receipt state, payment slot and receipt total.
- Serializes complete initialization, discovery, and sale command sequences to avoid interleaving operations through the same ZFP server in one AfeyPOS process.
- Uses the device's programmed PLUs for sale lines. The supplied guide does not name the Kenya firmware commands for buyer PIN or Trader System invoice number, so those B2B fields are not sent until the dealer provides the matching command contract.
- Marks a POS sale signed only when the close response contains a recognized KRA CU invoice number; QR/date aliases include `QR_Code_URL` and `Fiscal_Timestamp`. A plain successful Tremol receipt response is not treated as a KRA signature.
- Leaves credit notes disabled for this connector because the current integration cannot safely map the original Kenyan KRA fiscal invoice to the G03 credit-note operation.

## Configure

1. Install a supported ZFPLabServer release from Tremol or your authorized dealer on the AfeyPOS shop computer. Start one server instance only; default listener is `http://127.0.0.1:4444`.
2. Connect and power the G03. For USB, check **Windows Device Manager → Ports (COM & LPT)**. For LAN/Wi-Fi, reserve a static DHCP address for the G03 and obtain its TCP password from the dealer.
3. In AfeyPOS, create an **ETR device** integration and select **Tremol G03 (ETR Connect: configure USB or LAN)**.
4. Enter the ZFPLabServer URL. Use **Find device** to call `finddevice()` and inspect the detected COM/IP fields. This is a discovery command, not a fiscal sale.
5. Choose the same device link shown by your installation:
   - **USB / serial:** enter the detected COM port and baud rate.
   - **TCP/IP:** enter the G03 private IP and device TCP port, then put the TCP password in the encrypted secret field.
6. Enter the Tremol operator number and the operator password supplied for the unit. Enter the business KRA PIN and branch. Save; AfeyPOS encrypts operator/device passwords.
7. Press **Initialise device**. AfeyPOS applies `settings(...)`, checks the server/device, and reads the CU serial. **Test connection** applies the selected link and checks status/version/serial; it does not fiscalize a document.
8. Map each Afey product to its programmed Tremol PLU. Map each Afey KRA tax code to the matching configured device VAT class (`1`–`5`) and ensure the actual device rate matches the Afey tax setup. The KRA code mapping is `A` exempt, `B` 16%, `C` zero-rated, `D` non-VAT, `E` 8%; use the physical unit's class numbers in the Afey mapping.
9. Test with an approved controlled transaction. Confirm the displayed CU serial matches the registered G03, then check the device journal, KRA CU invoice number, QR URL, persisted AfeyPOS fiscal result, and printed receipt before enabling live use.

## Credentials and network details

- Default ZFPLabServer listener: port `4444` (change only if your installation is configured differently).
- TCP device port commonly used by the supplied guide: `34952`; enter the actual value from the dealer/device setup.
- Serial baud choices: `4800`, `9600`, `19200`, `38400`, `57600`, `115200`, `230400`.
- `devicePassword` and `operatorPass` are stored using AfeyPOS encrypted integration secrets. They are never displayed again or written to ETR request logs. Do not paste device credentials into tickets or source control.
- Keep ZFPLabServer reachable only from trusted shop computers. The Direct API uses local HTTP; do not expose its listener to the public internet.

## Recovery and capability limits

- A status read failure before `OpenReceipt` can trigger one safe link reconfiguration and status retry. PLU, VAT, serial, or payment-slot read failures stop the sale before opening a receipt; investigate them before retrying.
- A timeout during `OpenReceipt`, line entry, payment, or close may have reached the fiscal device. AfeyPOS does not blindly repeat the sale; check the G03 journal and use the fiscal transaction reconciliation page.
- If the device closes the receipt but the response lacks the KRA CU invoice number, AfeyPOS stores an uncertain result and does not print it as a signed KRA receipt. Configure response field paths only when the Kenya G03/dealer manual identifies the exact fields.
- Credit notes are not submitted through this adapter. The original fiscal reference, operation name, and device support must be confirmed for the Kenyan firmware before credit-note support can be safely enabled.
- The supplied guide does not specify the Kenya firmware command parameters for KRA invoice fields or credit notes. AfeyPOS uses the documented Tremol receipt operations and refuses unsupported credit notes. The Tremol G03/ZFPLab API is not proof that a KRA eTIMS integration is approved; confirm buyer PIN/trader invoice number, KRA signature fields, QR verification link, credit-note mapping, and KRA acceptance with the Kenyan dealer and a test unit.

## References

- Tremol's official ZFPLAB library page lists `finddevice()` support and the `settings()` command history; use the SDK/manual matching the installed server version: <https://tremol.bg/en/support/zfplab/bg/2507141400>.
- This connector follows the G03 connection commands and expected result fields supplied in the project's integration guide. Verify model/firmware-specific values with the Kenyan dealer.
