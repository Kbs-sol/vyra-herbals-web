import { logger } from '../logging/logger';
import { sendBotMessage } from './botMessenger';
import { getSession, updateSession } from './sessionManager';
import { handleMainMenu } from './handlers/mainMenu';
import { handleOrderReceived } from './handlers/orderReceiver';
import { handleAddressInput, handleConfirmAddress, handleAltPhoneInput, handleSkipAltPhone } from './handlers/addressReceiver';
import { handleTracking } from './handlers/tracking';
import { handleProductBrowser } from './handlers/productBrowser';
import { handleProductViewer } from './handlers/productViewer';
import { handleCart, handleAddToCart, handleCartQuantity, handleRemoveFromCart, handleEditCart } from './handlers/cartManager';
import { handleCheckout, handlePaymentCheck, handleCodCheckout } from './handlers/paymentHandler';
import { handleHumanHandoff } from './handlers/humanHandoff';
import { handleCancellation } from './handlers/cancellationHandler';
import { isTestModeCommand, handleTestModeCommand } from './handlers/testModeHandler';
import { handleMarketingOptOut } from '../marketing/optOutHandler';
import { sendGA4ServerEvent, getAnonymizedWhatsAppClientId } from '@/utils/ga4MeasurementProtocol';

const HANDOFF_AUTO_EXPIRE_MS = 12 * 60 * 60 * 1000;

export async function processIncomingMessages(messages: any[]) {
  for (const msg of messages) {
    try {
      await processSingleMessage(msg);
    } catch (err: any) {
      logger.error('whatsapp_bot_message_error', { message_id: msg.id, error: err.message });
    }
  }
}

async function processSingleMessage(msg: any) {
  const from: string = msg.from;
  if (!from) return;

  // Ignore reactions, ephemeral/unsupported Meta events, and system notices so we don't spam fallback text
  if (!['text', 'interactive', 'button', 'order'].includes(msg.type)) {
    return;
  }

  // Parse message content first so admin test commands and opt-out keywords always work
  let textBody = '';
  let interactiveReplyId = '';
  let listReplyId = '';
  let buttonReplyId = '';

  if (msg.type === 'text') {
    textBody = (msg.text?.body || '').trim();
  } else if (msg.type === 'interactive') {
    if (msg.interactive?.type === 'button_reply') {
      interactiveReplyId = msg.interactive.button_reply?.id || '';
    } else if (msg.interactive?.type === 'list_reply') {
      listReplyId = msg.interactive.list_reply?.id || '';
    }
  } else if (msg.type === 'button') {
    buttonReplyId = (msg.button?.payload || msg.button?.text || '').trim();
  }

  const normalizedText = textBody.toLowerCase();

  // Admin test-mode toggle via WhatsApp (__test on/off/status/reset)
  if (textBody && isTestModeCommand(textBody)) {
    await handleTestModeCommand(from, textBody);
    return;
  }

  // Mandatory STOP / START marketing opt-out handling
  if (normalizedText === 'stop') {
    await handleMarketingOptOut(from, 'unsubscribe');
    return;
  }
  if (normalizedText === 'start') {
    await handleMarketingOptOut(from, 'subscribe');
    return;
  }

  const session = await getSession(from);

  if (msg.type === 'order') {
    await handleOrderReceived(from, msg.order, session);
    return;
  }

  const replyId = interactiveReplyId || listReplyId || buttonReplyId;

  // --- HUMAN HANDOFF: stay silent unless stale (>12h) or user explicitly asks to resume bot ---
  if (session.state === 'HUMAN_HANDOFF') {
    const updatedMs = session.updated_at ? Date.parse(session.updated_at) : NaN;
    const isStale = Number.isFinite(updatedMs) && Date.now() - updatedMs > HANDOFF_AUTO_EXPIRE_MS;
    const wantsBotResume =
      ['menu', 'main menu', 'restart', 'bot'].includes(normalizedText) ||
      replyId === 'MAIN_MENU';

    if (!isStale && !wantsBotResume) {
      return;
    }

    await updateSession(from, { state: 'IDLE', context: { ...session.context } });
    session.state = 'IDLE';
  }

  // --- GLOBAL KEYWORD INTERCEPTORS ---

  if (['hi','hello','hii','hy','hey','menu','start'].includes(normalizedText) || replyId === 'MAIN_MENU') {
    // DON'T clear cart context when returning to menu
    await updateSession(from, { state: 'BROWSING', context: { ...session.context } });
    await handleMainMenu(from, { ...session, state: 'BROWSING', context: { ...session.context } });
    sendGA4ServerEvent('whatsapp_chat_started', getAnonymizedWhatsAppClientId(from), {
      event_source: 'whatsapp_bot',
      trigger: replyId || 'keyword',
    }).catch(() => {});
    return;
  }

  if (['cancel','cancel order','cancel my order'].includes(normalizedText)) {
    await handleCancellation(from, session);
    return;
  }

  if (['help','agent','human','support','call me','speak to agent','speak to human','call'].includes(normalizedText) || replyId === 'CUSTOMER_SUPPORT') {
    await handleHumanHandoff(from, session);
    return;
  }

  if (['cart','my cart','view cart','show cart'].includes(normalizedText) || replyId === 'VIEW_CART') {
    await handleCart(from, session);
    return;
  }

  if (['edit cart', 'edit', 'modify cart'].includes(normalizedText) || replyId === 'EDIT_CART') {
    await handleEditCart(from, session);
    return;
  }

  if (replyId === 'TRACK_ORDER' || normalizedText === 'track order') {
    await handleTracking(from, session);
    return;
  }

  if (replyId === 'VIEW_CATALOG') {
    sendGA4ServerEvent('whatsapp_view_catalog', getAnonymizedWhatsAppClientId(from), {
      event_source: 'whatsapp_bot',
    }).catch(() => {});
    await handleProductBrowser(from, session, null);
    return;
  }

  if (replyId.startsWith('CAT_')) {
    const category = replyId.replace('CAT_', '');
    sendGA4ServerEvent('whatsapp_select_category', getAnonymizedWhatsAppClientId(from), {
      event_source: 'whatsapp_bot',
      item_category: category,
    }).catch(() => {});
    await handleProductBrowser(from, session, category);
    return;
  }

  if (replyId.startsWith('PRODUCT_')) {
    const productId = parseInt(replyId.replace('PRODUCT_', ''), 10);
    if (!isNaN(productId)) {
      sendGA4ServerEvent('view_item', getAnonymizedWhatsAppClientId(from), {
        event_source: 'whatsapp_bot',
        item_id: String(productId),
      }).catch(() => {});
      await handleProductViewer(from, productId, session);
      return;
    }
  }

  if (replyId === 'ADD_TO_CART') {
    sendGA4ServerEvent('add_to_cart', getAnonymizedWhatsAppClientId(from), {
      event_source: 'whatsapp_bot',
      product_id: session.context?.last_viewed_product_id,
    }).catch(() => {});
    await handleAddToCart(from, session);
    return;
  }

  if (replyId === 'CHECKOUT' || replyId === 'PROCEED_TO_CHECKOUT') {
    sendGA4ServerEvent('begin_checkout', getAnonymizedWhatsAppClientId(from), {
      event_source: 'whatsapp_bot',
    }).catch(() => {});
    await handleCheckout(from, session);
    return;
  }

  if (replyId === 'CONFIRM_ADDRESS') {
    await handleConfirmAddress(from, session);
    return;
  }

  if (replyId === 'EDIT_ADDRESS') {
    await updateSession(from, { state: 'AWAITING_ADDRESS' });
    await sendText(from, 'Please type your full delivery address:\n\nInclude: Name, House/Flat No, Street/Area, City, State, Pincode');
    return;
  }

  if (replyId === 'SKIP_ALT_PHONE') {
    await handleSkipAltPhone(from, session);
    return;
  }

  if (replyId === 'CHECK_PAYMENT_STATUS') {
    await handlePaymentCheck(from, session);
    return;
  }

  if (replyId === 'COD_ORDER') {
    await handleCodCheckout(from, session);
    return;
  }

  if (replyId.startsWith('QTY_INC_') || replyId.startsWith('QTY_DEC_')) {
    const parts = replyId.split('_');
    const action = parts[1]; // 'INC' or 'DEC'
    const productId = parseInt(parts[2], 10);
    if (!isNaN(productId)) {
      await handleCartQuantity(from, productId, action === 'INC' ? 'increment' : 'decrement', session);
      return;
    }
  }

  if (replyId.startsWith('REMOVE_')) {
    const productId = parseInt(replyId.replace('REMOVE_', ''), 10);
    if (!isNaN(productId)) {
      await handleRemoveFromCart(from, productId, session);
      return;
    }
  }

  // --- STATE MACHINE ---
  switch (session.state) {
    case 'AWAITING_ADDRESS':
      if (textBody.length > 10) {
        await handleAddressInput(from, textBody, session);
      } else if (textBody) {
        await sendText(from, 'Please share your complete delivery address including Name, Street, City, State, and Pincode.');
      }
      break;

    case 'AWAITING_ALT_PHONE':
      if (['skip', 'same', 'no'].includes(normalizedText)) {
        await handleSkipAltPhone(from, session);
      } else if (textBody) {
        await handleAltPhoneInput(from, textBody, session);
      }
      break;

    case 'AWAITING_PAYMENT':
      await sendText(from, 'Your payment link is still active! Tap the button above to complete your order, or type *Cancel* to cancel.');
      break;

    default:
      await sendText(from, `I didn't quite understand that. \n\nType *Menu* to browse our products or *Help* to speak with our team. 🌿`);
      break;
  }
}

async function sendText(to: string, text: string) {
  await sendBotMessage({
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { body: text }
  });
}
