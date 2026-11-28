import { sendBotMessage } from '../botMessenger';
import { updateSession, type WhatsAppSession } from '../sessionManager';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { sendGA4ServerEvent, getAnonymizedWhatsAppClientId } from '@/utils/ga4MeasurementProtocol';

async function sendText(to: string, text: string) {
  await sendBotMessage({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } });
}

function validateAddress(text: string): { valid: boolean; reason?: string } {
  if (text.length < 20) return { valid: false, reason: 'Address seems too short. Please include your full address with pincode.' };
  if (!/\d/.test(text)) return { valid: false, reason: 'Please include your house/flat number in the address.' };
  if (text.split(' ').filter(w => w.length > 2).length < 4) return { valid: false, reason: 'Please provide a complete address with street, city, and pincode.' };
  return { valid: true };
}

export async function handleAddressInput(from: string, addressText: string, session: WhatsAppSession) {
  const validation = validateAddress(addressText);
  if (!validation.valid) {
    await sendText(from, `❌ ${validation.reason}\n\nExample format:\n12 MG Road, Banjara Hills\nHyderabad, Telangana - 500034`);
    return;
  }

  // Store address draft and show confirmation
  await updateSession(from, {
    state: 'CONFIRMING_ADDRESS',
    context: { ...session.context, address_draft: addressText }
  });

  await sendBotMessage({
    messaging_product: 'whatsapp',
    to: from,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: `📍 *Delivery address:*\n\n${addressText}\n\nIs this correct?` },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'CONFIRM_ADDRESS', title: '✅ Yes, Confirm' } },
          { type: 'reply', reply: { id: 'EDIT_ADDRESS', title: '\u270f\ufe0f Edit Address' } },
        ]
      }
    }
  });
}

export async function handleConfirmAddress(from: string, session: WhatsAppSession) {
  const address = session.context?.address_draft;
  const draftOrderId = session.context?.draft_order_id;

  if (!address || !draftOrderId) {
    await updateSession(from, { state: 'IDLE', context: {} });
    await sendText(from, 'Session expired. Please type *Menu* to start again.');
    return;
  }

  const db = getSupabaseAdmin();

  // Save confirmed address on the draft order first
  await db.from('orders').update({
    shipping_address: address,
    shipping_data: { phone: from, address },
  }).eq('id', draftOrderId);

  await updateSession(from, {
    state: 'AWAITING_ALT_PHONE',
    context: {
      ...session.context,
      address_confirmed: address,
    }
  });

  await sendBotMessage({
    messaging_product: 'whatsapp',
    to: from,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: {
        text: `✅ *Address confirmed!*\n\n📱 Please reply with an *alternate mobile number* for courier/delivery contact (10 digits), or tap *Skip* to proceed.`
      },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'SKIP_ALT_PHONE', title: '⏭️ Skip (Same No.)' } },
          { type: 'reply', reply: { id: 'EDIT_ADDRESS', title: '\u270f\ufe0f Edit Address' } },
        ]
      }
    }
  });
}

export async function handleAltPhoneInput(from: string, phoneText: string, session: WhatsAppSession) {
  let digits = phoneText.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);

  if (!/^\d{10}$/.test(digits)) {
    await sendText(
      from,
      '❌ Please enter a valid 10-digit mobile number (e.g. *9876543210*), or type *Skip* to continue without an alternate number.'
    );
    return;
  }

  await proceedToPaymentStep(from, session, digits);
}

export async function handleSkipAltPhone(from: string, session: WhatsAppSession) {
  await proceedToPaymentStep(from, session, null);
}

async function proceedToPaymentStep(from: string, session: WhatsAppSession, alternatePhone: string | null) {
  const address = session.context?.address_confirmed || session.context?.address_draft;
  const draftOrderId = session.context?.draft_order_id;

  if (!address || !draftOrderId) {
    await updateSession(from, { state: 'IDLE', context: {} });
    await sendText(from, 'Session expired. Please type *Menu* to start again.');
    return;
  }

  const db = getSupabaseAdmin();

  // Persist confirmed address + optional alternate mobile number on the draft order
  await db.from('orders').update({
    shipping_address: address,
    shipping_data: {
      phone: from,
      address,
      ...(alternatePhone ? { alternate_phone: alternatePhone, alt_phone: alternatePhone } : {}),
    },
  }).eq('id', draftOrderId);

  const { data: order } = await db
    .from('orders')
    .select('total_amount')
    .eq('id', draftOrderId)
    .maybeSingle();

  const totalAmount = order?.total_amount ?? session.context?.cart_total ?? 0;

  const txnid = `WA-ORD-${draftOrderId}`;
  const baseUrl = (
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.NEXT_PUBLIC_SITE_ORIGIN ||
    'https://www.vyraherbals.com'
  ).replace(/\/$/, '');
  const paymentLink = `${baseUrl}/checkout/pay?order_id=${draftOrderId}&source=whatsapp`;

  sendGA4ServerEvent('whatsapp_payment_link_sent', getAnonymizedWhatsAppClientId(from), {
    event_source: 'whatsapp_bot',
    value: Number(Number(totalAmount).toFixed(2)),
    currency: 'INR',
    draft_order_id: String(draftOrderId),
  }).catch(() => {});

  await updateSession(from, {
    state: 'AWAITING_PAYMENT',
    context: {
      ...session.context,
      address_confirmed: address,
      alternate_phone: alternatePhone,
      txnid,
      payment_link: paymentLink,
      payment_link_sent_at: new Date().toISOString(),
    }
  });

  const altPhoneNote = alternatePhone ? `\n📞 Alternate No: ${alternatePhone}` : '';

  await sendBotMessage({
    messaging_product: 'whatsapp',
    to: from,
    type: 'interactive',
    interactive: {
      type: 'button',
      header: { type: 'text', text: '💳 Complete Payment' },
      body: {
        text: `✅ Details saved!${altPhoneNote}\n\n*Order Total: \u20b9${totalAmount}*\n\nClick the button below to pay securely:\n\n${paymentLink}\n\nAfter paying, tap *I've Paid* to confirm.`
      },
      footer: { text: 'Secured by Easebuzz' },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'CHECK_PAYMENT_STATUS', title: '\u2705 I\'ve Paid' } },
          { type: 'reply', reply: { id: 'COD_ORDER', title: '💵 Pay on Delivery' } },
        ]
      }
    }
  });
}
