import { NextResponse } from 'next/server';
import { messageQueue } from '@/services/communications';
import { sendQueuedMessage } from '@/services/communications/queue/messageSender';
import { whatsappClient } from '@/services/communications/providers/whatsapp/client';
import { tryNormalizePhone } from '@/services/communications/utils/phoneNormalizer';
import { requireAdmin } from '@/lib/adminAuth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';


// Force dynamic — API routes touch Supabase / cookies; static analysis at build time would try
// to import the module without runtime env vars and blow up in 'collect page data'.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

export const runtime = 'nodejs';

interface ManualSendBody {
  order_id?: number | null;
  customer_phone?: string;
  phone?: string;
  template_name?: string;
  template?: string;
  parameters?: Record<string, string | number> | Array<string | number>;
  variables?: Record<string, string | number> | Array<string | number>;
  body_parameter_names?: string[];
  template_language?: string;
}

/**
 * Admin-only endpoint to manually trigger a WhatsApp send outside the
 * normal event flow — e.g. re-sending a notification a customer says they
 * never received, or sending an ad-hoc template.
 */
export async function POST(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  if (!whatsappClient.isEnabled()) {
    return NextResponse.json(
      {
        error:
          'WhatsApp Cloud API is not enabled on this server. Verify WHATSAPP_ENABLED=true, WHATSAPP_PHONE_NUMBER_ID, and WHATSAPP_ACCESS_TOKEN in Vercel.',
      },
      { status: 400 }
    );
  }

  let body: ManualSendBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const rawPhone = body.customer_phone ?? body.phone;
  const templateName = (body.template_name ?? body.template ?? '').trim();
  const rawParams = body.parameters ?? body.variables ?? [];

  if (!rawPhone || !templateName) {
    return NextResponse.json(
      { error: 'customer_phone (or phone) and template_name (or template) are required' },
      { status: 400 }
    );
  }

  const phone = tryNormalizePhone(rawPhone);
  if (!phone) {
    return NextResponse.json({ error: 'customer_phone is not a valid Indian mobile number' }, { status: 400 });
  }

  const normalizedOrderId = body.order_id && body.order_id > 0 ? body.order_id : null;
  const bodyParamNames =
    Array.isArray(body.body_parameter_names) && body.body_parameter_names.length > 0
      ? body.body_parameter_names.map((s) => String(s).trim()).filter(Boolean)
      : undefined;
  const templateLang =
    typeof body.template_language === 'string' && body.template_language.trim()
      ? body.template_language.trim()
      : undefined;

  const queued = await messageQueue.enqueue({
    order_id: normalizedOrderId,
    customer_phone: phone,
    message_type: 'MANUAL',
    provider: 'whatsapp',
    template_name: templateName,
    parameters: rawParams,
    ...(bodyParamNames ? { body_parameter_names: bodyParamNames } : {}),
    ...(templateLang ? { template_language: templateLang } : {}),
    dedupe_key: `MANUAL:${normalizedOrderId ?? phone}:${templateName}:${Date.now()}`,
  });

  const outcome = await sendQueuedMessage(queued, whatsappClient);

  if (outcome !== 'sent') {
    const { data: qRow } = await getSupabaseAdmin()
      .from('message_queue')
      .select('last_error')
      .eq('id', queued.id)
      .maybeSingle();

    return NextResponse.json(
      {
        queue_id: queued.id,
        outcome,
        error: qRow?.last_error || `WhatsApp send failed (${outcome})`,
      },
      { status: 502 }
    );
  }

  return NextResponse.json({ queue_id: queued.id, phone, outcome }, { status: 200 });
}
