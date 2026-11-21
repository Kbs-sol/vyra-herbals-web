'use client';

/**
 * The website's checkout entry point (cart + product page "Buy Now").
 *
 * Credit: VJ <vijayprasadvvp@gmail.com>
 *
 * Primary path : Shiprocket Checkout (hosted iframe: OTP login, saved addresses,
 *                UPI / cards / wallets / COD). Used automatically once Shiprocket
 *                keys are configured on the server.
 * Fallback path: the existing native checkout (<Checkout/> -> Easebuzz / COD).
 *                Used when Shiprocket is not configured, switched off (env or
 *                /admin/shiprocket), its script or token call fails, or the
 *                visitor chooses it. WhatsApp ordering is a separate server flow
 *                that always uses Easebuzz and is not touched by any of this.
 *
 * Nothing here can block an order: every failure ends in the native checkout.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { API_PATH } from '@/constants';
import { supabase } from '@/utils/supabaseClient';
import { trackEvent } from '@/utils/analytics';
import Checkout from '@/PageComponents/Checkout';
import { useCart } from '../Contexts/CartContext';

interface SrStatus {
  enabled: boolean;
  scriptUrl?: string;
  styleUrl?: string;
  /** Admin placement switches (/admin/shiprocket). Missing = on. */
  cart?: boolean;
  buyNow?: boolean;
}

declare global {
  interface Window {
    HeadlessCheckout?: {
      addToCart: (
        event: Event | React.MouseEvent,
        token: string,
        opts?: { fallbackUrl?: string },
        cb?: (r: any) => void,
      ) => void;
    };
    /** Officially documented Custom Website entry-point (preferred over addToCart). */
    shiprocketCheckoutCustomHandler?: (opts: {
      token: string;
      fallbackUrl?: string;
      callback?: (r: any) => void;
    }) => void;
  }
}

// ---- status (one request per page load, shared by every button on the page) ----
let statusPromise: Promise<SrStatus> | null = null;
function loadStatus(): Promise<SrStatus> {
  if (!statusPromise) {
    statusPromise = (async () => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4000);
      try {
        const res = await fetch(`${API_PATH}/shiprocket/status`, { signal: ctrl.signal });
        if (!res.ok) return { enabled: false };
        const j = await res.json();
        return j && j.enabled && j.scriptUrl ? (j as SrStatus) : { enabled: false };
      } catch {
        return { enabled: false };
      } finally {
        clearTimeout(t);
      }
    })();
  }
  return statusPromise;
}

// ---- Shiprocket script loader (url comes from the server: staging vs production) ----
let scriptLoader: Promise<void> | null = null;
function loadShiprocket(scriptUrl: string, styleUrl?: string): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('no window'));
  if (window.HeadlessCheckout) return Promise.resolve();
  if (scriptLoader) return scriptLoader;
  scriptLoader = new Promise<void>((resolve, reject) => {
    if (styleUrl && !document.querySelector(`link[href="${styleUrl}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = styleUrl;
      document.head.appendChild(link);
    }
    const timer = setTimeout(() => reject(new Error('Shiprocket script timed out')), 8000);
    const s = document.createElement('script');
    s.src = scriptUrl;
    s.async = true;
    s.onload = () => {
      clearTimeout(timer);
      window.HeadlessCheckout ? resolve() : reject(new Error('HeadlessCheckout missing'));
    };
    s.onerror = () => {
      clearTimeout(timer);
      reject(new Error('Shiprocket script failed to load'));
    };
    document.head.appendChild(s);
  }).catch((e) => {
    scriptLoader = null; // allow a retry on the next click
    throw e;
  });
  return scriptLoader;
}

interface Props {
  cartItems: any[];
  /** Set for a "Buy Now" on a product page; null for the cart. */
  product: any | null;
  quantity?: number;
}

const CheckoutEntry: React.FC<Props> = ({ cartItems, product, quantity = 1 }) => {
  const { appliedCoupon } = useCart();
  const [status, setStatus] = useState<SrStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [nativeSignal, setNativeSignal] = useState(0);
  const [forceNative, setForceNative] = useState(false);

  const isDirect = !(cartItems && cartItems.length > 0) && !!product;
  const lines: Array<{ id: number; quantity: number }> = isDirect
    ? [{ id: product.id, quantity }]
    : (cartItems || []).map((i: any) => ({ id: i.id, quantity: i.quantity }));

  const openNative = useCallback(() => setNativeSignal((n) => n + 1), []);

  useEffect(() => {
    let alive = true;
    loadStatus().then((s) => {
      if (!alive) return;
      setStatus(s);
      if (s.enabled && s.scriptUrl) loadShiprocket(s.scriptUrl, s.styleUrl).catch(() => {}); // warm up
    });
    return () => {
      alive = false;
    };
  }, []);

  // Shiprocket's own "fallbackUrl" or Fastrr redirect params land here.
  // Clean Fastrr params up without triggering native checkout.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sp = new URLSearchParams(window.location.search);
    if (sp.get('native') === '1') {
      setForceNative(true);
      const url = new URL(window.location.href);
      url.searchParams.delete('native');
      [...url.searchParams.keys()].filter((k) => k.startsWith('attributes[')).forEach((k) => url.searchParams.delete(k));
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
      setTimeout(openNative, 150);
      return;
    }
    // Fastrr appends attributes[fastrr_redirect*] via history.pushState when it
    // initialises. Strip them silently so Next.js router cannot react to the URL change.
    const fastrrKeys = [...sp.keys()].filter((k) => k.startsWith('attributes['));
    if (fastrrKeys.length > 0) {
      const url = new URL(window.location.href);
      fastrrKeys.forEach((k) => url.searchParams.delete(k));
      const qs = url.search === '?' ? '' : url.search;
      window.history.replaceState({}, '', `${url.pathname}${qs}${url.hash}`);
    }
  }, [openNative]);

  // Admin can offer Shiprocket on the cart only, or on product-page Buy Now only.
  const placementOn = isDirect ? status?.buyNow !== false : status?.cart !== false;
  const useShiprocket = !!status?.enabled && placementOn && !forceNative;

  const onShiprocketClick = async (event: React.MouseEvent) => {
    if (busy || !lines.length) return;
    setBusy(true);
    // If Shiprocket cannot start (its servers error, or the buyer taps "Click here to continue"),
    // custom.js sends the buyer to this URL. ?native=1 makes that land straight in the native checkout.
    const fallbackUrl = `${window.location.origin}${window.location.pathname}?native=1`;
    try {
      await loadShiprocket(status!.scriptUrl!, status!.styleUrl);

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.access_token) headers.Authorization = `Bearer ${session.access_token}`;
      } catch { /* guests may check out through Shiprocket */ }

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      let res: Response;
      try {
        res = await fetch(`${API_PATH}/shiprocket/token`, {
          method: 'POST',
          headers,
          signal: ctrl.signal,
          body: JSON.stringify({
            items: lines,
            scope: isDirect ? 'direct' : 'cart',
            // A coupon is validated against the cart it was applied to, so only cart checkouts carry it.
            couponCode: !isDirect ? appliedCoupon?.code || null : null,
          }),
        });
      } finally {
        clearTimeout(timer);
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.token) throw new Error(json?.error || `token ${res.status}`);

      const value = lines.length
        ? (isDirect ? [{ price: Number(product.price) || 0, quantity }] : cartItems).reduce(
            (t: number, i: any) => t + Number(i.price || 0) * Number(i.quantity || 1),
            0,
          )
        : 0;
      const checkoutItems = isDirect ? [{ ...(product || {}), quantity }] : cartItems;
      trackEvent('InitiateCheckout', {
        content_ids: checkoutItems.map((l: any) => String(l.handle || l.id)),
        content_type: 'product',
        value,
        currency: 'INR',
        num_items: lines.reduce((n, l) => n + l.quantity, 0),
      });

      // Tell Shiprocket's custom.js the full cart so it encodes the right items in
      // the iframe URL hash (#cart=...). The button data-attributes only carry the first
      // line; the global is used for multi-item carts.
      (window as any).__fastrr_cart = lines.map((l) => ({
        variant_id: String(l.id + 9000000000),
        quantity: l.quantity,
      }));

      // Suppress Fastrr's history.pushState so Next.js App Router does not react to
      // URL changes and unmount this component (which would remove fastrr-main-container).
      const _origPush = window.history.pushState.bind(window.history);
      const restorePush = () => { window.history.pushState = _origPush; };
      const pushRestoreTimer = setTimeout(restorePush, 15000);
      (window.history as any).pushState = (
        state: unknown, title: string, url?: string | URL | null,
      ) => {
        if (typeof url === 'string' && url.includes('fastrr_redirect')) {
          // Convert Fastrr's pushState to a silent replaceState with clean URL
          // so the browser history entry is not created and Next.js is not notified.
          try {
            const cleanUrl = new URL(url, window.location.href);
            ['attributes[fastrr_redirect_uuid]', 'attributes[fastrr_redirect]', 'attributes[fastrr_redirect_time]'].forEach(
              (k) => cleanUrl.searchParams.delete(k),
            );
            window.history.replaceState(state, title, cleanUrl.toString());
          } catch { /* ignore malformed urls */ }
          return;
        }
        _origPush(state, title, url);
      };

      const ensureIframePaymentAllow = (iframe: Element) => {
        const cur = (iframe.getAttribute('allow') || '').trim();
        if (/\bpayment\s+\*/.test(cur)) return;
        const cleaned = cur
          .split(';')
          .map((s) => s.trim())
          .filter((s) => s && !/^payment\b/i.test(s));
        cleaned.push('payment *');
        iframe.setAttribute('allow', cleaned.join('; '));
      };

      // Grant `payment *` to Shiprocket's #headless-iframe AND any nested gateway/Razorpay/Cashfree
      // iframes synchronously right BEFORE they connect to the live DOM.
      // Samsung Internet & Chrome Android snapshot Permissions-Policy when the iframe connects.
      const grantPaymentAllow = (nodes: unknown[]) => {
        for (const node of nodes) {
          if (!(node instanceof Element)) continue;
          if (node.tagName === 'IFRAME') {
            ensureIframePaymentAllow(node);
          } else {
            node.querySelectorAll('iframe').forEach(ensureIframePaymentAllow);
          }
        }
      };

      const _origPrepend = Element.prototype.prepend;
      const _origAppend = Element.prototype.append;
      const _origAppendChild = Node.prototype.appendChild;
      const _origInsertBefore = Node.prototype.insertBefore;
      const _origCreateElement = document.createElement.bind(document);

      const restoreInsert = () => {
        if (Element.prototype.prepend !== _origPrepend) Element.prototype.prepend = _origPrepend;
        if (Element.prototype.append !== _origAppend) Element.prototype.append = _origAppend;
        if (Node.prototype.appendChild !== _origAppendChild) Node.prototype.appendChild = _origAppendChild;
        if (Node.prototype.insertBefore !== _origInsertBefore) Node.prototype.insertBefore = _origInsertBefore;
        if (document.createElement !== _origCreateElement) document.createElement = _origCreateElement;
      };
      // Keep hooks active through OTP + address + payment (10 min max, or until modal closes in onDone).
      const HOOK_TTL_MS = 10 * 60 * 1000;
      const insertRestoreTimer = setTimeout(restoreInsert, HOOK_TTL_MS);

      Element.prototype.prepend = function (...nodes: (Node | string)[]) {
        try { grantPaymentAllow(nodes); } catch { /* ignore */ }
        return _origPrepend.apply(this, nodes);
      };
      Element.prototype.append = function (...nodes: (Node | string)[]) {
        try { grantPaymentAllow(nodes); } catch { /* ignore */ }
        return _origAppend.apply(this, nodes);
      };
      Node.prototype.appendChild = function <T extends Node>(node: T): T {
        try { grantPaymentAllow([node]); } catch { /* ignore */ }
        return _origAppendChild.call(this, node) as T;
      };
      Node.prototype.insertBefore = function <T extends Node>(node: T, child: Node | null): T {
        try { grantPaymentAllow([node]); } catch { /* ignore */ }
        return _origInsertBefore.call(this, node, child) as T;
      };
      document.createElement = function (tagName: string, options?: ElementCreationOptions) {
        const el = _origCreateElement(tagName, options);
        if (typeof tagName === 'string' && tagName.toLowerCase() === 'iframe') {
          try { ensureIframePaymentAllow(el); } catch { /* ignore */ }
        }
        return el;
      } as typeof document.createElement;

      // Secondary guard for any later payment subframes created via innerHTML or portal updates.
      const observer = new MutationObserver(() => {
        document.querySelectorAll('iframe').forEach(ensureIframePaymentAllow);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const observerTimer = setTimeout(() => observer.disconnect(), HOOK_TTL_MS);

      // Failure guard. When Shiprocket's servers cannot load the session, the iframe posts
      // {trigger:'headless-redirect', actions:[{action:'redirectTo', data:{url: <fallbackUrl>?attributes[fastrr_redirect]=1..}}]}
      // and custom.js answers with window.location.href = url: a full page reload that drops the buyer on the
      // product page with no checkout. Intercept ONLY that fallback redirect (the success redirect to
      // /shiprocket/return has no fastrr_redirect marker), close the drawer in place and open native checkout.
      let guardTimer: ReturnType<typeof setTimeout> | undefined;
      const onFailureMessage = (ev: MessageEvent) => {
        try {
          if (!/(^|\.)(pickrr\.com|shiprocket\.(com|in))$/i.test(new URL(ev.origin).hostname)) return;
          const d: any = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
          if (d?.trigger !== 'headless-redirect' || !Array.isArray(d.actions)) return;
          const act = d.actions.find((a: any) => a?.action === 'redirectTo');
          const target = act?.data?.url;
          if (typeof target !== 'string' || !target.includes('fastrr_redirect')) return;
          ev.stopImmediatePropagation();
          console.warn('[checkout] Shiprocket could not start; opening native checkout');
          closeFastrrDrawer();
          onDone();
          toast.info('Opening standard checkout...', { position: 'bottom-center', autoClose: 1500 });
          openNative();
        } catch { /* never let the guard itself break checkout */ }
      };
      const closeFastrrDrawer = () => {
        ['headless-container', 'fastrr-main-container', 'fastrr-pre-loader'].forEach((id) =>
          document.getElementById(id)?.remove(),
        );
        document.body.style.overflow = 'auto';
        document.body.style.height = '';
        document.querySelectorAll('.sr-headless-checkout').forEach((e) => e.removeAttribute('disabled'));
      };
      const onDone = () => {
        clearTimeout(pushRestoreTimer);
        clearTimeout(insertRestoreTimer);
        clearTimeout(observerTimer);
        observer.disconnect();
        if (guardTimer) clearTimeout(guardTimer);
        window.removeEventListener('message', onFailureMessage, true);
        restorePush();
        restoreInsert();
        setBusy(false);
      };
      // Clear any orphaned Shiprocket container from an interrupted attempt so CHECKOUT_ALREADY_INIT never drops clicks.
      if (document.getElementById('fastrr-main-container') || document.getElementById('headless-container')) {
        closeFastrrDrawer();
      }
      // capture phase on window runs before custom.js's bubble-phase listener
      window.addEventListener('message', onFailureMessage, true);
      guardTimer = setTimeout(() => {
        window.removeEventListener('message', onFailureMessage, true);
      }, 10 * 60 * 1000);

      // Prefer the officially documented Custom Website handler when available;
      // fall back to HeadlessCheckout.addToCart.
      if (typeof window.shiprocketCheckoutCustomHandler === 'function') {
        window.shiprocketCheckoutCustomHandler({ token: json.token, fallbackUrl, callback: onDone });
      } else {
        window.HeadlessCheckout!.addToCart(event, json.token, { fallbackUrl }, onDone);
      }
      setTimeout(() => setBusy(false), 4000); // re-enable button if drawer closes without calling callback
    } catch (e) {
      console.warn('[checkout] Shiprocket unavailable, using native checkout:', (e as Error).message);
      setBusy(false);
      toast.info('Opening standard checkout...', { position: 'bottom-center', autoClose: 1500 });
      openNative();
    }
  };

  const isCart = !isDirect;
  return (
    <>
      <Checkout
        cartItems={cartItems}
        product={product}
        quantity={quantity}
        hideTrigger={useShiprocket}
        openSignal={nativeSignal}
      />
      {useShiprocket && (
        <div id="checkout-entry">
          <button
            type="button"
            id="shiprocket-checkout-button"
            className="w-100 rounded-1 buy-button btn"
            style={{ backgroundColor: '#704a0d', color: '#fff', borderColor: '#704a0d' }}
            onClick={onShiprocketClick}
            disabled={busy || !lines.length}
            aria-label="Secure checkout: UPI, cards, wallets and cash on delivery"
            data-variant-id={lines.length > 0 ? String(lines[0].id + 9000000000) : undefined}
            data-quantity={lines.length > 0 ? String(lines[0].quantity) : undefined}
          >
            {busy ? 'Opening secure checkout...' : isCart ? 'Proceed to Checkout' : 'Buy Now'}
          </button>
          <p className="text-center small mt-2 mb-0" style={{ color: '#6b7280' }}>
            UPI · Cards · Wallets · Cash on Delivery
            <br />
            <button
              type="button"
              id="native-checkout-link"
              className="btn btn-link p-0 small"
              style={{ color: '#6b7280', textDecoration: 'underline' }}
              onClick={openNative}
            >
              Problem checking out? Use standard checkout
            </button>
          </p>
        </div>
      )}
    </>
  );
};

export default CheckoutEntry;
