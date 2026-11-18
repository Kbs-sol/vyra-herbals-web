import { NextResponse } from 'next/server';
import { whatsappClient } from '@/services/communications/providers/whatsapp/client';
import { verifyWebhookHandshake } from '@/services/communications/providers/whatsapp/webhookHandler';
import { updateDeliveryStatusByMessageId } from '@/services/communications/logging/messageLogger';
import { logInboundMessage } from '@/services/communications/logging/inboundLogger';
import { logChatMessage, updateChatMessageStatus } from '@/services/communications/bot/chatLogger';
import { logger } from '@/services/communications/logging/logger';

// Force dynamic — API routes touch Supabase / cookies; static analysis at build time would try
// to import the module without runtime env vars and blow up in 'collect page data'.
export const dynamic = 'force-dynamic';
export const revalidate = 0;

export const runtime = 'nodejs'; // crypto signature verification needs the Node runtime, not edge

/**
 * GET /api/webhooks/whatsapp
 * One-time verification handshake Meta performs when you register/update
 * the webhook URL in the App Dashboard (Webhooks > WhatsApp Business Account).
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const challenge = verifyWebhookHandshake({
    mode: searchParams.get('hub.mode'),
    token: searchParams.get('hub.verify_token'),
    challenge: searchParams.get('hub.challenge'),
  });

  if (challenge === null) {
    return new NextResponse('Forbidden', { status: 403 });
  }

  // Meta expects the raw challenge string back, not JSON.
  return new NextResponse(challenge, { status: 200 });
}

/**
 * POST /api/webhooks/whatsapp
 * Delivery/read status updates from Meta. Must verify the HMAC signature
 * against the RAW body before parsing — hence reading req.text() first
 * instead of req.json().
 */
export async function POST(req: Request) {
  const rawBody = await req.text();
  const signature = req.headers.get('x-hub-signature-256');

  if (!whatsappClient.verifyWebhook({ payload: rawBody, signatureHeader: signature })) {
    logger.warn('whatsapp_webhook_signature_invalid', {});
    return new NextResponse('Invalid signature', { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return new NextResponse('Invalid JSON', { status: 400 });
  }

  const updates = whatsappClient.parseWebhookEvent(body);
  const incomingMessages = whatsappClient.parseIncomingMessages(body);

  // 1. Process Status Updates
  for (const update of updates) {
    const targetStatus =
      update.status === 'sent' ? null : (update.status as 'delivered' | 'read' | 'failed');

    if (!targetStatus) continue;

    // Update 1-1 chat messages status for the admin inbox UI
    await updateChatMessageStatus(update.message_id, targetStatus);

    const matched = await updateDeliveryStatusByMessageId(
      update.message_id,
      targetStatus,
      new Date(Number(update.timestamp) * 1000),
      update.error?.message
    );

    if (!matched) {
      logger.warn('whatsapp_webhook_orphaned_status_update', {
        message_id: update.message_id,
        status: update.status,
      });
    }
  }

  // 2. Persist inbound messages to whatsapp_chat_messages so the admin inbox can render them.
  //    Each insert is fast; we log and continue even if it fails so the bot always gets its messages.
  if (incomingMessages.length > 0) {
    await Promise.allSettled(
      incomingMessages.map(async (m: any) => {
        try {
          if (['unsupported', 'system', 'ephemeral', 'request_welcome'].includes(m.type)) {
            return;
          }

          let body = '';
          if (m.type === 'text' && m.text?.body) body = m.text.body;
          else if (m.type === 'interactive') {
            const btn = m.interactive?.button_reply;
            const list = m.interactive?.list_reply;
            if (btn?.title) body = `Button: ${btn.title}`;
            else if (list?.title) body = `List: ${list.title}`;
          } else if (m.type === 'button' && (m.button?.text || m.button?.payload)) {
            body = m.button.text || m.button.payload;
          } else if (m.type === 'reaction') {
            body = m.reaction?.emoji ? `[reaction: ${m.reaction.emoji}]` : '[reaction removed]';
          } else if (m.type === 'sticker') body = '[sticker]';
          else if (m.type === 'location') {
            const loc = m.location?.name || m.location?.address || '';
            body = loc ? `[location] ${loc}` : '[location shared]';
          } else if (m.type === 'contacts') body = '[contact shared]';
          else if (m.type === 'image') body = m.image?.caption ? `[image] ${m.image.caption}` : '[image]';
          else if (m.type === 'audio') body = '[audio]';
          else if (m.type === 'video') body = m.video?.caption ? `[video] ${m.video.caption}` : '[video]';
          else if (m.type === 'document') body = `[document] ${m.document?.filename || ''}`.trim();
          else if (m.type === 'order') body = '[cart submitted]';
          else body = `[${m.type || 'message'}]`;

          await Promise.allSettled([
            logChatMessage({
              phone_number: m.from,
              direction: 'inbound',
              sender_name: m.profileName || 'Customer',
              message_type: m.type || 'text',
              body,
              raw_payload: m,
            }),
            logInboundMessage(m),
          ]);
        } catch (err: any) {
          logger.error('inbound_log_failed', { error: err?.message, from: m?.from });
        }
      })
    );
  }

  // 3. Process Incoming Messages (Conversational Bot)
  // Must be awaited in serverless environments (Vercel) — returning a response
  // freezes the Lambda execution context immediately, aborting un-awaited promises.
  if (incomingMessages.length > 0) {
    try {
      const { processIncomingMessages } = await import('@/services/communications/bot/botEngine');
      await processIncomingMessages(incomingMessages);
    } catch (err: any) {
      logger.error('whatsapp_bot_processing_error', { error: err?.message });
    }
  }

  return NextResponse.json({ 
    received_updates: updates.length,
    received_messages: incomingMessages.length 
  });
}
