import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {
  safeEqualHex,
  checkWebhookAuth,
  verifyCheckoutHmac,
  checkPaymentBinding,
  webhookAmountMatches,
} from '../src/utils/paymentVerification';

function hmacHex(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

const LIVE_SECRET = 'live_secret_value_123456';
const LIVE_WEBHOOK_SECRET = 'live_webhook_secret_123456';
const DEFAULT_WEBHOOK_SECRET = 'rzp_test_mock_webhook_secret';

test('safeEqualHex compares equal and different values', () => {
  assert.equal(safeEqualHex('abc123', 'abc123'), true);
  assert.equal(safeEqualHex('abc123', 'abc124'), false);
});

test('safeEqualHex returns false instead of throwing on length mismatch or missing value', () => {
  assert.equal(safeEqualHex('abc123', 'short'), false);
  assert.equal(safeEqualHex('abc123', ''), false);
  assert.equal(safeEqualHex('abc123', undefined), false);
  assert.equal(safeEqualHex('abc123', null), false);
});

test('verifyCheckoutHmac accepts only the correct signature', () => {
  const orderId = 'order_real_123';
  const paymentId = 'pay_123';
  const signature = hmacHex(LIVE_SECRET, `${orderId}|${paymentId}`);
  assert.equal(verifyCheckoutHmac({ orderId, paymentId, signature, secret: LIVE_SECRET }), true);
  assert.equal(verifyCheckoutHmac({ orderId, paymentId, signature: 'forged-signature', secret: LIVE_SECRET }), false);
  assert.equal(verifyCheckoutHmac({ orderId, paymentId, signature: 'short', secret: LIVE_SECRET }), false);
});

test('verifyCheckoutHmac does not accept an invented order_mock_ id with a fake signature', () => {
  const accepted = verifyCheckoutHmac({
    orderId: 'order_mock_forged123',
    paymentId: 'pay_anything',
    signature: 'not-a-real-signature',
    secret: LIVE_SECRET,
  });
  assert.equal(accepted, false);
});

test('checkWebhookAuth requires a signature header in live mode', () => {
  const rawBody = '{"event":"payment.captured"}';
  const allowed = checkWebhookAuth({
    isMockMode: false,
    signature: undefined,
    rawBody,
    fallbackBody: rawBody,
    webhookSecret: LIVE_WEBHOOK_SECRET,
    defaultWebhookSecret: DEFAULT_WEBHOOK_SECRET,
  });
  assert.equal(allowed, false);
});

test('checkWebhookAuth requires the raw body in live mode', () => {
  const allowed = checkWebhookAuth({
    isMockMode: false,
    signature: hmacHex(LIVE_WEBHOOK_SECRET, '{"event":"payment.captured"}'),
    rawBody: null,
    fallbackBody: '{"event":"payment.captured"}',
    webhookSecret: LIVE_WEBHOOK_SECRET,
    defaultWebhookSecret: DEFAULT_WEBHOOK_SECRET,
  });
  assert.equal(allowed, false);
});

test('checkWebhookAuth verifies the HMAC over the exact raw bytes', () => {
  const rawBody = '{"event":"payment.captured","payload":{"x":1}}';
  const signature = hmacHex(LIVE_WEBHOOK_SECRET, rawBody);
  assert.equal(
    checkWebhookAuth({
      isMockMode: false,
      signature,
      rawBody,
      fallbackBody: rawBody,
      webhookSecret: LIVE_WEBHOOK_SECRET,
      defaultWebhookSecret: DEFAULT_WEBHOOK_SECRET,
    }),
    true
  );
});

test('checkWebhookAuth rejects a signature computed over different bytes than the raw body received', () => {
  const rawBody = '{"a":"x y","b":1}';
  const signatureOverOtherBytes = hmacHex(LIVE_WEBHOOK_SECRET, JSON.stringify({ b: 1, a: 'x y' }));
  assert.equal(
    checkWebhookAuth({
      isMockMode: false,
      signature: signatureOverOtherBytes,
      rawBody,
      fallbackBody: JSON.stringify({ b: 1, a: 'x y' }),
      webhookSecret: LIVE_WEBHOOK_SECRET,
      defaultWebhookSecret: DEFAULT_WEBHOOK_SECRET,
    }),
    false
  );
});

test('checkWebhookAuth fails closed when the live webhook secret is still the shipped default', () => {
  const rawBody = '{"event":"payment.captured"}';
  const signature = hmacHex(DEFAULT_WEBHOOK_SECRET, rawBody);
  assert.equal(
    checkWebhookAuth({
      isMockMode: false,
      signature,
      rawBody,
      fallbackBody: rawBody,
      webhookSecret: DEFAULT_WEBHOOK_SECRET,
      defaultWebhookSecret: DEFAULT_WEBHOOK_SECRET,
    }),
    false
  );
});

test('checkWebhookAuth keeps accepting requests in mock mode for local development', () => {
  assert.equal(
    checkWebhookAuth({
      isMockMode: true,
      signature: undefined,
      rawBody: null,
      fallbackBody: '{"event":"payment.captured"}',
      webhookSecret: DEFAULT_WEBHOOK_SECRET,
      defaultWebhookSecret: DEFAULT_WEBHOOK_SECRET,
    }),
    true
  );
});

test('checkPaymentBinding accepts a payment matching the stored order', () => {
  const binding = checkPaymentBinding({
    isMockMode: false,
    storedOrderId: 'order_123',
    submittedOrderId: 'order_123',
    paymentId: 'pay_1',
    paymentOwnerWorkspaceId: null,
    workspaceId: 'ws_a',
  });
  assert.equal(binding.allowed, true);
});

test('checkPaymentBinding rejects an order that is not the stored one', () => {
  const binding = checkPaymentBinding({
    isMockMode: false,
    storedOrderId: 'order_stored',
    submittedOrderId: 'order_other',
    paymentId: 'pay_1',
    paymentOwnerWorkspaceId: null,
    workspaceId: 'ws_a',
  });
  assert.equal(binding.allowed, false);
});

test('checkPaymentBinding rejects live payments when no order was stored', () => {
  const binding = checkPaymentBinding({
    isMockMode: false,
    storedOrderId: null,
    submittedOrderId: 'order_any',
    paymentId: 'pay_1',
    paymentOwnerWorkspaceId: null,
    workspaceId: 'ws_a',
  });
  assert.equal(binding.allowed, false);
});

test('checkPaymentBinding stays lenient in mock mode when no order was stored', () => {
  const binding = checkPaymentBinding({
    isMockMode: true,
    storedOrderId: null,
    submittedOrderId: 'order_mock_local',
    paymentId: 'pay_1',
    paymentOwnerWorkspaceId: null,
    workspaceId: 'ws_a',
  });
  assert.equal(binding.allowed, true);
});

test('checkPaymentBinding rejects a payment already recorded for another workspace', () => {
  const binding = checkPaymentBinding({
    isMockMode: false,
    storedOrderId: 'order_123',
    submittedOrderId: 'order_123',
    paymentId: 'pay_shared',
    paymentOwnerWorkspaceId: 'ws_other',
    workspaceId: 'ws_a',
  });
  assert.equal(binding.allowed, false);
});

test('checkPaymentBinding allows replaying the same payment against the same workspace', () => {
  const binding = checkPaymentBinding({
    isMockMode: false,
    storedOrderId: 'order_123',
    submittedOrderId: 'order_123',
    paymentId: 'pay_1',
    paymentOwnerWorkspaceId: 'ws_a',
    workspaceId: 'ws_a',
  });
  assert.equal(binding.allowed, true);
});

test('webhookAmountMatches accepts the Pro price and absent amount fields', () => {
  assert.equal(
    webhookAmountMatches({ amountInPaise: 399900, currency: 'INR', expectedAmountInPaise: 399900, expectedCurrency: 'INR' }),
    true
  );
  assert.equal(webhookAmountMatches({ expectedAmountInPaise: 399900, expectedCurrency: 'INR' }), true);
});

test('webhookAmountMatches rejects a different amount or currency', () => {
  assert.equal(
    webhookAmountMatches({ amountInPaise: 100, currency: 'INR', expectedAmountInPaise: 399900, expectedCurrency: 'INR' }),
    false
  );
  assert.equal(
    webhookAmountMatches({ amountInPaise: 399900, currency: 'USD', expectedAmountInPaise: 399900, expectedCurrency: 'INR' }),
    false
  );
});
