import { NextResponse } from 'next/server';
import { messageQueue } from '@/services/communications';
import { sendQueuedMessage } from '@/services/communications/queue/messageSender';
import { whatsappClient } from '@/services/communications/providers/whatsapp/client';
import { tryNormalizePhone } from '@/services/communications/utils/phoneNormalizer';
import { getAudiencePhones } from '@/services/communications/marketing/audienceFetcher';
import { requireAdmin } from '@/lib/adminAuth';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const runtime = 'nodejs';

interface BulkRecipient {
  name?: string;
  phone: string;
  parameters?: Record<string, string | number>;
}

interface BulkSendBody {
  template_name: string;
  parameters?: Record<string, string | number>;
  recipients?: BulkRecipient[];
  segment?: string;
  dry_run?: boolean;
  order_id?: number;
}

/**
 * Admin-only endpoint to send a WhatsApp template message to multiple recipients
 * at once — either an explicit `recipients` list (for testing) or a DB `segment`.
 */
export async function POST(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  let body: BulkSendBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body.template_name) {
    return NextResponse.json({ error: 'template_name is required' }, { status: 400 });
  }

  if (!body.recipients?.length && !body.segment) {
    return NextResponse.json(
      { error: 'Either recipients[] or segment is required' },
      { status: 400 }
    );
  }

  let targets: BulkRecipient[] = [];

  if (body.recipients?.length) {
    targets = body.recipients;
  } else if (body.segment) {
    const audience = await getAudiencePhones(body.segment);
    targets = audience
      .filter((row) => !row.opt_out && row.phone)
      .map((row) => ({ phone: row.phone }));
  }

  const normalizedTargets: Array<{ name?: string; phone: string; parameters: Record<string, string | number> }> = [];
  const skipped: Array<{ phone: string; reason: string }> = [];

  for (const t of targets) {
    const phone = tryNormalizePhone(t.phone);
    if (!phone) {
      skipped.push({ phone: t.phone, reason: 'invalid_phone' });
      continue;
    }
    normalizedTargets.push({
      name: t.name,
      phone,
      parameters: {
        ...(body.parameters ?? {}),
        ...(t.parameters ?? {}),
        ...(t.name && !t.parameters?.name && !body.parameters?.name ? { name: t.name } : {}),
      },
    });
  }

  if (body.dry_run) {
    return NextResponse.json({
      dry_run: true,
      template_name: body.template_name,
      matched: normalizedTargets.length,
      skipped,
      targets: normalizedTargets,
    });
  }

  const batchId = Date.now();
  const orderId = body.order_id ?? 0;
  const results: Array<{ name?: string; phone: string; queue_id?: string; outcome: string }> = [];

  for (const target of normalizedTargets) {
    const queued = await messageQueue.enqueue({
      order_id: orderId,
      customer_phone: target.phone,
      message_type: 'BULK_MARKETING',
      provider: 'whatsapp',
      template_name: body.template_name,
      parameters: target.parameters,
      dedupe_key: `BULK:${batchId}:${target.phone}:${body.template_name}`,
    });

    const outcome = await sendQueuedMessage(queued, whatsappClient);
    results.push({
      name: target.name,
      phone: target.phone,
      queue_id: queued.id,
      outcome,
    });
  }

  const sent = results.filter((r) => r.outcome === 'sent').length;
  const failed = results.length - sent;

  return NextResponse.json({
    total: normalizedTargets.length,
    sent,
    failed,
    skipped,
    results,
  });
}
