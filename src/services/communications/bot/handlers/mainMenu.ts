import { whatsappClient } from '../../providers/whatsapp/client';
import { updateSession, type WhatsAppSession } from '../sessionManager';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';

export async function handleMainMenu(from: string, session: WhatsAppSession) {
  const db = getSupabaseAdmin();

  // Check if returning with cart
  const { data: cartItems } = await db
    .from('whatsapp_cart_items')
    .select('id')
    .eq('phone', from);

  const cartCount = cartItems?.length ?? 0;
  const cartText = cartCount > 0 ? `\n\n🛒 You have ${cartCount} item(s) in your cart. Tap "View Cart" to continue.` : '';

  const { data: categories } = await db
    .from('categories')
    .select('name, slug')
    .order('name', { ascending: true })
    .limit(10);

  const fixedOptions = [
    { id: 'VIEW_CATALOG', title: '🔍 Browse All Products' },
    ...(cartCount > 0 ? [{ id: 'VIEW_CART', title: `🛒 View My Cart (${cartCount})` }] : []),
    { id: 'TRACK_ORDER', title: '📦 Track My Order' },
    { id: 'CUSTOMER_SUPPORT', title: '💬 Talk to Our Team' },
  ];

  // Meta interactive list messages enforce a maximum of 10 rows across ALL sections combined.
  const maxCategoryRows = Math.max(0, 10 - fixedOptions.length);
  const categoryRows = (categories || [])
    .filter((cat: any) => Boolean(cat?.name))
    .slice(0, maxCategoryRows)
    .map((cat: any) => ({
      id: `CAT_${cat.slug || cat.name.replace(/\s+/g, '_').toLowerCase()}`.substring(0, 200),
      title: String(cat.name).trim().substring(0, 24),
    }));

  // Build interactive list with categories + fixed options
  const sections: any[] = [];

  if (categoryRows.length > 0) {
    sections.push({
      title: '🌿 Shop by Category',
      rows: categoryRows
    });
  }

  sections.push({
    title: '🔗 Quick Actions',
    rows: fixedOptions
  });

  await whatsappClient.sendRaw({
    messaging_product: 'whatsapp',
    to: from,
    type: 'interactive',
    interactive: {
      type: 'list',
      header: { type: 'text', text: '🌿 Vyra Herbals' },
      body: { text: `Welcome! What are you looking for today?${cartText}` },
      footer: { text: 'Natural • Herbal • Trusted' },
      action: {
        button: 'Explore ↓',
        sections
      }
    }
  });
}
