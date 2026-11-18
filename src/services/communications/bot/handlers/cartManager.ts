import { whatsappClient } from '../../providers/whatsapp/client';
import { updateSession, type WhatsAppSession } from '../sessionManager';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { isInactiveStatus } from '@/utils/catalogue';

const MAX_QTY = 10;

async function sendText(to: string, text: string) {
  await whatsappClient.sendRaw({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } });
}

async function getCartItems(db: any, phone: string) {
  const { data } = await db
    .from('whatsapp_cart_items')
    .select('id, product_id, quantity, price_at_add, products(id, title, price, stock_quantity, status)')
    .eq('phone', phone);
  return data || [];
}

export async function handleCart(from: string, session: WhatsAppSession) {
  const db = getSupabaseAdmin();
  const items = await getCartItems(db, from);

  if (items.length === 0) {
    await whatsappClient.sendRaw({
      messaging_product: 'whatsapp',
      to: from,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: '🛒 Your cart is empty.\n\nBrowse our products and add something!' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'VIEW_CATALOG', title: '🌿 Browse Products' } },
            { type: 'reply', reply: { id: 'MAIN_MENU', title: '🏠 Main Menu' } },
          ]
        }
      }
    });
    return;
  }

  await updateSession(from, { state: 'BUILDING_CART', context: session.context });

  // Build cart summary text
  let total = 0;
  let cartText = '🛒 *Your Cart:*\n\n';
  for (const item of items) {
    const product = item.products;
    if (!product) continue;
    const lineTotal = product.price * item.quantity;
    total += lineTotal;
    const hasStockLimit = product.stock_quantity !== null && product.stock_quantity !== undefined;
    const stock = hasStockLimit ? Number(product.stock_quantity) : null;
    const oosWarning = stock !== null && stock < item.quantity ? ' ⚠️ Low stock' : '';
    const priceChange = product.price !== item.price_at_add ? ` (price updated)` : '';
    cartText += `*${product.title}*${priceChange}\n${item.quantity} × \u20b9${product.price} = \u20b9${lineTotal}${oosWarning}\n\n`;
  }
  cartText += `*Total: \u20b9${total}*\n\nTap Checkout to place your order.`;

  await whatsappClient.sendRaw({
    messaging_product: 'whatsapp',
    to: from,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: cartText.substring(0, 1024) },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'CHECKOUT', title: '✔️ Checkout' } },
          { type: 'reply', reply: { id: 'EDIT_CART', title: '✏️ Edit Cart' } },
          { type: 'reply', reply: { id: 'VIEW_CATALOG', title: '➕ Add More' } },
        ]
      }
    }
  });
}

export async function handleAddToCart(from: string, session: WhatsAppSession) {
  const productId = session.context?.selected_product_id;
  if (!productId) {
    await sendText(from, 'Please select a product first. Type *Menu* to browse.');
    return;
  }

  const db = getSupabaseAdmin();

  const { data: product } = await db
    .from('products')
    .select('id, title, price, stock_quantity, status, category')
    .eq('id', productId)
    .maybeSingle();

  const isTestActive = product?.category !== '__test__' || Number(product?.status) === 1;
  if (!product || isInactiveStatus(product.status) || !isTestActive) {
    await sendText(from, 'This product is no longer available.');
    return;
  }

  const hasStockLimit = product.stock_quantity !== null && product.stock_quantity !== undefined;
  const stock = hasStockLimit ? Number(product.stock_quantity) : null;
  if (stock !== null && stock < 1) {
    await sendText(from, `Sorry, *${product.title}* is currently out of stock. Type *Menu* to browse other products.`);
    return;
  }

  // Check existing
  const { data: existing } = await db
    .from('whatsapp_cart_items')
    .select('id, quantity')
    .eq('phone', from)
    .eq('product_id', productId)
    .maybeSingle();

  if (existing) {
    const newQty = Math.min(MAX_QTY, existing.quantity + 1);
    if (stock !== null && newQty > stock) {
      await sendText(from, `You already have the maximum available quantity of *${product.title}* in your cart.`);
      return;
    }
    await db.from('whatsapp_cart_items').update({ quantity: newQty }).eq('id', existing.id);
  } else {
    await db.from('whatsapp_cart_items').insert({
      phone: from,
      product_id: productId,
      quantity: 1,
      price_at_add: product.price,
    });
  }

  // Count total cart items
  const { data: allItems } = await db.from('whatsapp_cart_items').select('id, quantity').eq('phone', from);
  const totalItems = (allItems || []).length;

  await whatsappClient.sendRaw({
    messaging_product: 'whatsapp',
    to: from,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: `✅ *${product.title}* added to cart!\n\n🛒 Cart: ${totalItems} item(s)\n\nContinue shopping or checkout when ready.` },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'CHECKOUT', title: '✔️ Checkout' } },
          { type: 'reply', reply: { id: 'EDIT_CART', title: '✏️ Edit / Qty' } },
          { type: 'reply', reply: { id: 'VIEW_CART', title: '🛒 View Cart' } },
        ]
      }
    }
  });
}

export async function handleEditCart(from: string, session: WhatsAppSession) {
  const db = getSupabaseAdmin();
  const items = await getCartItems(db, from);

  if (items.length === 0) {
    await handleCart(from, session);
    return;
  }

  const actionRows: any[] = [];
  let total = 0;

  for (const item of items) {
    const product = item.products;
    if (!product) continue;
    const lineTotal = product.price * item.quantity;
    total += lineTotal;
    const shortTitle = product.title.length > 14 ? product.title.substring(0, 14) + '..' : product.title;

    actionRows.push({
      id: `QTY_INC_${item.product_id}`,
      title: `➕ Add 1: ${shortTitle}`.substring(0, 24),
      description: `Qty now: ${item.quantity} (+\u20b9${product.price})`.substring(0, 72),
    });

    if (item.quantity > 1) {
      actionRows.push({
        id: `QTY_DEC_${item.product_id}`,
        title: `➖ Less 1: ${shortTitle}`.substring(0, 24),
        description: `Qty now: ${item.quantity} (-\u20b9${product.price})`.substring(0, 72),
      });
    }

    actionRows.push({
      id: `REMOVE_${item.product_id}`,
      title: `🗑️ Remove: ${shortTitle}`.substring(0, 24),
      description: `Remove ${item.quantity} item(s) from cart`.substring(0, 72),
    });
  }

  // Always reserve the 10th slot for Checkout so it is never truncated out.
  const rows = [
    ...actionRows.slice(0, 9),
    {
      id: 'CHECKOUT',
      title: '✔️ Proceed to Checkout',
      description: `Pay \u20b9${total} & enter delivery address`,
    },
  ];

  await whatsappClient.sendRaw({
    messaging_product: 'whatsapp',
    to: from,
    type: 'interactive',
    interactive: {
      type: 'list',
      header: { type: 'text', text: '✏️ Edit Cart' },
      body: { text: `Manage your cart items below. You can increase, decrease or remove items before ordering.` },
      footer: { text: `Total: \u20b9${total}` },
      action: {
        button: 'Modify Items ↓',
        sections: [
          {
            title: 'Cart Items & Actions',
            rows,
          },
        ],
      },
    },
  });
}

export async function handleCartQuantity(from: string, productId: number, action: 'increment' | 'decrement', session: WhatsAppSession) {
  const db = getSupabaseAdmin();
  const { data: item } = await db
    .from('whatsapp_cart_items')
    .select('id, quantity, products(price, stock_quantity)')
    .eq('phone', from)
    .eq('product_id', productId)
    .maybeSingle();

  if (!item) {
    await sendText(from, 'Item not found in cart.');
    return;
  }

  let newQty = item.quantity + (action === 'increment' ? 1 : -1);
  if (newQty <= 0) {
    // Remove item
    await db.from('whatsapp_cart_items').delete().eq('id', item.id);
  } else {
    newQty = Math.min(MAX_QTY, newQty);
    const prod = (item as any).products;
    const hasStockLimit = prod?.stock_quantity !== null && prod?.stock_quantity !== undefined;
    if (hasStockLimit && newQty > Number(prod.stock_quantity)) {
      await sendText(from, `Only ${prod.stock_quantity} unit(s) available in stock.`);
      return;
    }
    await db.from('whatsapp_cart_items').update({ quantity: newQty }).eq('id', item.id);
  }

  // Refresh cart view
  await handleCart(from, session);
}

export async function handleRemoveFromCart(from: string, productId: number, session: WhatsAppSession) {
  const db = getSupabaseAdmin();
  await db.from('whatsapp_cart_items').delete().eq('phone', from).eq('product_id', productId);
  await handleCart(from, session);
}
