import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminAuth } from '@/utils/adminAuth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { messageQueue } from '@/services/communications';
import { whatsappClient } from '@/services/communications/providers/whatsapp/client';
import { sendQueuedMessage } from '@/services/communications/queue/messageSender';
import { tryNormalizePhone } from '@/services/communications/utils/phoneNormalizer';
import { logger } from '@/services/communications/logging/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Meta errors that must halt a bulk campaign immediately to protect WABA quality & avoid bans
const CIRCUIT_BREAKER_CODES = ['131048', '131031', '135000', '190', '132001', '132000'];

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sanitizeParam(val: unknown, fallback = '-'): string {
  const s = String(val ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (s || fallback).slice(0, 200);
}

/**
 * GET /api/whatsapp/admin/bulk/send-batch
 * Returns persisted campaign history from Supabase.
 */
export async function GET(req: NextRequest) {
  if (!(await verifyAdminAuth(req))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const db = getSupabaseAdmin();
    const { data, error } = await db
      .from('campaigns')
      .select('id, name, template_name, audience_segment, audience_count, sent_count, failed_count, opt_out_excluded, freq_cap_excluded, status, created_at, sent_at')
      .order('created_at', { ascending: false })
      .limit(30);

    if (error) {
      return NextResponse.json({ success: true, campaigns: [], note: error.message });
    }
    return NextResponse.json({ success: true, campaigns: data || [] });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to load history' }, { status: 500 });
  }
}

/**
 * POST /api/whatsapp/admin/bulk/send-batch
 * Paced, circuit-breaker-protected bulk promotional sender:
 * - action="init": creates campaign audit record in Supabase
 * - action="send_chunk": sends <= 10 recipients with randomized human-like jitter (1.5s-3.5s/msg),
 *   sets {customer_name} as {{1}} (plus optional extra template variables), enforces opt-out,
 *   updates frequency cap timestamps, and halts automatically on Meta spam/cap signals.
 * - action="finalize": marks campaign sent/failed with final counts.
 */
export async function POST(req: NextRequest) {
  if (!(await verifyAdminAuth(req))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json();
    const action = body?.action;
    const db = getSupabaseAdmin();

    if (action === 'init') {
      if (!whatsappClient.isEnabled()) {
        return NextResponse.json(
          {
            error:
              'WhatsApp Cloud API is disabled or missing credentials on this server. Check WHATSAPP_ENABLED=true, WHATSAPP_PHONE_NUMBER_ID, and WHATSAPP_ACCESS_TOKEN in Vercel.',
          },
          { status: 400 }
        );
      }

      const campaignName = sanitizeParam(body.campaign_name, `Promo Blast ${new Date().toLocaleDateString('en-IN')}`);
      const templateName = sanitizeParam(body.template_name, '');
      if (!templateName) {
        return NextResponse.json({ error: 'template_name is required' }, { status: 400 });
      }

      const idempotencyKey =
        typeof body.idempotency_key === 'string' && body.idempotency_key.trim()
          ? body.idempotency_key.trim()
          : `BULK:${templateName}:${Date.now()}`;

      const { data: campaign, error } = await db
        .from('campaigns')
        .insert({
          name: campaignName,
          template_name: templateName,
          audience_segment: 'excel_csv_upload',
          audience_count: Number(body.audience_count) || 0,
          opt_out_excluded: Number(body.opt_out_excluded) || 0,
          freq_cap_excluded: Number(body.freq_cap_excluded) || 0,
          status: 'sending',
          idempotency_key: idempotencyKey,
        })
        .select('id')
        .single();

      if (error || !campaign) {
        return NextResponse.json(
          { error: `Failed to initialize campaign: ${error?.message || 'unknown error'}` },
          { status: 500 }
        );
      }

      return NextResponse.json({ success: true, campaign_id: campaign.id });
    }

    if (action === 'send_chunk') {
      if (!whatsappClient.isEnabled()) {
        return NextResponse.json(
          {
            error:
              'WhatsApp Cloud API is disabled or missing credentials on this server. Check WHATSAPP_ENABLED=true, WHATSAPP_PHONE_NUMBER_ID, and WHATSAPP_ACCESS_TOKEN in Vercel.',
          },
          { status: 400 }
        );
      }

      const campaignId = Number(body.campaign_id);
      const templateName = sanitizeParam(body.template_name, '');
      const fallbackName = sanitizeParam(body.fallback_name, 'Valued Customer');
      const includeNameParam = body.include_name_param !== false;
      const bodyParamNames: string[] | undefined =
        Array.isArray(body.body_parameter_names) && body.body_parameter_names.length > 0
          ? body.body_parameter_names.map((n: unknown) => sanitizeParam(n, '')).filter(Boolean)
          : undefined;
      const templateLanguage =
        typeof body.template_language === 'string' && body.template_language.trim()
          ? body.template_language.trim()
          : undefined;
      const extraParameters: string[] = Array.isArray(body.extra_parameters)
        ? body.extra_parameters.map((p: unknown) => sanitizeParam(p))
        : [];
      const baseDelayMs = Math.max(1000, Math.min(5000, Number(body.delay_ms ?? 2200)));
      const chunkRecipients: Array<{ phone: string; name: string }> = Array.isArray(body.recipients)
        ? body.recipients.slice(0, 10)
        : [];

      if (!campaignId || !templateName || chunkRecipients.length === 0) {
        return NextResponse.json(
          { error: 'campaign_id, template_name, and non-empty recipients chunk required' },
          { status: 400 }
        );
      }

      // Server-side opt-out guard (never trust client list alone)
      const normalizedChunk = chunkRecipients
        .map((r) => ({
          phone: tryNormalizePhone(r.phone),
          name: sanitizeParam(r.name, fallbackName),
          rawPhone: r.phone,
        }));

      const validPhones = normalizedChunk.map((r) => r.phone).filter(Boolean) as string[];
      const tenDigits = validPhones.map((p) => p.slice(-10));
      const allLookup = Array.from(new Set([...validPhones, ...tenDigits]));

      const optedOutSet = new Set<string>();
      if (allLookup.length > 0) {
        const [{ data: uOut }, { data: lOut }] = await Promise.all([
          db.from('users').select('phone').in('phone', allLookup).eq('marketing_opt_out', true),
          db.from('historical_leads').select('mobile_number').in('mobile_number', allLookup).eq('marketing_opt_out', true),
        ]);
        for (const u of uOut || []) {
          const n = tryNormalizePhone(u.phone);
          if (n) optedOutSet.add(n);
        }
        for (const l of lOut || []) {
          const n = tryNormalizePhone(l.mobile_number);
          if (n) optedOutSet.add(n);
        }
      }

      const results: Array<{ phone: string; name: string; status: 'sent' | 'failed' | 'opted_out' | 'skipped'; error?: string }> = [];
      let halted = false;
      let haltReason = '';
      let consecutiveFailures = 0;

      for (let i = 0; i < normalizedChunk.length; i++) {
        const item = normalizedChunk[i];
        if (!item.phone) {
          results.push({ phone: item.rawPhone, name: item.name, status: 'skipped', error: 'Invalid mobile number' });
          continue;
        }

        if (optedOutSet.has(item.phone)) {
          await db.from('campaign_recipients').upsert(
            {
              campaign_id: campaignId,
              customer_phone: item.phone,
              customer_name: item.name,
              send_status: 'opted_out',
            },
            { onConflict: 'campaign_id,customer_phone' }
          );
          results.push({ phone: item.phone, name: item.name, status: 'opted_out', error: 'Customer opted out (STOP)' });
          continue;
        }

        try {
          await db.from('campaign_recipients').upsert(
            {
              campaign_id: campaignId,
              customer_phone: item.phone,
              customer_name: item.name,
              send_status: 'pending',
            },
            { onConflict: 'campaign_id,customer_phone' }
          );

          // Put recipient's name as first template parameter {{1}} (unless template has 0 placeholders)
          const orderedParameters = includeNameParam ? [item.name, ...extraParameters] : extraParameters;

          const queued = await messageQueue.enqueue({
            order_id: null,
            customer_phone: item.phone,
            message_type: 'MANUAL',
            provider: 'whatsapp',
            template_name: templateName,
            parameters: orderedParameters,
            ...(bodyParamNames && bodyParamNames.length === orderedParameters.length
              ? { body_parameter_names: bodyParamNames }
              : {}),
            ...(templateLanguage ? { template_language: templateLanguage } : {}),
            dedupe_key: `CAMPAIGN:${campaignId}:${item.phone}`,
          });

          const outcome = await sendQueuedMessage(queued, whatsappClient);

          if (outcome === 'sent') {
            consecutiveFailures = 0;
            try {
              await db
                .from('campaign_recipients')
                .update({ send_status: 'sent' })
                .eq('campaign_id', campaignId)
                .eq('customer_phone', item.phone);

              // Update 14-day frequency cap tracking on users & historical_leads
              const nowIso = new Date().toISOString();
              const ten = item.phone.slice(-10);
              const { data: userMatch } = await db
                .from('users')
                .select('id, campaign_count_14d')
                .or(`phone.eq.${item.phone},phone.eq.${ten}`)
                .maybeSingle();

              if (userMatch?.id) {
                await db
                  .from('users')
                  .update({
                    last_marketing_sent_at: nowIso,
                    campaign_count_14d: (userMatch.campaign_count_14d || 0) + 1,
                  })
                  .eq('id', userMatch.id);
              }

              await db
                .from('historical_leads')
                .update({ last_marketing_sent_at: nowIso })
                .or(`mobile_number.eq.${item.phone},mobile_number.eq.${ten}`);
            } catch (bookkeepErr: any) {
              logger.warn('bulk_post_send_bookkeeping_error', {
                campaign_id: campaignId,
                phone: item.phone,
                error: bookkeepErr?.message,
              });
            }

            results.push({ phone: item.phone, name: item.name, status: 'sent' });
          } else {
            consecutiveFailures++;
            const { data: qRow } = await db
              .from('message_queue')
              .select('last_error')
              .eq('id', queued.id)
              .maybeSingle();
            const errMsg = qRow?.last_error || `Failed (${outcome})`;

            await db
              .from('campaign_recipients')
              .update({ send_status: 'failed' })
              .eq('campaign_id', campaignId)
              .eq('customer_phone', item.phone);

            results.push({ phone: item.phone, name: item.name, status: 'failed', error: errMsg });

            const matchedBreaker = CIRCUIT_BREAKER_CODES.find((c) => errMsg.includes(c));
            if (matchedBreaker) {
              halted = true;
              haltReason = `Meta returned critical protection code #${matchedBreaker}: ${errMsg}`;
              break;
            }
            if (consecutiveFailures >= 3 && errMsg.includes('131049')) {
              halted = true;
              haltReason = 'Multiple consecutive #131049 frequency-cap blocks detected. Paused automatically to protect WABA quality rating.';
              break;
            }
          }
        } catch (err: any) {
          consecutiveFailures++;
          logger.error('bulk_chunk_send_error', { campaign_id: campaignId, phone: item.phone, error: err?.message });
          results.push({ phone: item.phone, name: item.name, status: 'failed', error: err?.message || 'Send error' });
          if (consecutiveFailures >= 5) {
            halted = true;
            haltReason = `Stopped after 5 consecutive errors: ${err?.message || 'unknown error'}`;
            break;
          }
        }

        // Randomized anti-spam pacing jitter between messages
        if (i < normalizedChunk.length - 1) {
          const jitter = Math.floor(Math.random() * 800);
          await sleep(baseDelayMs + jitter);
        }
      }

      return NextResponse.json({
        success: true,
        halted,
        halt_reason: haltReason || null,
        results,
      });
    }

    if (action === 'finalize') {
      const campaignId = Number(body.campaign_id);
      if (!campaignId) {
        return NextResponse.json({ error: 'campaign_id required' }, { status: 400 });
      }
      const status = ['sent', 'failed', 'cancelled'].includes(body.status) ? body.status : 'sent';
      await db
        .from('campaigns')
        .update({
          status,
          sent_count: Number(body.sent_count) || 0,
          failed_count: Number(body.failed_count) || 0,
          opt_out_excluded: Number(body.opt_out_excluded) || 0,
          freq_cap_excluded: Number(body.freq_cap_excluded) || 0,
          sent_at: new Date().toISOString(),
        })
        .eq('id', campaignId);

      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err: any) {
    logger.error('bulk_send_batch_error', { error: err?.message });
    return NextResponse.json({ error: err?.message || 'Bulk send error' }, { status: 500 });
  }
}
