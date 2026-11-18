import { whatsappClient } from '../providers/whatsapp/client';
import type { WhatsAppSendPayload } from '../providers/whatsapp/types';
import type { ProviderSendResult } from '@/types/communications';
import { logChatMessage } from './chatLogger';
import { logger } from '../logging/logger';

function summarizePayload(payload: WhatsAppSendPayload): string {
  if (payload.type === 'text') {
    return payload.text.body;
  }
  if (payload.type === 'interactive') {
    const header = payload.interactive.header?.text ? `${payload.interactive.header.text}\n` : '';
    const body = payload.interactive.body?.text || '';
    return `${header}${body}`.trim() || '[interactive message]';
  }
  if (payload.type === 'template') {
    return `[template: ${payload.template.name}]`;
  }
  return '[whatsapp message]';
}

/**
 * Sends a WhatsApp bot payload via whatsappClient.sendRaw(), logs Meta API
 * errors loudly, and records every outbound reply (or failure) into
 * `whatsapp_chat_messages` so Admin Live Chat shows full two-way transcripts.
 */
export async function sendBotMessage(payload: WhatsAppSendPayload): Promise<ProviderSendResult> {
  const result = await whatsappClient.sendRaw(payload);
  const summary = summarizePayload(payload);

  if (!result.success) {
    logger.error('whatsapp_bot_send_failed', {
      to: payload.to,
      type: payload.type,
      code: result.error?.code,
      status: result.error?.status,
      error: result.error?.message,
    });
  }

  await logChatMessage({
    phone_number: payload.to,
    direction: 'outbound',
    sender_name: 'Vyra Bot',
    message_type: payload.type,
    body: result.success
      ? summary
      : `[SEND FAILED: ${result.error?.message || 'Meta API error'}] ${summary}`,
    message_id: result.message_id,
    status: result.success ? 'sent' : 'failed',
    raw_payload: result.success
      ? { payload }
      : { payload, error: result.error },
  });

  return result;
}
