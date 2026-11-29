import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminAuth } from '@/utils/adminAuth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { normalizePhone, tryNormalizePhone } from '@/services/communications/utils/phoneNormalizer';
import { whatsappClient } from '@/services/communications/providers/whatsapp/client';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const QUERY_CHUNK_SIZE = 120;

interface InputRecipient {
  name?: string;
  phone?: string;
}

function cleanEnv(val?: string): string {
  return (val ?? '').trim().replace(/^["']|["']$/g, '');
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function tierToDailyLimit(tier?: string): number {
  switch (tier) {
    case 'TIER_250':
    case 'TIER_50':
      return 250;
    case 'TIER_1K':
      return 1000;
    case 'TIER_2K':
      return 2000;
    case 'TIER_10K':
      return 10000;
    case 'TIER_100K':
      return 100000;
    case 'UNLIMITED':
      return 250000;
    default:
      return 250; // Safe conservative default when unverified or unknown
  }
}

function sanitizeName(raw: unknown, fallback: string): string {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 60);
}

/**
 * POST /api/whatsapp/admin/bulk/check
 * Pre-flight Meta WhatsApp anti-ban compliance audit for uploaded Excel/CSV recipients:
 * - Normalizes & deduplicates Indian mobile numbers
 * - Blocks any user with marketing_opt_out = true (users / historical_leads)
 * - Enforces configurable frequency cooldown (default 14 days) across users, leads & whatsapp_messages
 * - Reports live WABA quality rating, messaging tier, 24h usage & safe remaining capacity
 */
export async function POST(req: NextRequest) {
  if (!(await verifyAdminAuth(req))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json();
    const rows: InputRecipient[] = Array.isArray(body.recipients) ? body.recipients : [];
    const cooldownDays = Math.max(0, Math.min(90, Number(body.cooldown_days ?? 14)));
    const fallbackName = sanitizeName(body.fallback_name, 'Valued Customer');

    const db = getSupabaseAdmin();

    // 1. Normalize & deduplicate
    const seenPhones = new Set<string>();
    const normalizedRows: Array<{ phone: string; name: string; rawPhone: string }> = [];
    const excludedDuplicate: Array<{ phone: string; name: string }> = [];
    const invalidRows: Array<{ rawPhone: string; name: string; reason: string }> = [];

    for (const r of rows) {
      const rawPhone = String(r?.phone ?? '').trim();
      const name = sanitizeName(r?.name, fallbackName);
      if (!rawPhone) {
        invalidRows.push({ rawPhone: '(blank)', name, reason: 'Missing phone number' });
        continue;
      }

      // Detect US (+1) numbers explicitly since Meta restricts marketing templates to US recipients
      const digitsOnly = rawPhone.replace(/\D/g, '');
      if (rawPhone.startsWith('+1') || (digitsOnly.length === 11 && digitsOnly.startsWith('1'))) {
        invalidRows.push({ rawPhone, name, reason: 'Meta blocks marketing templates to US (+1) numbers' });
        continue;
      }

      let norm: string;
      try {
        norm = normalizePhone(rawPhone);
      } catch (normErr: any) {
        invalidRows.push({
          rawPhone,
          name,
          reason: normErr?.message || 'Invalid Indian mobile number (expected 10 digits starting with 6-9)',
        });
        continue;
      }

      if (seenPhones.has(norm)) {
        excludedDuplicate.push({ phone: norm, name });
        continue;
      }
      seenPhones.add(norm);
      normalizedRows.push({ phone: norm, name, rawPhone });
    }

    // 2. Check opt-out & frequency cap tables using chunked .in() queries to avoid PostgREST URI limits
    const optedOutSet = new Set<string>();
    const recentSentMap = new Map<string, string>(); // phone -> latest ISO timestamp

    if (normalizedRows.length > 0) {
      const allNorm = normalizedRows.map((r) => r.phone);
      const allTenDigit = allNorm.map((p) => p.slice(-10));
      const allCandidates = Array.from(new Set([...allNorm, ...allTenDigit]));

      for (const batch of chunkArray(allCandidates, QUERY_CHUNK_SIZE)) {
        const [{ data: usersData }, { data: leadsData }] = await Promise.all([
          db
            .from('users')
            .select('phone, marketing_opt_out, last_marketing_sent_at')
            .in('phone', batch),
          db
            .from('historical_leads')
            .select('mobile_number, marketing_opt_out, last_marketing_sent_at')
            .in('mobile_number', batch),
        ]);

        for (const u of usersData || []) {
          const norm = tryNormalizePhone(u.phone);
          if (!norm) continue;
          if (u.marketing_opt_out) optedOutSet.add(norm);
          if (u.last_marketing_sent_at) {
            const prev = recentSentMap.get(norm);
            if (!prev || new Date(u.last_marketing_sent_at) > new Date(prev)) {
              recentSentMap.set(norm, u.last_marketing_sent_at);
            }
          }
        }

        for (const l of leadsData || []) {
          const norm = tryNormalizePhone(l.mobile_number);
          if (!norm) continue;
          if (l.marketing_opt_out) optedOutSet.add(norm);
          if (l.last_marketing_sent_at) {
            const prev = recentSentMap.get(norm);
            if (!prev || new Date(l.last_marketing_sent_at) > new Date(prev)) {
              recentSentMap.set(norm, l.last_marketing_sent_at);
            }
          }
        }
      }

      if (cooldownDays > 0) {
        const cooldownSinceIso = new Date(
          Date.now() - cooldownDays * 24 * 60 * 60 * 1000
        ).toISOString();

        for (const batch of chunkArray(allNorm, QUERY_CHUNK_SIZE)) {
          const { data: recentPromoLogs } = await db
            .from('whatsapp_messages')
            .select('customer_phone, created_at')
            .eq('message_type', 'MANUAL')
            .in('status', ['sent', 'delivered', 'read'])
            .in('customer_phone', batch)
            .gte('created_at', cooldownSinceIso);

          for (const m of recentPromoLogs || []) {
            const norm = tryNormalizePhone(m.customer_phone);
            if (!norm) continue;
            const prev = recentSentMap.get(norm);
            if (!prev || new Date(m.created_at) > new Date(prev)) {
              recentSentMap.set(norm, m.created_at);
            }
          }
        }
      }
    }

    const cooldownCutoffMs =
      cooldownDays > 0 ? Date.now() - cooldownDays * 24 * 60 * 60 * 1000 : 0;

    const eligible: Array<{ phone: string; name: string }> = [];
    const excludedOptOut: Array<{ phone: string; name: string }> = [];
    const excludedCooldown: Array<{ phone: string; name: string; last_sent_at: string }> = [];

    for (const r of normalizedRows) {
      if (optedOutSet.has(r.phone)) {
        excludedOptOut.push({ phone: r.phone, name: r.name });
        continue;
      }
      const lastSent = recentSentMap.get(r.phone);
      if (cooldownDays > 0 && lastSent && new Date(lastSent).getTime() >= cooldownCutoffMs) {
        excludedCooldown.push({ phone: r.phone, name: r.name, last_sent_at: lastSent });
        continue;
      }
      eligible.push({ phone: r.phone, name: r.name });
    }

    // 3. Check 24h outbound volume & live Meta phone health
    const since24hIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count: sentLast24hCount } = await db
      .from('whatsapp_messages')
      .select('id', { count: 'exact', head: true })
      .in('status', ['sent', 'delivered', 'read'])
      .gte('created_at', since24hIso);

    const sentLast24h = sentLast24hCount ?? 0;

    let phoneHealth: {
      display_phone_number?: string;
      verified_name?: string;
      quality_rating?: string;
      messaging_limit_tier?: string;
      status?: string;
    } | null = null;

    const phoneNumberId = cleanEnv(process.env.WHATSAPP_PHONE_NUMBER_ID);
    const accessToken = cleanEnv(process.env.WHATSAPP_ACCESS_TOKEN).replace(/^Bearer\s+/i, '');
    const enabledFlag = cleanEnv(process.env.WHATSAPP_ENABLED).toLowerCase() === 'true';

    const missingEnv: string[] = [];
    if (!enabledFlag) missingEnv.push('WHATSAPP_ENABLED=true');
    if (!phoneNumberId) missingEnv.push('WHATSAPP_PHONE_NUMBER_ID');
    if (!accessToken) missingEnv.push('WHATSAPP_ACCESS_TOKEN');

    if (phoneNumberId && accessToken) {
      try {
        const res = await fetch(
          `https://graph.facebook.com/v19.0/${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier,status`,
          { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store' }
        );
        const json = await res.json().catch(() => ({}));
        if (res.ok && !json?.error) phoneHealth = json;
      } catch {
        // Non-fatal
      }
    }

    const tierLimit = tierToDailyLimit(phoneHealth?.messaging_limit_tier);
    // Reserve 20% headroom for transactional order/bot messages
    const safeDailyCap = Math.max(0, Math.floor(tierLimit * 0.8));
    const safeRemaining24h = Math.max(0, safeDailyCap - sentLast24h);

    return NextResponse.json({
      success: true,
      whatsapp_enabled: whatsappClient.isEnabled(),
      missing_env: missingEnv,
      total_uploaded: rows.length,
      eligible,
      excluded_opt_out: excludedOptOut,
      excluded_cooldown: excludedCooldown,
      excluded_duplicate: excludedDuplicate,
      invalid: invalidRows,
      sent_last_24h: sentLast24h,
      tier_limit: tierLimit,
      safe_daily_cap: safeDailyCap,
      safe_remaining_24h: safeRemaining24h,
      phone_health: phoneHealth,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Compliance check failed' }, { status: 500 });
  }
}
