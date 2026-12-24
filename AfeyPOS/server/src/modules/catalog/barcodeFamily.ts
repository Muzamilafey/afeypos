/** Barcode sharing is limited to products whose first name token and stock base unit match. */
export function productBarcodeFamily(name: string): string {
  const first = name.trim().split(/\s+/u)[0] ?? '';
  return first.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function relatedBarcodeProducts(a: { name: string; baseUnit: string }, b: { name: string; baseUnit: string }): boolean {
  const familyA = productBarcodeFamily(a.name);
  return Boolean(familyA) && familyA === productBarcodeFamily(b.name) && a.baseUnit.toLowerCase() === b.baseUnit.toLowerCase();
}
