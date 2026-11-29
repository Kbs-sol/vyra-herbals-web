import type { OutboundMessage } from '@/types/communications';
import type { WhatsAppSendPayload, WhatsAppTemplateComponent } from './types';
import { getTemplate } from '../../config/templates';
import { validateOutboundMessage } from '../../utils/messageValidator';

const DEFAULT_LANGUAGE_CODE = 'en';

function resolveOrderedBodyValues(message: OutboundMessage): Array<string | number> {
  const rawParams = message.parameters;
  if (Array.isArray(rawParams)) {
    return rawParams;
  }

  // PostgreSQL JSONB reorders object keys by (length ASC, lexicographical ASC),
  // which scrambles Object.values() after queue persistence. Project known
  // template keys via parameterOrder so slot order stays exact.
  if (message.message_type === 'DELIVERY_STATUS_UPDATED') {
    const order = ['order_id', 'tracking_id'];
    if (order.every((k) => k in rawParams)) {
      return order.map((k) => rawParams[k]);
    }
  } else if (message.message_type !== 'MANUAL') {
    try {
      const tpl = getTemplate(message.message_type);
      if (tpl.parameterOrder.length > 0 && tpl.parameterOrder.every((k) => k in rawParams)) {
        return tpl.parameterOrder.map((k) => rawParams[k]);
      }
    } catch {
      // Fallback to Object.values for unregistered custom types
    }
  }

  return Object.values(rawParams);
}

/**
 * Converts our provider-agnostic OutboundMessage into the exact JSON body
 * Meta's Cloud API expects for a template message.
 */
export function buildTemplatePayload(message: OutboundMessage): WhatsAppSendPayload {
  validateOutboundMessage(message);

  const orderedValues = resolveOrderedBodyValues(message);
  const components: WhatsAppTemplateComponent[] = [];

  if (orderedValues.length > 0) {
    const paramNames =
      Array.isArray(message.body_parameter_names) &&
      message.body_parameter_names.length === orderedValues.length
        ? message.body_parameter_names
        : null;

    const bodyComponent: WhatsAppTemplateComponent = {
      type: 'body',
      parameters: orderedValues.map((value, idx) => ({
        type: 'text',
        ...(paramNames?.[idx] ? { parameter_name: paramNames[idx] } : {}),
        text: String(value ?? '').trim() || '-',
      })),
    };
    components.push(bodyComponent);
  }

  if (Array.isArray(message.button_parameters) && message.button_parameters.length > 0) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: message.button_parameters.map((value) => ({
        type: 'text',
        text: String(value ?? '').trim() || '-',
      })),
    });
  }

  return {
    messaging_product: 'whatsapp',
    to: message.customer_phone,
    type: 'template',
    template: {
      name: message.template_name,
      language: {
        code: message.template_language || process.env.WHATSAPP_TEMPLATE_LANGUAGE || DEFAULT_LANGUAGE_CODE,
      },
      components,
    },
  };
}
