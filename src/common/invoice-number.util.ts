import * as crypto from 'crypto';

/**
 * Generates a unique, unpredictable invoice number (e.g. `INV-2026-A3F9B2C1`).
 */
export function generateInvoiceNumber(prefix = 'INV'): string {
  const year = new Date().getFullYear();
  const rand = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${year}-${rand}`;
}
