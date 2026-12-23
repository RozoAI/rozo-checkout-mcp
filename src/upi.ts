/**
 * UPI handoff for payers in India.
 *
 * This server cannot take a UPI payment: sign-in, billing details and the UPI
 * approval all happen in the payer's browser on mugglelink.com (MuggleLink,
 * with Razorpay). What it can do is the step the upi.rozo.ai entry page does:
 *
 *   prepare POST {MUGGLELINK}/api/invoice/prepare { pay_url, source, ... }
 *           -> 201 { order_id, base_amount_minor, service_fee_minor,
 *                    charged_amount_minor, markup_bps, quote_expires_at, ... }
 *
 * That call is public and keyless. It reads the payment link, quotes it and
 * saves a DRAFT order (MuggleLink checks the price again at the pay step). No money moves and nothing payable exists until the
 * payer signs in and pays on the page. Amount limits, country tier and identity
 * rules are enforced there, at the pay step, so this tool never promises that
 * the page will accept the payment.
 *
 * Nothing here computes an amount: every value comes from MuggleLink and is
 * checked before it is shown. An answer that fails a check is never turned
 * into a checkout link.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { rawRequest, UpstreamError, type FetchLike } from './api';
import { InputError, parseCoinbaseLink } from './ids';
import { SUPPORT } from './support';

export const MUGGLELINK_BASE = 'https://mugglelink.com';
/** Never hand out a checkout page with less than this left on the price lock. */
export const UPI_MIN_REMAINING_MS = 10 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** $1,000,000.00 in cents: a sanity ceiling, not a product limit. */
const MAX_MINOR = 100_000_000;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

function fail(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error: { code, message }, ...extra }, null, 2) }], isError: true };
}

function cents(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_MINOR ? v : null;
}

/** Integer cents -> "12.34". */
export function usdFromCents(minor: number): string {
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
}

function clean(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, max);
  return s || null;
}

export interface UpiDraft {
  orderId: string;
  merchant: string | null;
  baseMinor: number;
  feeMinor: number;
  chargedMinor: number;
  feeBps: number | null;
  quoteExpiresAtMs: number | null;
}

/**
 * MuggleLink prepare answer -> a draft, or null when it does not look exactly
 * like an unpaid USD draft whose lines add up.
 */
export function upiDraftFromBody(body: any): UpiDraft | null {
  if (!body || typeof body !== 'object') return null;
  const orderId = typeof body.order_id === 'string' ? body.order_id.trim().toLowerCase() : '';
  if (!UUID_RE.test(orderId)) return null;
  if (body.currency !== 'USD' || body.payin_state !== 'draft') return null;
  const baseMinor = cents(body.base_amount_minor);
  const feeMinor = cents(body.service_fee_minor);
  const chargedMinor = cents(body.charged_amount_minor);
  if (baseMinor === null || feeMinor === null || chargedMinor === null) return null;
  if (baseMinor <= 0 || chargedMinor < baseMinor || baseMinor + feeMinor !== chargedMinor) return null;
  const feeBps = typeof body.markup_bps === 'number' && Number.isInteger(body.markup_bps) && body.markup_bps >= 0 && body.markup_bps <= 10_000 ? body.markup_bps : null;
  let quoteExpiresAtMs: number | null = null;
  if (body.quote_expires_at !== null && body.quote_expires_at !== undefined) {
    const ms = typeof body.quote_expires_at === 'string' ? Date.parse(body.quote_expires_at) : NaN;
    if (!Number.isFinite(ms)) return null;
    quoteExpiresAtMs = ms;
  }
  return { orderId, merchant: clean(body.merchant, 120), baseMinor, feeMinor, chargedMinor, feeBps, quoteExpiresAtMs };
}

const KNOWN_REFUSALS: Readonly<Record<string, { code: string; message: string }>> = {
  unsupported_url: { code: 'BAD_LINK', message: 'MuggleLink does not accept this payment link.' },
  not_payable: { code: 'NOT_PAYABLE', message: 'This payment link cannot be paid by UPI.' },
  expired: { code: 'LINK_EXPIRED', message: 'This payment link has expired. Ask for a fresh link.' },
  rate_limit_exceeded: { code: 'RATE_LIMITED', message: 'Too many UPI checkout requests right now. Retry in a minute.' },
  upstream_error: { code: 'UPSTREAM_ERROR', message: 'The payment link could not be read right now. Retry in a minute.' },
};

/** A non-201 prepare answer -> a tool error. Nothing was created that can be paid. */
export function upiFailure(status: number, body: any): { code: string; message: string; reason: string | null } {
  const type = typeof body?.error?.type === 'string' ? body.error.type : '';
  const known = (Object.hasOwn(KNOWN_REFUSALS, type) ? KNOWN_REFUSALS[type] : undefined) ?? (status === 429 ? KNOWN_REFUSALS.rate_limit_exceeded : undefined);
  const reason = clean(body?.error?.message, 240);
  if (known) return { ...known, reason };
  if (status >= 400 && status < 500) return { code: 'UPI_REFUSED', message: 'MuggleLink refused this payment link for UPI.', reason };
  return { code: `HTTP_${status}`, message: 'UPI checkout is unavailable right now. Retry in a minute, or pay with crypto through create_deposit_order.', reason: null };
}

export interface UpiToolContext {
  fetchFn: FetchLike;
  src: string;
  now?: () => number;
}

const UPI_SCOPE =
  'UPI is for payers in India who hold a UPI app; anyone else should pay with crypto through create_deposit_order. ';

export function registerUpiTools(server: McpServer, ctx: UpiToolContext): void {
  const now = ctx.now ?? (() => Date.now());

  server.registerTool(
    'upi_create_checkout',
    {
      title: 'Start a UPI checkout (India)',
      description:
        'Starts paying an OpenRouter top-up or another Coinbase payment link by UPI, for a payer in India. ' +
        'Takes the payment link URL, has MuggleLink read the invoice and quote it, and returns checkoutUrl: the mugglelink.com page where the payer signs in with an email code, enters billing details and approves the payment in their UPI app (processed by Razorpay). ' +
        'Also returns the invoice amount, the service fee and the total in USD as quoted now, and quoteExpiresAt. The checkout page shows the final amount, converted to INR, and that is the amount that counts. ' +
        UPI_SCOPE +
        'This server cannot sign in, enter details or pay for the user, and cannot read the order afterwards: the checkout page shows progress and the receipt. ' +
        'Per-order and daily limits and identity checks apply on the page and it can refuse before any payment is made; that charges nothing. ' +
        'If the payer approved the payment in their UPI app and the page has not confirmed it yet, the invoice is NOT unpaid: do not pay again by any method; wait, then contact support. ' +
        'Saves an unpaid draft order only; moves no funds. Do not also call create_deposit_order for the same link: pay an invoice by one method only.',
      inputSchema: {
        url: z.string().describe('Coinbase payment link: https://payments.coinbase.com/payment-links/pl_... or .../payment-sessions/paymentSession_...'),
        locale: z.enum(['en', 'hi']).optional().describe('Language of the checkout page: en (default) or hi.'),
      },
      annotations: { title: 'Start a UPI checkout (India)', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ url, locale }) => {
      try {
        const link = parseCoinbaseLink(url);
        const res = await rawRequest(
          ctx.fetchFn,
          'POST',
          `${MUGGLELINK_BASE}/api/invoice/prepare`,
          {
            pay_url: link.url,
            source: 'upi_rozo',
            locale: locale ?? 'en',
            entry_host: 'mcp.rozo.ai',
            entry_point: 'mcp',
            attribution: { utm_source: 'rozo-checkout-mcp', utm_medium: 'mcp', ref: ctx.src.slice(0, 100) },
          },
          {},
          // workerd rejects redirect: 'error'; 'manual' turns a redirect into a non-201 answer.
          { redirect: 'manual' },
        );
        if (res.status !== 201) {
          const f = upiFailure(res.status, res.json);
          return fail(f.code, f.message, { linkId: link.linkId, httpStatus: res.status, ...(f.reason ? { reason: f.reason } : {}), nothingToPay: true });
        }
        const draft = upiDraftFromBody(res.json);
        if (!draft) {
          return fail('CHECKOUT_INCOMPLETE', 'MuggleLink answered without a complete draft order. No checkout link is given; retry in a minute.', { linkId: link.linkId, nothingToPay: true });
        }
        if (draft.quoteExpiresAtMs !== null && draft.quoteExpiresAtMs - now() < UPI_MIN_REMAINING_MS) {
          return fail('NOT_ENOUGH_TIME', 'Less than 10 minutes remain on this payment link. Ask for a fresh link before starting a UPI checkout.', { linkId: link.linkId, nothingToPay: true });
        }
        return ok({
          method: 'upi',
          checkoutUrl: `${MUGGLELINK_BASE}/invoice/${draft.orderId}`,
          orderId: draft.orderId,
          linkId: link.linkId,
          merchant: draft.merchant,
          currency: 'USD',
          invoiceUsd: usdFromCents(draft.baseMinor),
          serviceFeeUsd: usdFromCents(draft.feeMinor),
          totalUsd: usdFromCents(draft.chargedMinor),
          feeBps: draft.feeBps,
          quoteExpiresAt: draft.quoteExpiresAtMs !== null ? new Date(draft.quoteExpiresAtMs).toISOString() : null,
          state: 'draft_unpaid',
          userSteps: [
            'Open checkoutUrl in a browser.',
            'Sign in with the code MuggleLink emails you.',
            'Enter the billing details the page asks for.',
            'Approve the payment once in your UPI app. The page shows the amount in INR.',
            'Stay on the page: it shows when the invoice is paid and gives the receipt.',
          ],
          notes: [
            UPI_SCOPE.trim(),
            'Whoever opens checkoutUrl first and signs in owns this order: give it only to the payer.',
            'The amounts here are the quote at this moment. The checkout page shows the final amount; if it differs, the page is right.',
            'Limits and identity checks apply on the page. If it refuses BEFORE the payer approves anything in the UPI app, nothing is charged and the invoice can be paid with crypto through create_deposit_order instead.',
            'Once the payer has approved the payment in the UPI app, never pay this invoice again by any method, even if the page is slow, shows an error or the receipt is late. Wait, then write to support with the orderId.',
            'This server cannot read the order after this point. For help, the payer writes to ' + SUPPORT.email + ' with the orderId.',
          ],
        });
      } catch (err) {
        if (err instanceof InputError) return fail(err.code, err.message);
        if (err instanceof UpstreamError) return fail(err.code, 'UPI checkout is unavailable right now. Retry in a minute, or pay with crypto through create_deposit_order.', { httpStatus: err.httpStatus, nothingToPay: true });
        return fail('INTERNAL', 'Unexpected error.');
      }
    },
  );
}
