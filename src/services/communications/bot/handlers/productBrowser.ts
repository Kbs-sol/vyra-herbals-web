import { whatsappClient } from '../../providers/whatsapp/client';
import { updateSession, type WhatsAppSession } from '../sessionManager';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { isInactiveStatus } from '@/utils/catalogue';

const normCat = (s: unknown) => String(s || '').toLowerCase().replace(/[-_\s]+/g, '');

export async function handleProductBrowser(from: string, session: WhatsAppSession, categorySlug: string | null) {
  const db = getSupabaseAdmin();

  const { data: rawProducts, error } = await db
    .from('products')
    .select('*')
    .order('id', { ascending: true })
    .limit(100);

  if (error) {
    console.error('[WhatsApp productBrowser] query error:', error.message);
  }

  const targetCat = categorySlug ? normCat(categorySlug) : '';
  const products = (rawProducts || [])
    .filter((p: any) => {
      if (!p || !p.title) return false;
      if (p.category === '__test__') {
        // Test products only appear when Test Mode explicitly set status = 1
        return Number(p.status) === 1;
      }
      if (isInactiveStatus(p.status)) return false;
      if (targetCat && !normCat(p.category).includes(targetCat) && !targetCat.includes(normCat(p.category))) {
        return false;
      }
      return true;
    })
    .sort((a: any, b: any) => (Number(a.featured_order ?? 9999) - Number(b.featured_order ?? 9999)))
    .slice(0, 10);

  if (products.length === 0) {
    await whatsappClient.sendRaw({
      messaging_product: 'whatsapp',
      to: from,
      type: 'text',
      text: { body: `No products found${categorySlug ? ' in this category' : ''}. Type *Menu* to go back.` }
    });
    return;
  }

  await updateSession(from, { state: 'BROWSING', context: { ...session.context } });

  // WhatsApp list rows: max 10 items, title max 24 chars, description max 72 chars
  const rows = products.map((p: any) => {
    const hasStockLimit = p.stock_quantity !== null && p.stock_quantity !== undefined;
    const stock = hasStockLimit ? Number(p.stock_quantity) : null;
    const stockLabel =
      stock !== null && stock < 1
        ? ' [Out of Stock]'
        : stock !== null && stock <= 5
          ? ` [Only ${stock} left]`
          : '';
    return {
      id: `PRODUCT_${p.id}`,
      title: String(p.title).trim().substring(0, 24),
      description: `\u20b9${p.price}${stockLabel}`.substring(0, 72),
    };
  });

  await whatsappClient.sendRaw({
    messaging_product: 'whatsapp',
    to: from,
    type: 'interactive',
    interactive: {
      type: 'list',
      header: { type: 'text', text: categorySlug ? '🌿 Products' : '🌿 All Products' },
      body: { text: 'Tap a product to view details, price, and add to cart.' },
      footer: { text: 'Type Menu to go back' },
      action: {
        button: 'View Products',
        sections: [{ title: 'Products', rows }]
      }
    }
  });
}
