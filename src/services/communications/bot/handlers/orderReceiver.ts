import { sendBotMessage } from '../botMessenger';
import { updateSession, type WhatsAppSession } from '../sessionManager';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { sendGA4ServerEvent, getAnonymizedWhatsAppClientId } from '@/utils/ga4MeasurementProtocol';

export async function handleOrderReceived(from: string, orderData: any, session: WhatsAppSession) {
  const items = orderData.product_items || [];
  
  if (items.length === 0) {
    await sendText(from, 'Your cart is empty. Please add items to checkout.');
    return;
  }

  // Calculate total (assuming item_price is string like "12.99")
  let totalAmount = 0;
  const dbItems: any[] = [];

  for (const item of items) {
    const price = parseFloat(item.item_price || '0');
    const quantity = parseInt(item.quantity || '1', 10);
    totalAmount += price * quantity;
    dbItems.push({
      product_id: item.product_retailer_id,
      quantity,
      price
    });
  }

  const db = getSupabaseAdmin();

  const now = new Date();
  const generatedId = now.getTime();
  const generatedOrderId = `ORD-${generatedId}`;

  // Create Draft Order in Database
  const { data: orderRow, error } = await db
    .from('orders')
    .insert([{
      id: generatedId,
      order_id: generatedOrderId,
      total_amount: totalAmount,
      status: 'pending', // Draft
      source: 'whatsapp',
      shipping_data: { phone: from },
      shipping_address: '',
      items: dbItems,
      payment_method: 'online',
    }])
    .select('id')
    .single();

  if (error || !orderRow) {
    console.error('[orderReceiver] draft order creation failed:', error);
    await sendText(from, 'Sorry, we encountered an issue processing your cart. Please try again later.');
    return;
  }

  // Save order items
  const orderItems = dbItems.map(item => ({
    order_id: orderRow.id,
    product_id: parseInt(item.product_id, 10) || null, // Assuming product_retailer_id matches our DB ID
    quantity: item.quantity,
    price: item.price
  }));

  await db.from('order_items').insert(orderItems);

  // Send GA4 cart/order received event from WhatsApp Catalog
  sendGA4ServerEvent('whatsapp_cart_submitted', getAnonymizedWhatsAppClientId(from), {
    event_source: 'whatsapp_catalog',
    value: Number(totalAmount.toFixed(2)),
    currency: 'INR',
    items_count: items.length,
    draft_order_id: String(orderRow.id),
  }).catch(() => {});

  // Update session to ask for address
  await updateSession(from, {
    state: 'AWAITING_ADDRESS',
    context: {
      draft_order_id: orderRow.id,
      total_amount: totalAmount,
      items: orderItems
    }
  });

  await sendText(from, `Great! Your order total is Rs. ${totalAmount}.\n\nPlease type your full delivery address (including Name, Street, City, State, and Pincode) to proceed.`);
}

async function sendText(to: string, text: string) {
  await sendBotMessage({
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { body: text }
  });
}
