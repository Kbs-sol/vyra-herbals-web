/**
 * Google Analytics 4 Measurement Protocol (Server-Side Events)
 *
 * Why this is crucial for Vyra Herbals:
 * -------------------------------------
 * In India e-commerce, users pay through payment gateways like Easebuzz or UPI apps
 * (GPay, PhonePe, Paytm). After payment succeeds, many users close the browser tab,
 * or mobile Safari / Chrome blocks the redirect back to `/order-placed`.
 *
 * If GA4 tracking relies solely on client-side `trackEvent('Purchase')` on `/order-placed`,
 * 20-50% of completed purchases NEVER reach GA4.
 *
 * The Measurement Protocol allows our server (`/api/payment/success`, `/api/payment/reconcile`,
 * and `/api/payment/cod`) to send the `purchase` event directly to Google Analytics over HTTP.
 *
 * Docs: https://developers.google.com/analytics/devguides/collection/protocol/ga4
 */

import crypto from 'crypto';

export interface GA4Item {
  item_id: string;
  item_name: string;
  item_category?: string;
  item_brand?: string;
  price?: number;
  quantity?: number;
}

export interface GA4PurchasePayload {
  transaction_id: string;
  value: number;
  currency?: string;
  tax?: number;
  shipping?: number;
  coupon?: string;
  items: GA4Item[];
  client_id?: string;
  session_id?: string;
  user_id?: string;
}

/**
 * Generate a privacy-safe, anonymized pseudo client ID for WhatsApp users.
 * Does not send or leak raw phone numbers to Google Analytics (Zero PII).
 */
export function getAnonymizedWhatsAppClientId(phone: string): string {
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  const hash = crypto.createHash('sha256').update(`vyra_wa_${cleanPhone}`).digest('hex').slice(0, 16);
  return `wa_${hash}`;
}

/**
 * Send any arbitrary event to GA4 via Measurement Protocol.
 * Used for WhatsApp conversational funnel events (chat_started, view_catalog, add_to_cart, etc.)
 */
export async function sendGA4ServerEvent(
  eventName: string,
  clientId: string,
  params: Record<string, any> = {},
  userId?: string
): Promise<{ success: boolean; error?: string }> {
  const measurementId = process.env.NEXT_PUBLIC_GA4_ID || process.env.NEXT_PUBLIC_GOOGLE_ANALYTICS_ID || 'G-K0F7N513MS';
  const apiSecret = process.env.GA4_API_SECRET;

  if (!apiSecret) {
    return { success: false, error: 'GA4_API_SECRET missing' };
  }

  const endpoint = `https://www.google-analytics.com/mp/collect?measurement_id=${measurementId}&api_secret=${apiSecret}`;

  const body: Record<string, any> = {
    client_id: clientId,
    events: [
      {
        name: eventName,
        params,
      },
    ],
  };

  if (userId) {
    body.user_id = String(userId);
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      return { success: false, error: `HTTP ${res.status}` };
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

/**
 * Extracts the GA4 client_id and session_id from request cookies or raw cookie string.
 *
 * _ga format: GA1.1.1234567890.1600000000 -> client_id: 1234567890.1600000000
 * _ga_<CONTAINER_ID> format: GS1.1.1600000000.1.1.1600000000.0.0.0 -> session_id: 1600000000
 */
export function extractGaIds(cookieHeader?: string | null): { clientId?: string; sessionId?: string } {
  if (!cookieHeader) return {};

  let clientId: string | undefined;
  let sessionId: string | undefined;

  // Extract _ga
  const gaMatch = cookieHeader.match(/(?:^|;\s*)_ga=(?:GA\d+\.\d+\.)?([^;]+)/);
  if (gaMatch && gaMatch[1]) {
    clientId = gaMatch[1];
  }

  // Extract _ga_<CONTAINER> (e.g. _ga_K0F7N513MS)
  const gaSessionMatch = cookieHeader.match(/(?:^|;\s*)_ga_[A-Z0-9]+=(?:GS\d+\.\d+\.)?(\d+)/);
  if (gaSessionMatch && gaSessionMatch[1]) {
    sessionId = gaSessionMatch[1];
  }

  return { clientId, sessionId };
}

/**
 * Send a server-side purchase event to GA4 via Measurement Protocol.
 *
 * This function NEVER throws so it will never disrupt payment processing.
 */
export async function sendGA4ServerPurchase(payload: GA4PurchasePayload): Promise<{ success: boolean; error?: string }> {
  const measurementId = process.env.NEXT_PUBLIC_GA4_ID || process.env.NEXT_PUBLIC_GOOGLE_ANALYTICS_ID || 'G-K0F7N513MS';
  const apiSecret = process.env.GA4_API_SECRET;

  if (!apiSecret) {
    // If apiSecret is not configured, log a diagnostic once in production/dev
    if (process.env.NODE_ENV !== 'test') {
      console.warn('[GA4 Measurement Protocol] GA4_API_SECRET is not set in environment variables. Server-side GA4 purchase skipped.');
    }
    return { success: false, error: 'GA4_API_SECRET missing' };
  }

  // GA4 requires client_id. If missing from cookies, generate a pseudo client_id keyed to user or transaction.
  const clientId = payload.client_id || (payload.user_id ? `uid_${payload.user_id}` : `txn_${payload.transaction_id}`);

  const endpoint = `https://www.google-analytics.com/mp/collect?measurement_id=${measurementId}&api_secret=${apiSecret}`;

  const eventParams: Record<string, any> = {
    transaction_id: payload.transaction_id,
    value: Number(payload.value.toFixed(2)),
    currency: payload.currency || 'INR',
    items: payload.items.map((item) => ({
      item_id: String(item.item_id),
      item_name: item.item_name || 'Vyra product',
      item_category: item.item_category,
      item_brand: item.item_brand || 'Vyra Herbals',
      price: Number(item.price ?? 0),
      quantity: Number(item.quantity ?? 1),
    })),
  };

  if (payload.tax !== undefined && payload.tax > 0) eventParams.tax = Number(payload.tax);
  if (payload.shipping !== undefined && payload.shipping > 0) eventParams.shipping = Number(payload.shipping);
  if (payload.coupon) eventParams.coupon = payload.coupon;
  if (payload.session_id) eventParams.session_id = payload.session_id;

  const body: Record<string, any> = {
    client_id: clientId,
    events: [
      {
        name: 'purchase',
        params: eventParams,
      },
    ],
  };

  if (payload.user_id) {
    body.user_id = String(payload.user_id);
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`[GA4 Measurement Protocol] HTTP ${res.status}: ${errText}`);
      return { success: false, error: `HTTP ${res.status}` };
    }

    return { success: true };
  } catch (err) {
    console.warn('[GA4 Measurement Protocol] Failed to send purchase event:', (err as Error).message);
    return { success: false, error: (err as Error).message };
  }
}
