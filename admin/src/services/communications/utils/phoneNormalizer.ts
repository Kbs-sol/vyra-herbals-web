/**
 * Normalizes Indian phone numbers into the E.164-without-plus format
 * WhatsApp's Cloud API expects (e.g. "919876543210").
 */

import { ValidationError } from './errors';

const INDIA_COUNTRY_CODE = '91';

/**
 * Strips everything except digits.
 */
function digitsOnly(input: string): string {
  return input.replace(/\D/g, '');
}

/**
 * Normalizes a raw phone number string into WhatsApp's expected format.
 * Accepts inputs like:
 *   "9876543210"      -> "919876543210"
 *   "09876543210"     -> "919876543210"
 *   "+91 98765 43210"  -> "919876543210"
 *   "91-9876543210"   -> "919876543210"
 *
 * Throws ValidationError for anything that isn't a plausible 10-digit
 * Indian mobile number.
 */
export function normalizePhone(raw: string): string {
  if (!raw || typeof raw !== 'string') {
    throw new ValidationError('Phone number is missing or not a string');
  }

  let prepared = raw.trim();

  // Strip trailing ".0" / ".00" produced by Excel/CSV numeric exports (e.g. "9876543210.0")
  if (/^[+]?\d+\.0+$/.test(prepared)) {
    prepared = prepared.replace(/\.0+$/, '');
  }

  // Handle scientific notation (e.g. "9.87654321e+09" vs Excel-truncated "9.87654E+09")
  const sciMatch = prepared.match(/^[+]?(\d+)(?:\.(\d+))?[eE][+]?(\d+)$/);
  if (sciMatch) {
    const sigDigits = `${sciMatch[1]}${sciMatch[2] ?? ''}`;
    if (sigDigits.length < 10) {
      throw new ValidationError(
        `Excel truncated "${raw}" to scientific notation — upload the original .xlsx file or format the column as Text/Number`
      );
    }
    const numeric = Number(prepared);
    if (!Number.isFinite(numeric)) {
      throw new ValidationError(`Invalid Indian mobile number: "${raw}"`);
    }
    prepared = String(Math.round(numeric));
  }

  let digits = digitsOnly(prepared);

  // Strip a single leading trunk-prefix zero: "09876543210" -> "9876543210"
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  // Already has country code: "919876543210"
  if (digits.length === 12 && digits.startsWith(INDIA_COUNTRY_CODE)) {
    digits = digits.slice(2);
  }

  // Handle "0919876543210" (13 digits) or "00919876543210" (14 digits)
  if (digits.length === 13 && digits.startsWith('0' + INDIA_COUNTRY_CODE)) {
    digits = digits.slice(3);
  }
  if (digits.length === 14 && digits.startsWith('00' + INDIA_COUNTRY_CODE)) {
    digits = digits.slice(4);
  }

  if (digits.length !== 10 || !/^[6-9]/.test(digits)) {
    throw new ValidationError(`Invalid Indian mobile number: "${raw}"`);
  }

  return `${INDIA_COUNTRY_CODE}${digits}`;
}

/**
 * Same as normalizePhone but returns null instead of throwing — useful in
 * handlers where an invalid phone should skip the send rather than blow up
 * the whole event pipeline.
 */
export function tryNormalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return normalizePhone(raw);
  } catch {
    return null;
  }
}
