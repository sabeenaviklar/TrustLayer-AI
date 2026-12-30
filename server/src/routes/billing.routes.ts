import { Router, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Workspace } from '../models/Workspace';
import { Subscription } from '../models/Subscription';
import { UsageRecord } from '../models/UsageRecord';
import { AuthenticatedRequest, authenticateJWT } from '../middleware/auth';
import { requireWorkspaceMember, requireWorkspaceOwner } from '../middleware/workspaceAccess';
import { validate } from '../middleware/validate';
import { AppError } from '../middleware/errorHandler';
import { UsageService, PLAN_LIMITS } from '../services/usageService';
import { RazorpayService } from '../services/razorpayService';
import { checkPaymentBinding, checkWebhookAuth, webhookAmountMatches } from '../utils/paymentVerification';
import { env } from '../config/env';

const PRO_AMOUNT_IN_PAISE = 399900;
const PRO_CURRENCY = 'INR';
const DEFAULT_WEBHOOK_SECRET = 'rzp_test_mock_webhook_secret';

const router = Router();

const verifyPaymentSchema = z.object({
  body: z.object({
    razorpayOrderId: z.string().min(1, 'Order ID is required'),
    razorpayPaymentId: z.string().min(1, 'Payment ID is required'),
    razorpaySignature: z.string().min(1, 'Signature is required'),
  }),
});

// GET /api/v1/workspaces/:id/billing - Get billing details & subscription status
router.get(
  '/:id/billing',
  authenticateJWT,
  requireWorkspaceMember,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspaceId = new mongoose.Types.ObjectId(req.workspaceId);
      const workspace = await Workspace.findById(workspaceId);
      if (!workspace) throw new AppError('Workspace not found', 404, 'NOT_FOUND');

      let subscription = await Subscription.findOne({ workspaceId });
      if (!subscription) {
        subscription = await Subscription.create({
          workspaceId,
          plan: workspace.plan,
          status: 'active',
        });
      }

      const usage = await UsageService.getUsage(workspaceId);

      res.status(200).json({
        success: true,
        data: {
          plan: workspace.plan,
          status: subscription.status,
          currentPeriodEnd: subscription.currentPeriodEnd || null,
          usage,
          limits: PLAN_LIMITS,
          pricing: {
            pro: {
              amountInPaise: 399900,
              currency: 'INR',
              formattedPrice: '₹3,999 / month',
              checkLimit: PLAN_LIMITS.pro,
            },
          },
          razorpayKeyId: env.RAZORPAY_KEY_ID,
          isMockMode: RazorpayService.isMockMode(),
        },
        error: null,
      });
    } catch (error) {
      next(error);
    }
  }
);

// POST /api/v1/workspaces/:id/billing/create-order - Create Razorpay upgrade order
router.post(
  '/:id/billing/create-order',
  authenticateJWT,
  requireWorkspaceOwner,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspaceId = req.workspaceId!;
      const order = await RazorpayService.createOrder(workspaceId);

      // Save order id to subscription
      await Subscription.findOneAndUpdate(
        { workspaceId: new mongoose.Types.ObjectId(workspaceId) },
        { razorpayOrderId: order.id },
        { upsert: true }
      );

      res.status(200).json({
        success: true,
        data: order,
        error: null,
      });
    } catch (error) {
      next(error);
    }
  }
);

// POST /api/v1/workspaces/:id/billing/verify-payment - Verify payment and upgrade to Pro
router.post(
  '/:id/billing/verify-payment',
  authenticateJWT,
  requireWorkspaceOwner,
  validate(verifyPaymentSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;
      const workspaceId = new mongoose.Types.ObjectId(req.workspaceId);

      const isValid = RazorpayService.verifyPaymentSignature({
        orderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        signature: razorpaySignature,
      });

      if (!isValid) {
        throw new AppError('Payment signature verification failed.', 400, 'INVALID_PAYMENT_SIGNATURE');
      }

      // Bind the verified payment to the order this server created for this
      // workspace, and make sure the same payment cannot upgrade a second
      // workspace. create-order stores razorpayOrderId on the subscription,
      // so in live mode a missing stored order or a mismatch is rejected.
      // Mock mode stays lenient when nothing was stored, to keep the local
      // sandbox flow working.
      const existingSubscription = await Subscription.findOne({ workspaceId });
      const paymentOwner = await Subscription.findOne({ razorpayPaymentId });
      const binding = checkPaymentBinding({
        isMockMode: RazorpayService.isMockMode(),
        storedOrderId: existingSubscription?.razorpayOrderId || null,
        submittedOrderId: razorpayOrderId,
        paymentId: razorpayPaymentId,
        paymentOwnerWorkspaceId: paymentOwner ? paymentOwner.workspaceId.toString() : null,
        workspaceId: workspaceId.toString(),
      });
      if (!binding.allowed) {
        throw new AppError(`Payment could not be verified for this workspace: ${binding.reason}.`, 400, 'PAYMENT_BINDING_FAILED');
      }

      // 30 days subscription period
      const nextMonth = new Date();
      nextMonth.setDate(nextMonth.getDate() + 30);

      // Upgrade workspace to Pro
      const workspace = await Workspace.findByIdAndUpdate(
        workspaceId,
        { plan: 'pro' },
        { new: true }
      );

      // Update Subscription record
      const subscription = await Subscription.findOneAndUpdate(
        { workspaceId },
        {
          plan: 'pro',
          status: 'active',
          razorpayOrderId,
          razorpayPaymentId,
          currentPeriodEnd: nextMonth,
        },
        { upsert: true, new: true }
      );

      // Upgrade current month limit in UsageRecord
      const currentYearMonth = UsageService.getCurrentYearMonth();
      await UsageRecord.findOneAndUpdate(
        { workspaceId, yearMonth: currentYearMonth },
        { limit: PLAN_LIMITS.pro },
        { upsert: true }
      );

      const updatedUsage = await UsageService.getUsage(workspaceId);

      res.status(200).json({
        success: true,
        data: {
          message: 'Workspace successfully upgraded to Pro plan!',
          workspace: {
            id: workspace!._id,
            name: workspace!.name,
            plan: workspace!.plan,
          },
          subscription,
          usage: updatedUsage,
        },
        error: null,
      });
    } catch (error) {
      next(error);
    }
  }
);

// POST /api/v1/workspaces/:id/billing/cancel - Cancel Pro subscription
router.post(
  '/:id/billing/cancel',
  authenticateJWT,
  requireWorkspaceOwner,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const workspaceId = new mongoose.Types.ObjectId(req.workspaceId);

      await Workspace.findByIdAndUpdate(workspaceId, { plan: 'free' });
      await Subscription.findOneAndUpdate(
        { workspaceId },
        { plan: 'free', status: 'cancelled' }
      );

      // Reset monthly usage limit to Free
      const currentYearMonth = UsageService.getCurrentYearMonth();
      await UsageRecord.findOneAndUpdate(
        { workspaceId, yearMonth: currentYearMonth },
        { limit: PLAN_LIMITS.free }
      );

      res.status(200).json({
        success: true,
        data: { message: 'Subscription cancelled. Downgraded to Free tier.' },
        error: null,
      });
    } catch (error) {
      next(error);
    }
  }
);

// POST /api/v1/billing/webhook - Webhook endpoint for Razorpay server-to-server events
export const webhookHandler = async (req: any, res: Response, next: NextFunction) => {
  try {
    const signature = req.headers['x-razorpay-signature'] as string | undefined;
    const rawBody = typeof req.rawBody === 'string' ? req.rawBody : null;

    // Fail closed in live mode: require the signature header and verify the
    // HMAC over the exact bytes Razorpay sent (captured in server/src/index.ts).
    // A missing header must not skip verification, and a re-serialized body
    // would not match the signature Razorpay computed. Mock mode (no Razorpay
    // keys configured for local development) keeps accepting requests.
    const authentic = checkWebhookAuth({
      isMockMode: RazorpayService.isMockMode(),
      signature,
      rawBody,
      fallbackBody: JSON.stringify(req.body ?? {}),
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
      defaultWebhookSecret: DEFAULT_WEBHOOK_SECRET,
    });
    if (!authentic) {
      throw new AppError('Invalid webhook signature', 400, 'INVALID_WEBHOOK_SIGNATURE');
    }

    const event = req.body?.event;
    console.log(`[Razorpay Webhook] Received event: ${event}`);

    if (event === 'payment.captured' || event === 'order.paid') {
      const paymentEntity = req.body.payload?.payment?.entity;
      const orderEntity = req.body.payload?.order?.entity;
      const orderNotes = paymentEntity?.notes || orderEntity?.notes;
      const workspaceId = orderNotes?.workspaceId;
      const amountInPaise = paymentEntity?.amount ?? orderEntity?.amount;
      const currency = paymentEntity?.currency || orderEntity?.currency;

      if (!webhookAmountMatches({ amountInPaise, currency, expectedAmountInPaise: PRO_AMOUNT_IN_PAISE, expectedCurrency: PRO_CURRENCY })) {
        console.warn('[Razorpay Webhook] Ignoring paid event with mismatched amount or currency for workspace:', workspaceId);
      } else if (workspaceId && mongoose.Types.ObjectId.isValid(workspaceId)) {
        const workspaceObjectId = new mongoose.Types.ObjectId(workspaceId);
        await Workspace.findByIdAndUpdate(workspaceObjectId, { plan: 'pro' });

        // Mirror the verify-payment upgrade so a workspace upgraded only via
        // webhook also gets a period end and the Pro monthly limit, instead
        // of keeping the Free limit stored on the current UsageRecord.
        const nextMonth = new Date();
        nextMonth.setDate(nextMonth.getDate() + 30);
        await Subscription.findOneAndUpdate(
          { workspaceId: workspaceObjectId },
          { plan: 'pro', status: 'active', currentPeriodEnd: nextMonth },
          { upsert: true }
        );
        const currentYearMonth = UsageService.getCurrentYearMonth();
        await UsageRecord.findOneAndUpdate(
          { workspaceId: workspaceObjectId, yearMonth: currentYearMonth },
          { limit: PLAN_LIMITS.pro },
          { upsert: true }
        );
      }
    }

    res.status(200).json({ status: 'ok' });
  } catch (error) {
    next(error);
  }
};

export default router;
