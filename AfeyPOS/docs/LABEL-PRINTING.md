# Label printing

AfeyPOS label printing is under **Inventory → Label printing hub**. The hub, designer, batch queue, and template library use the same label printer setup as **Settings → Hardware**.

## Print workflow

1. Add or choose products in **Batch print queue**. Select the unit barcode and set the number of copies for each unit.
2. Select a saved template or open the print panel to choose a sticker, thermal-roll shelf tag, or A4 shelf-tag sheet.
3. Check the live preview before sending the batch. Unsupported barcodes and batches over 10,000 labels are blocked.
4. Use the browser print window for custom dimensions, promotional layouts, colors, and other saved-template options. A4 templates place multiple tags on each A4 page. The designer supports portrait or landscape pages and lets you drag each tag position; the saved layout repeats on every printed page. Direct ZPL/TSPL output uses the printer's standard 50 × 30 mm, 50 × 15 mm, or 30 × 20 mm layout.

The template library includes A4 shelf and promotional price tags alongside adhesive barcode stickers, produce tags, and wholesale case tags. Select **A4 shelf price tags** in the print panel for a quick default sheet, or customize an A4 template to set its tag size, product fields, design, and page positions.

Templates are stored per business in AfeyPOS. Viewing and printing needs `products.read`; saving or deleting a template needs `products.manage`. Print history keeps a bounded recent list with the submitted item snapshot. Direct jobs are counted as sent after the printer accepts the bytes. Browser jobs are recorded as **print windows opened** because the browser does not report whether the user completed the dialog.

For templates that include batch and expiry fields, enter the batch number and expiry date in the batch queue before printing. AfeyPOS prints the values entered for that batch; it does not infer or reserve a stock lot from the label workflow.

See [Hardware setup](HARDWARE.md) for printer connection options and [API overview](API.md) for the label endpoints.
