import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { createServerSupabase } from '@/utils/supabaseClient';
import { enforceRateLimit } from '@/utils/rateLimit';

export const dynamic = 'force-dynamic';
export const revalidate = 0;
export const runtime = 'nodejs';

const sanitizeFirstname = (raw: unknown): string =>
  String(raw ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z .]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'Vyra Customer';

const sanitizePhone = (raw: unknown): string => {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits.slice(-10);
};

const resolveAppUrl = (req: Request): string => {
  const origin = new URL(req.url).origin;
  if (origin.includes('localhost') || origin.includes('127.0.0.1')) return origin;
  const appUrl = (process.env.NEXT_PUBLIC_APP_URL || '').trim();
  if (!appUrl || appUrl.includes('supabase.co')) return 'https://vyraherbals.com';
  return appUrl.replace(/\/$/, '');
};

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const orderId = Number(searchParams.get('order_id'));
  if (!orderId || !Number.isFinite(orderId)) {
    return NextResponse.json({ error: 'Invalid order_id' }, { status: 400 });
  }

  const supabase = createServerSupabase();
  const { data: order, error } = await supabase
    .from('orders')
    .select('id, order_id, status, total_amount, items, shipping_address, payment_method, source')
    .eq('id', orderId)
    .maybeSingle();

  if (error || !order || order.source !== 'whatsapp') {
    return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  }

  return NextResponse.json({
    id: order.id,
    order_id: order.order_id,
    status: order.status,
    total_amount: order.total_amount,
    items: Array.isArray(order.items) ? order.items : [],
    shipping_address: order.shipping_address || '',
    payment_method: order.payment_method,
  });
}

export async function POST(req: Request) {
  const limited = enforceRateLimit(req, 'payment:whatsapp', 20, 10 * 60 * 1000);
  if (limited) return limited;

  try {
    const body = await req.json().catch(() => ({}));
    const orderId = Number(body?.order_id);
    if (!orderId || !Number.isFinite(orderId)) {
      return NextResponse.json({ error: 'Invalid order_id' }, { status: 400 });
    }

    const supabase = createServerSupabase();
    const { data: order, error: orderErr } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .maybeSingle();

    if (orderErr || !order || order.source !== 'whatsapp') {
      return NextResponse.json({ error: 'WhatsApp order not found' }, { status: 404 });
    }

    if (order.status !== 'pending') {
      return NextResponse.json(
        { error: `Order is already ${order.status}`, alreadyPaid: ['placed', 'confirmed', 'shipped', 'delivered'].includes(order.status) },
        { status: 409 },
      );
    }

    const items = Array.isArray(order.items) ? order.items : [];
    const productIds = items.map((i: any) => Number(i.id ?? i.product_id)).filter((n: number) => n > 0);
    let authoritativeAmount = Number(order.total_amount) || 0;

    if (productIds.length > 0) {
      const { data: products } = await supabase
        .from('products')
        .select('id, price')
        .in('id', productIds);
      if (products && products.length > 0) {
        const priceMap = new Map(products.map((p: any) => [Number(p.id), Number(p.price) || 0]));
        const recomputed = items.reduce((sum: number, item: any) => {
          const pid = Number(item.id ?? item.product_id);
          const p = priceMap.get(pid);
          return sum + (p !== undefined ? p : Number(item.price) || 0) * (Number(item.quantity) || 1);
        }, 0);
        if (recomputed > 0) authoritativeAmount = Math.round(recomputed);
      }
    }

    if (!authoritativeAmount || authoritativeAmount < 1) {
      return NextResponse.json({ error: 'Order total must be at least ₹1' }, { status: 400 });
    }

    const shippingDataRaw =
      typeof order.shipping_data === 'string'
        ? JSON.parse(order.shipping_data || '{}')
        : (order.shipping_data || {});
    const phone = sanitizePhone(shippingDataRaw.phone);
    if (!/^[6-9]\d{9}$/.test(phone)) {
      return NextResponse.json({ error: 'Valid customer phone number missing on order' }, { status: 400 });
    }

    const addressText = String(order.shipping_address || shippingDataRaw.address || '').trim();
    const pincodeMatch = addressText.match(/\b(\d{6})\b/);
    const firstLine = addressText.split(/\n|,/)[0]?.trim() || '';
    const firstname = sanitizeFirstname(shippingDataRaw.fullName || firstLine);
    const email = 'whatsapp-order@vyraherbals.com';

    const generatedTxnNum = Date.now() * 1000 + Math.floor(Math.random() * 1000);
    const txnId = String(generatedTxnNum);

    const { error: txnErr } = await supabase.from('transactions').insert([
      {
        id: generatedTxnNum,
        user_id: order.user_id || null,
        amount: authoritativeAmount,
        firstname,
        email,
        phone,
        productinfo: 'Vyra Herbals WhatsApp Order',
        status: 'created',
        payment_method: 'online',
        created_at: new Date().toISOString(),
      },
    ]);

    if (txnErr) {
      return NextResponse.json({ error: txnErr.message }, { status: 500 });
    }

    const enrichedShippingData = {
      ...shippingDataRaw,
      fullName: shippingDataRaw.fullName || firstname,
      phone,
      email,
      houseNumber: shippingDataRaw.houseNumber || addressText,
      area: shippingDataRaw.area || addressText,
      pincode: shippingDataRaw.pincode || (pincodeMatch ? pincodeMatch[1] : ''),
      country: 'India',
    };

    const { error: sessErr } = await supabase.from('order_sessions').insert([
      {
        txn_id: txnId,
        payload: {
          existingOrderId: order.id,
          orderItems: items,
          totalAmount: authoritativeAmount,
          transactionPrice: authoritativeAmount,
          shippingMethod: 'standard',
          shippingData: enrichedShippingData,
          paymentMethod: 'online',
          userId: order.user_id || null,
        },
      },
    ]);

    if (sessErr) {
      return NextResponse.json({ error: sessErr.message }, { status: 500 });
    }

    const key = (process.env.EASEBUZZ_KEY || '').trim();
    const salt = (process.env.EASEBUZZ_SALT || '').trim();
    const env = (process.env.EASEBUZZ_ENV || 'test').trim();

    if (!key || !salt || key.includes('REPLACE') || salt.includes('REPLACE')) {
      return NextResponse.json({ error: 'Payment gateway not configured' }, { status: 500 });
    }

    const baseUrl = env === 'prod'
      ? 'https://pay.easebuzz.in/payment/initiateLink'
      : 'https://testpay.easebuzz.in/payment/initiateLink';
    const formattedAmount = authoritativeAmount.toFixed(2);
    const productinfo = 'Vyra Herbals WhatsApp Order';
    const hashString = `${key}|${txnId}|${formattedAmount}|${productinfo}|${firstname}|${email}|||||||||||${salt}`;
    const hash = crypto.createHash('sha512').update(hashString).digest('hex');

    const appUrl = resolveAppUrl(req);
    const paymentData = new URLSearchParams();
    paymentData.append('key', key);
    paymentData.append('txnid', txnId);
    paymentData.append('amount', formattedAmount);
    paymentData.append('productinfo', productinfo);
    paymentData.append('firstname', firstname);
    paymentData.append('email', email);
    paymentData.append('phone', phone);
    paymentData.append('hash', hash);
    paymentData.append('surl', `${appUrl}/api/payment/success`);
    paymentData.append('furl', `${appUrl}/api/payment/failure`);

    const resp = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: paymentData,
    });
    const result = await resp.json();

    if (result.status !== 1 || !result.data) {
      return NextResponse.json(
        { error: String(result?.error_desc || result?.error || result?.data || 'Payment initiation failed') },
        { status: 400 },
      );
    }

    const payBaseUrl = env === 'prod' ? 'https://pay.easebuzz.in/pay/' : 'https://testpay.easebuzz.in/pay/';
    return NextResponse.json({
      txnid: txnId,
      paymentUrl: `${payBaseUrl}${result.data}`,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Internal error' }, { status: 500 });
  }
}
