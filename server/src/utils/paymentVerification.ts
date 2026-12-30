import crypto from 'crypto';

// Constant-time comparison that returns false instead of throwing when the
// caller-supplied signature has a different length than the expected one.
// crypto.timingSafeEqual throws in that case, which would turn a malformed
// signature sent by a client into a 500 response.
export function safeEqualHex(expected: string, provided: string | undefined | null): boolean {
  if (!provided) return false;
  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(provided);
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

// Decide whether an incoming webhook request may proceed.
// Live mode fails closed: a signature header and the exact raw bytes Razorpay
// sent are both required, and the HMAC must match those bytes.
// Mock mode (local setup with no Razorpay keys) keeps accepting requests so
// the documented zero-account demo flow continues to work. The caller passes
// a re-serialized body in that case, which is acceptable only for local flows.
export function checkWebhookAuth(params: {
  isMockMode: boolean;
  signature: string | undefined | null;
  rawBody: string | undefined | null;
  fallbackBody: string;
  webhookSecret: string;
  defaultWebhookSecret: string;
}): boolean {
  const { isMockMode, signature, rawBody, fallbackBody, webhookSecret, defaultWebhookSecret } = params;

  if (isMockMode) return true;

  // A live deployment still sitting on the shipped placeholder webhook secret
  // cannot verify anything safely, because that default value is public.
  if (!webhookSecret || webhookSecret === defaultWebhookSecret) return false;

  if (!signature || !rawBody) return false;

  const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  return safeEqualHex(expected, signature);
}

// Verify a Razorpay checkout signature: HMAC_SHA256(order_id + "|" + payment_id).
// Mock acceptance is the caller's decision (server-side mock mode only); this
// helper always performs the real HMAC check so a forged order_mock_ prefix
// cannot pass on a live deployment.
export function verifyCheckoutHmac(params: {
  orderId: string;
  paymentId: string;
  signature: string | undefined | null;
  secret: string;
}): boolean {
  const { orderId, paymentId, signature, secret } = params;
  if (!orderId || !paymentId || !signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  return safeEqualHex(expected, signature);
}

// Decide whether verify-payment may upgrade a workspace, based on the order
// stored by create-order and on whether the payment id is already recorded
// against a different subscription.
// - If a stored order id exists, the submitted one must match it.
// - If no order was stored, live mode rejects (live orders always go through
//   create-order first) while mock mode allows it, so existing sandbox and
//   local calls that skip create-order keep working.
// - A payment id already tied to another workspace is always rejected, so one
//   payment cannot upgrade two workspaces. Replaying the same payment against
//   the same workspace is left to the caller and stays harmless because the
//   upgrade writes are idempotent.
export function checkPaymentBinding(params: {
  isMockMode: boolean;
  storedOrderId: string | null | undefined;
  submittedOrderId: string;
  paymentId: string;
  paymentOwnerWorkspaceId: string | null | undefined;
  workspaceId: string;
}): { allowed: boolean; reason: string } {
  const { isMockMode, storedOrderId, submittedOrderId, paymentId, paymentOwnerWorkspaceId, workspaceId } = params;

  if (paymentOwnerWorkspaceId && paymentOwnerWorkspaceId !== workspaceId) {
    return { allowed: false, reason: 'payment already used for another workspace' };
  }

  if (storedOrderId) {
    if (storedOrderId !== submittedOrderId) {
      return { allowed: false, reason: 'order does not match the order created for this workspace' };
    }
    return { allowed: true, reason: 'ok' };
  }

  if (!isMockMode) {
    return { allowed: false, reason: 'no order stored for this workspace' };
  }

  void paymentId;
  return { allowed: true, reason: 'ok' };
}

// When a webhook payload carries an amount and currency, they must match the
// Pro price before the event is treated as a paid upgrade. Events without
// those fields (common for order.paid shapes) are not blocked here.
export function webhookAmountMatches(params: {
  amountInPaise?: number | null;
  currency?: string | null;
  expectedAmountInPaise: number;
  expectedCurrency: string;
}): boolean {
  const { amountInPaise, currency, expectedAmountInPaise, expectedCurrency } = params;
  if (amountInPaise !== undefined && amountInPaise !== null && amountInPaise !== expectedAmountInPaise) {
    return false;
  }
  if (currency !== undefined && currency !== null && currency !== '' && currency !== expectedCurrency) {
    return false;
  }
  return true;
}
