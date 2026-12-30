import crypto from "node:crypto";
import express from "express";
import mongoose from "mongoose";
import { applicationDefault, cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import User from "../modals/user.js";
import Tweet from "../modals/tweet.js";

export const plans = Object.freeze({
  Free: { price: 0, limit: 1 },
  Bronze: { price: 100, limit: 3 },
  Silver: { price: 300, limit: 5 },
  Gold: { price: 1000, limit: Infinity },
});

export function paymentWindow(date = new Date()) {
  const hour = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23",
  }).format(date));
  return hour === 10;
}

export function paymentCutoff(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", minute: "2-digit", second: "2-digit",
  }).formatToParts(date);
  const minute = Number(parts.find(part => part.type === "minute").value);
  const second = Number(parts.find(part => part.type === "second").value);
  return date.getTime() + ((60 - minute) * 60 - second) * 1000 - date.getMilliseconds();
}

export function monthKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit",
  }).format(date);
}

const orderSchema = new mongoose.Schema({
  _id: String,
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  plan: { type: String, required: true },
  paymentId: { type: String, unique: true, sparse: true },
  createdAt: { type: Date, default: Date.now },
  activated: { type: Boolean, default: false },
  expiresAt: Date,
  emailSent: { type: Boolean, default: false },
  emailSendingAt: Date,
  lastCheckedAt: Date,
  reviewRequired: { type: Boolean, default: false },
}, { versionKey: false });
const Order = mongoose.models.SubscriptionOrder || mongoose.model("SubscriptionOrder", orderSchema);

function firebaseAuth() {
  let app = getApps().find(item => item.name === "twiller-subscriptions");
  if (!app) {
    const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    app = initializeApp({
      projectId: "twiller-efad3", // Match the Firebase project used by the web client.
      credential: json ? cert(JSON.parse(json)) : applicationDefault(),
    }, "twiller-subscriptions");
  }
  return getAuth(app);
}

export async function requireUser(req, res, next) {
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
  if (!token) return res.status(401).json({ message: "Please sign in again." });
  let identity;
  try {
    identity = await firebaseAuth().verifyIdToken(token, true);
  } catch (error) {
    const code = typeof error?.code === "string" && /^[a-z0-9/-]{1,80}$/i.test(error.code) ? error.code : "unknown";
    const invalidSession = ["auth/id-token-expired", "auth/id-token-revoked", "auth/invalid-id-token", "auth/argument-error", "auth/user-not-found", "auth/user-disabled"].includes(code);
    // Never log tokens, credentials or raw SDK error messages.
    console.warn("Firebase session verification failed", { code });
    return res.status(invalidSession ? 401 : 503).json({ message: invalidSession
      ? "Your session could not be verified. Please sign in again."
      : "Session verification is temporarily unavailable. Please try again later." });
  }
  if (!identity.email || !identity.email_verified) {
    return res.status(403).json({ message: "Please verify your email address first." });
  }
  try {
    const email = identity.email.toLowerCase();
    const escaped = email.replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");
    const user = await User.findOneAndUpdate({
      email: { $regex: `^${escaped}$`, $options: "i" },
      $or: [{ firebaseUid: identity.uid }, { firebaseUid: { $exists: false } }, { firebaseUid: null }],
    }, { $set: { firebaseUid: identity.uid } }, { new: true });
    if (!user) return res.status(403).json({ message: "Account could not be verified." });
    req.account = user;
    next();
  } catch {
    res.status(503).json({ message: "Account verification is temporarily unavailable." });
  }
}

async function sendInvoice(order, user) {
  if (!process.env.BREVO_API_KEY || !process.env.BREVO_SENDER_EMAIL) throw new Error("Email unavailable");
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      sender: { name: "Twiller", email: process.env.BREVO_SENDER_EMAIL },
      to: [{ email: user.email }],
      subject: "Twiller subscription invoice",
      textContent: `Invoice: ${order._id}\nDate: ${order.createdAt.toISOString()}\nPlan: ${order.plan}\nAmount paid: INR ${plans[order.plan].price}\nTweet limit: ${plans[order.plan].limit === Infinity ? "Unlimited" : plans[order.plan].limit}\nPayment: ${order.paymentId}\nValid until: ${(order.expiresAt || user.SubscriptionExpireDate)?.toISOString()}`,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Email delivery failed");
}

async function finalizeOrder(order, paymentId, razorpay) {
  const id = order._id;
      const [remote, payment] = await Promise.all([razorpay.orders.fetch(id), razorpay.payments.fetch(paymentId)]);
      if (remote.status !== "paid" || payment.status !== "captured" || payment.order_id !== id ||
          payment.amount !== plans[order.plan].price * 100 || payment.currency !== "INR") {
        throw Object.assign(new Error("Payment is not confirmed."), { status: 400 });
      }
      if (!paymentWindow(new Date(payment.created_at * 1000))) {
        throw Object.assign(new Error("Payment outside the allowed window. Contact support for a refund."), { status: 409 });
      }
      if (order.paymentId && order.paymentId !== paymentId) throw Object.assign(new Error("Payment mismatch."), { status: 409 });
      await Order.updateOne({ _id: id }, { $set: { paymentId } });
      const now = new Date();
      const updated = await User.findOneAndUpdate({
        _id: order.userId, processedPayments: { $ne: paymentId },
      }, [{
        $set: {
          SubscriptionPlan: order.plan,
          SubscriptionExpireDate: { $dateAdd: { startDate: { $cond: [
            { $gt: ["$SubscriptionExpireDate", now] }, "$SubscriptionExpireDate", now,
          ] }, unit: "month", amount: 1, timezone: "Asia/Kolkata" } },
          processedPayments: { $concatArrays: [{ $ifNull: ["$processedPayments", []] }, [paymentId]] },
        },
      }], { new: true, updatePipeline: true });
      const user = updated || await User.findById(order.userId);
      if (!user) throw Object.assign(new Error("Account not found."), { status: 404 });
      await Order.updateOne({ _id: id, activated: false }, {
        $set: { activated: true, paymentId, expiresAt: user.SubscriptionExpireDate },
      });
      const claimed = await Order.findOneAndUpdate({
        _id: id, emailSent: false,
        $or: [{ emailSendingAt: { $exists: false } }, { emailSendingAt: { $lt: new Date(Date.now() - 60000) } }],
      }, { $set: { emailSendingAt: new Date() } }, { new: true });
      let invoicePending = !claimed && !order.emailSent;
      if (claimed) {
        try {
          await sendInvoice(claimed, user);
          await Order.updateOne({ _id: id }, { $set: { emailSent: true }, $unset: { emailSendingAt: 1 } });
          invoicePending = false;
        } catch {
          await Order.updateOne({ _id: id }, { $unset: { emailSendingAt: 1 } });
          invoicePending = true;
        }
      }
      return { success: true, plan: order.plan, invoicePending,
        message: invoicePending ? "Plan activated. Invoice delivery is pending." : `${order.plan} plan activated successfully.` };

}

export function createSubscriptionRouter(razorpay, publish) {
  const router = express.Router();
  // Recover completed payments when checkout closes and retry pending invoices.
  let reconciling = false;
  const reconcile = async () => {
    if (reconciling || mongoose.connection.readyState !== 1) return;
    reconciling = true;
    try {
      const orders = await Order.find({ reviewRequired: { $ne: true }, $or: [
        { activated: false, createdAt: { $gte: new Date(Date.now() - 48 * 3600000) } },
        { activated: true, emailSent: false },
      ] }).sort({ lastCheckedAt: 1 }).limit(50);
      for (const order of orders) {
        try {
          const payments = await razorpay.orders.fetchPayments(order._id);
          const captured = payments.items?.find(payment => payment.status === "captured");
          if (captured) await finalizeOrder(order, captured.id, razorpay);
        } catch (error) {
          if (error.status === 409) await Order.updateOne({ _id: order._id }, { $set: { reviewRequired: true } });
        } finally {
          await Order.updateOne({ _id: order._id }, { $set: { lastCheckedAt: new Date() } });
        }
      }
    } catch { /* Retry on the next interval. */ }
    finally { reconciling = false; }
  };
  const timer = setInterval(() => { void reconcile(); }, 60000);
  timer.unref();

  router.post("/subscription/create-order", requireUser, async (req, res) => {
    const now = new Date();
    if (!paymentWindow(now)) return res.status(400).json({ message: "Payments are available only from 10 AM to 11 AM IST." });
    const { plan } = req.body;
    if (!["Bronze", "Silver", "Gold"].includes(plan)) return res.status(400).json({ message: "Invalid paid plan." });
    try {
      const order = await razorpay.orders.create({
        amount: plans[plan].price * 100, currency: "INR",
        receipt: crypto.randomUUID(), notes: { plan },
      });
      await Order.create({ _id: order.id, userId: req.account._id, plan });
      res.json({ orderId: order.id, amount: order.amount, currency: order.currency,
        keyId: process.env.RAZORPAY_KEY_ID, cutoff: paymentCutoff(now), serverNow: Date.now() });
    } catch {
      res.status(503).json({ message: "Unable to create payment order." });
    }
  });

  router.post("/subscription/verify-payment", requireUser, async (req, res) => {
    const { razorpay_order_id: id, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body;
    if (![id, paymentId, signature].every(value => typeof value === "string" && value.length <= 128) ||
        !/^order_[A-Za-z0-9]+$/.test(id) || !/^pay_[A-Za-z0-9]+$/.test(paymentId) || !/^[a-f0-9]{64}$/i.test(signature)) {
      return res.status(400).json({ message: "Invalid payment details." });
    }
    try {
      const order = await Order.findOne({ _id: id, userId: req.account._id });
      if (!order) return res.status(404).json({ message: "Order not found." });
      const expected = crypto.createHmac("sha256", process.env.RAZORPAY_KEY_SECRET).update(`${order._id}|${paymentId}`).digest();
      if (!crypto.timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
        return res.status(400).json({ message: "Invalid payment signature." });
      }
      return res.json(await finalizeOrder(order, paymentId, razorpay));
    } catch (error) {
      res.status(error.status || 503).json({ message: error.status ? error.message : "Payment verification is temporarily unavailable. Retry verification." });
    }
  });

  router.post("/post", requireUser, async (req, res) => {
    const { content, audio, image } = req.body;
    if ((typeof content !== "string" || !content.trim()) && (typeof audio !== "string" || !audio)) {
      return res.status(400).json({ message: "Please enter content or upload audio." });
    }
    const now = new Date();
    const month = monthKey(now);
    const effectivePlan = { $cond: [
      { $and: [{ $ne: ["$SubscriptionPlan", "Free"] }, { $lte: ["$SubscriptionExpireDate", now] }] },
      "Free", { $ifNull: ["$SubscriptionPlan", "Free"] },
    ] };
    const count = { $cond: [{ $eq: ["$tweetMonth", month] }, { $ifNull: ["$tweetsThisMonth", 0] }, 0] };
    const limit = { $switch: { branches: [
      { case: { $eq: [effectivePlan, "Silver"] }, then: 5 },
      { case: { $eq: [effectivePlan, "Bronze"] }, then: 3 },
    ], default: 1 } };
    let reserved;
    try {
      if (!req.account.tweetMonth) {
        // Initialize legacy accounts from actual tweets in the current IST month.
        const ist = new Date(now.getTime() + 330 * 60000);
        const start = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 330 * 60000);
        const existing = await Tweet.countDocuments({ author: req.account._id, createdAt: { $gte: start } });
        await User.updateOne({ _id: req.account._id, tweetMonth: null }, {
          $set: { tweetMonth: month, tweetsThisMonth: existing },
        });
      }
      reserved = await User.findOneAndUpdate({ _id: req.account._id, $expr: {
        $or: [{ $eq: [effectivePlan, "Gold"] }, { $lt: [count, limit] }],
      } }, [
        { $set: { SubscriptionPlan: effectivePlan, tweetsThisMonth: { $add: [count, 1] }, tweetMonth: month } },
        { $set: { SubscriptionExpireDate: { $cond: [{ $eq: ["$SubscriptionPlan", "Free"] }, null, "$SubscriptionExpireDate"] } } },
      ], { new: true, updatePipeline: true });
      if (!reserved) return res.status(403).json({ message: "Your plan tweet limit is reached. Please upgrade your plan." });
      const tweet = await Tweet.create({ author: reserved._id, content: typeof content === "string" ? content : "",
        audio: typeof audio === "string" ? audio : "", image: typeof image === "string" ? image : null });
      try { publish(tweet); } catch { /* Posting succeeded even if notification delivery fails. */ }
      return res.status(201).json(tweet);
    } catch {
      if (reserved) await User.updateOne({ _id: req.account._id, tweetMonth: month }, { $inc: { tweetsThisMonth: -1 } }).catch(() => {});
      return res.status(503).json({ message: "Unable to save tweet." });
    }
  });
  return router;
}
