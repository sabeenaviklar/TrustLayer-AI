import { env } from '../config/env';
import { checkWebhookAuth, verifyCheckoutHmac } from '../utils/paymentVerification';

export interface RazorpayOrder {
  id: string;
  amount: number; // in smallest currency unit (e.g. paise / cents)
  currency: string;
  keyId: string;
  isMock: boolean;
  notes?: Record<string, string>;
}

export class RazorpayService {
  /**
   * Determine if we are running in mock mode or live test/prod mode
   */
  static isMockMode(): boolean {
    return (
      !env.RAZORPAY_KEY_ID ||
      env.RAZORPAY_KEY_ID.includes('mock') ||
      !env.RAZORPAY_KEY_SECRET ||
      env.RAZORPAY_KEY_SECRET.includes('mock')
    );
  }

  /**
   * Create an order for a plan upgrade
   * Standard Pro Plan price: ₹3,999 (~$49) / month = 399900 paise
   */
  static async createOrder(
    workspaceId: string,
    amountInPaise: number = 399900,
    currency: string = 'INR'
  ): Promise<RazorpayOrder> {
    const isMock = this.isMockMode();

    if (isMock) {
      // Return simulated mock order
      const mockOrderId = `order_mock_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      return {
        id: mockOrderId,
        amount: amountInPaise,
        currency,
        keyId: env.RAZORPAY_KEY_ID,
        isMock: true,
        notes: {
          workspaceId,
          plan: 'pro',
        },
      };
    }

    // Call live Razorpay API
    const authHeader = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64');
    const response = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Basic ${authHeader}`,
      },
      body: JSON.stringify({
        amount: amountInPaise,
        currency,
        receipt: `rcpt_${workspaceId}_${Date.now()}`,
        notes: {
          workspaceId,
          plan: 'pro',
        },
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Razorpay API error (${response.status}): ${errorText}`);
    }

    const orderData: any = await response.json();
    return {
      id: orderData.id,
      amount: orderData.amount,
      currency: orderData.currency,
      keyId: env.RAZORPAY_KEY_ID,
      isMock: false,
      notes: orderData.notes,
    };
  }

  /**
   * Verify Razorpay payment signature
   */
  static verifyPaymentSignature(params: {
    orderId: string;
    paymentId: string;
    signature: string;
  }): boolean {
    const { orderId, paymentId, signature } = params;

    // Mock checkout is accepted only when this server is running with mock
    // keys. An order_mock_ prefix on its own proves nothing: a client can
    // invent that prefix on a live deployment, so it must not bypass the
    // HMAC check here.
    if (this.isMockMode()) {
      return Boolean(paymentId && orderId);
    }

    return verifyCheckoutHmac({
      orderId,
      paymentId,
      signature,
      secret: env.RAZORPAY_KEY_SECRET,
    });
  }

  /**
   * Verify incoming Razorpay webhook signature
   */
  static verifyWebhookSignature(payload: string, signature: string): boolean {
    return checkWebhookAuth({
      isMockMode: this.isMockMode(),
      signature,
      rawBody: payload,
      fallbackBody: payload,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
      defaultWebhookSecret: 'rzp_test_mock_webhook_secret',
    });
  }
}
