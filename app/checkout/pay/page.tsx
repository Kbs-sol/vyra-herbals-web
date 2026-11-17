'use client';

import React, { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';

interface WaOrder {
  id: number;
  order_id: string;
  status: string;
  total_amount: number;
  items: Array<{ id?: number; title?: string; quantity?: number; price?: number }>;
  shipping_address: string;
  payment_method: string;
}

function WhatsAppPayContent() {
  const params = useSearchParams();
  const orderId = params.get('order_id') || '';
  const [order, setOrder] = useState<WaOrder | null>(null);
  const [loading, setLoading] = useState(true);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!orderId) {
      setError('Missing order reference in link.');
      setLoading(false);
      return;
    }
    fetch(`/api/payment/whatsapp?order_id=${encodeURIComponent(orderId)}`)
      .then(async (res) => {
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json?.error || 'Could not load order details');
        setOrder(json);
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [orderId]);

  const startPayment = async () => {
    if (!order || paying) return;
    setPaying(true);
    setError('');
    try {
      const res = await fetch('/api/payment/whatsapp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order_id: order.id }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.paymentUrl) {
        throw new Error(json?.error || 'Could not launch payment gateway');
      }
      window.location.href = json.paymentUrl;
    } catch (e: any) {
      setError(e?.message || 'Payment initiation failed');
      setPaying(false);
    }
  };

  if (loading) {
    return (
      <div className="container py-5 text-center" style={{ maxWidth: 520 }}>
        <h1 className="h5 mb-2">Loading your Vyra Herbals order...</h1>
        <p className="text-muted small">Please wait a moment.</p>
      </div>
    );
  }

  if (error && !order) {
    return (
      <div className="container py-5 text-center" style={{ maxWidth: 520 }}>
        <div className="card border-0 shadow-sm p-4">
          <h1 className="h5 text-danger mb-2">Order Link Unavailable</h1>
          <p className="text-muted mb-4">{error}</p>
          <Link href="/" className="btn btn-dark">
            Continue Shopping
          </Link>
        </div>
      </div>
    );
  }

  if (!order) return null;

  const isAlreadyPlaced = ['placed', 'confirmed', 'shipped', 'delivered'].includes(order.status);

  return (
    <div className="container py-5" style={{ maxWidth: 540 }}>
      <div className="card border-0 shadow-sm p-4">
        <div className="d-flex justify-content-between align-items-center mb-3">
          <h1 className="h5 mb-0" style={{ color: '#2b2b2b' }}>
            Complete Your Order
          </h1>
          <span className="badge bg-light text-dark border">#{order.order_id || order.id}</span>
        </div>

        {isAlreadyPlaced ? (
          <div className="alert alert-success mb-3">
            This order has already been confirmed! Check WhatsApp or{' '}
            <Link href="/track-order">Track Order</Link> for updates.
          </div>
        ) : order.status === 'cancelled' ? (
          <div className="alert alert-warning mb-3">
            This draft order was cancelled or expired. Reply <strong>Menu</strong> on WhatsApp to start a new order.
          </div>
        ) : null}

        <div className="border-top border-bottom py-3 my-3">
          <div className="fw-semibold small text-uppercase text-muted mb-2">Items</div>
          {order.items.map((item, idx) => (
            <div key={idx} className="d-flex justify-content-between py-1 small">
              <span>
                {item.title || 'Product'} × {item.quantity || 1}
              </span>
              <span>₹{(Number(item.price) || 0) * (Number(item.quantity) || 1)}</span>
            </div>
          ))}
          <div className="d-flex justify-content-between pt-2 mt-2 border-top fw-bold">
            <span>Total Payable</span>
            <span>₹{order.total_amount}</span>
          </div>
        </div>

        {order.shipping_address && (
          <div className="mb-3">
            <div className="fw-semibold small text-uppercase text-muted mb-1">Delivery Address</div>
            <p className="small text-muted mb-0" style={{ whiteSpace: 'pre-line' }}>
              {order.shipping_address}
            </p>
          </div>
        )}

        {error && <div className="alert alert-danger py-2 small">{error}</div>}

        {!isAlreadyPlaced && order.status === 'pending' && (
          <button
            type="button"
            className="btn w-100 py-2 fw-semibold"
            style={{ backgroundColor: '#704a0d', color: '#fff', borderColor: '#704a0d' }}
            onClick={startPayment}
            disabled={paying}
          >
            {paying ? 'Redirecting to Easebuzz...' : `Pay ₹${order.total_amount} Securely`}
          </button>
        )}

        <p className="text-center text-muted small mt-3 mb-0">
          UPI · Cards · Wallets · Netbanking · Secured by Easebuzz
        </p>
      </div>
    </div>
  );
}

export default function WhatsAppPayPage() {
  return (
    <Suspense
      fallback={
        <div className="container py-5 text-center" style={{ maxWidth: 520 }}>
          Loading payment details...
        </div>
      }
    >
      <WhatsAppPayContent />
    </Suspense>
  );
}
