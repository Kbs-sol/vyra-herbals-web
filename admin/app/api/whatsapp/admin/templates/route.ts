import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/adminAuth';
import { getTemplate, resolveDeliveryStatusTemplate } from '@/services/communications/config/templates';
import { whatsappClient } from '@/services/communications/providers/whatsapp/client';
import type { EventType } from '@/types/communications';


// Force dynamic — API routes touch Supabase / cookies; static analysis at build time would try
// to import the module without runtime env vars and blow up in 'collect page data'.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

export const runtime = 'nodejs';

const STANDARD_EVENT_TYPES: EventType[] = [
  'ORDER_PLACED',
  'PAYMENT_CONFIRMED',
  'SHIPMENT_CREATED',
  'REFUND_INITIATED',
];

const DELIVERY_STATUSES = ['Picked up', 'In Transit', 'Out for Delivery', 'Delivered', 'Delivery Failed'];

function cleanEnv(val?: string): string {
  return (val ?? '').trim().replace(/^["']|["']$/g, '');
}

/**
 * GET /api/whatsapp/admin/templates
 * Read-only view of which Meta template name is currently resolved for
 * each event type, sourced live from env vars — useful for verifying a
 * config change actually took effect after a redeploy.
 */
export async function GET(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  const templates = STANDARD_EVENT_TYPES.map((type) => ({
    event_type: type,
    ...getTemplate(type),
  }));

  const deliveryTemplates = DELIVERY_STATUSES.map((status) => ({
    event_type: 'DELIVERY_STATUS_UPDATED',
    status,
    ...resolveDeliveryStatusTemplate(status),
  }));

  let metaTemplates: any[] = [];
  let metaError: string | null = null;
  let phoneHealth: {
    display_phone_number?: string;
    verified_name?: string;
    quality_rating?: string;
    messaging_limit_tier?: string;
    status?: string;
  } | null = null;
  let sentLast24h = 0;

  let wabaId = cleanEnv(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID);
  const phoneNumberId = cleanEnv(process.env.WHATSAPP_PHONE_NUMBER_ID);
  const accessToken = cleanEnv(process.env.WHATSAPP_ACCESS_TOKEN).replace(/^Bearer\s+/i, '');
  const enabledFlag = cleanEnv(process.env.WHATSAPP_ENABLED).toLowerCase() === 'true';

  const missingEnv: string[] = [];
  if (!enabledFlag) missingEnv.push('WHATSAPP_ENABLED=true');
  if (!phoneNumberId) missingEnv.push('WHATSAPP_PHONE_NUMBER_ID');
  if (!accessToken) missingEnv.push('WHATSAPP_ACCESS_TOKEN');

  // Auto-discover WABA ID from Meta token scopes if WHATSAPP_BUSINESS_ACCOUNT_ID is not configured
  if (!wabaId && accessToken) {
    try {
      const dbgRes = await fetch(
        `https://graph.facebook.com/v19.0/debug_token?input_token=${encodeURIComponent(accessToken)}`,
        { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' }
      );
      const dbgJson = await dbgRes.json().catch(() => ({}));
      const scopes = Array.isArray(dbgJson?.data?.granular_scopes)
        ? dbgJson.data.granular_scopes
        : [];
      const waScope = scopes.find(
        (s: any) =>
          (s?.scope === 'whatsapp_business_management' ||
            s?.scope === 'whatsapp_business_messaging') &&
          Array.isArray(s?.target_ids) &&
          s.target_ids.length > 0
      );
      if (waScope?.target_ids?.[0]) {
        wabaId = String(waScope.target_ids[0]);
      }
    } catch {
      // Non-fatal fallback
    }
  }

  if (wabaId && accessToken) {
    try {
      const res = await fetch(
        `https://graph.facebook.com/v19.0/${wabaId}/message_templates?fields=name,status,language,category,parameter_format,components&limit=100`,
        { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' }
      );
      const json = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(json.data)) {
        metaTemplates = json.data;
      } else {
        metaError = json?.error?.message || `HTTP ${res.status}`;
      }
    } catch (e: any) {
      metaError = e?.message || 'Meta template fetch failed';
    }
  } else if (!wabaId && accessToken) {
    metaError =
      'WHATSAPP_BUSINESS_ACCOUNT_ID is not set in Vercel env vars — using built-in template list (or type any approved Meta template name below).';
  }

  if (phoneNumberId && accessToken) {
    try {
      const res = await fetch(
        `https://graph.facebook.com/v19.0/${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier,status`,
        { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' }
      );
      const json = await res.json().catch(() => ({}));
      if (res.ok && !json?.error) {
        phoneHealth = json;
      }
    } catch {
      // Non-fatal: still return templates
    }
  }

  try {
    const { getSupabaseAdmin } = await import('@/lib/supabaseAdmin');
    const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count } = await getSupabaseAdmin()
      .from('whatsapp_messages')
      .select('id', { count: 'exact', head: true })
      .in('status', ['sent', 'delivered', 'read'])
      .gte('created_at', sinceIso);
    sentLast24h = count ?? 0;
  } catch {
    // Non-fatal
  }

  return NextResponse.json({
    whatsapp_enabled: whatsappClient.isEnabled(),
    missing_env: missingEnv,
    templates: [...templates, ...deliveryTemplates],
    meta_templates: metaTemplates,
    meta_error: metaError,
    phone_health: phoneHealth,
    sent_last_24h: sentLast24h,
  });
}
