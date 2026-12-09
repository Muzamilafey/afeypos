# KRA TIMS control units

AfeyPOS stores TIMS configuration, sale/credit-note state, counters, reconciliation history, and receipt fields separately from eTIMS. TIMS has its own adapter interface, serializer, background queue, API routes, and fiscal monitor tab. It does not call the OSCU, VSCU, or DigiTax clients.

## Current support boundary

The repository does not contain an approved manufacturer API/SDK specification for a TIMS control unit. A generic ETR HTTP or folder interface is not treated as a KRA TIMS protocol. Therefore, the bundled adapter fails closed: it does not contact a device, simulate a signed invoice, or report a KRA fiscalization success. Checkout persists and completes the sale without waiting for TIMS.

The admin monitor supports transaction inspection and audited reconciliation. A manual signed record requires a CU invoice number, CU serial, receipt signature, and operator note. Receipts show `CU INFO` only for a signed, non-simulated TIMS record. The product-level fiscal exclusion is honored by TIMS and all eTIMS providers; excluded items remain on the POS sale but are omitted from fiscal payloads.

## What is needed to enable a control unit

For each supported manufacturer/model, add a dedicated driver only after receiving its API/SDK and KRA approval evidence. Document the exact transport, authentication, request and response formats, status lookup, duplicate behavior, and credit-note support. Add hardware tests against the vendor test environment or physical device, including uncertain timeouts and duplicate prevention. Until then, TIMS remains unavailable for automatic fiscalization.

See [ETIMS.md](./ETIMS.md) for the separate OSCU/VSCU and DigiTax implementations.
