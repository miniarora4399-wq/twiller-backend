import crypto from "node:crypto";
import mongoose from "mongoose";
import { applicationDefault, cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import express from "express";
import User from "../modals/user.js";

const lifetimeMs = 10 * 60 * 1000;
const dailyWarning = "You can use this option only one time per day.";
const randomToken = () => crypto.randomBytes(32).toString("base64url");
const digest = (secret, value) => crypto.createHmac("sha256", secret).update(value).digest("hex");
const dayKey = (date) => date.toISOString().slice(0, 10);

export function canRecoverWithEmail(account) {
  return Boolean(account && !account.disabled && account.email && account.providerData?.some(provider =>
    provider.providerId === "password" || (provider.providerId === "google.com" && account.emailVerified)));
}

export async function claimDailyRecovery(store, uid, fields) {
  try {
    await store.findOneAndUpdate({ _id: uid, day: { $ne: fields.day } }, {
      $set: fields,
      $unset: { resetHash: 1 },
    }, { upsert: true, new: true });
    return true;
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
}

const recoverySchema = new mongoose.Schema({
  _id: String,
  day: String,
  challengeHash: { type: String, index: { unique: true, sparse: true } },
  codeHash: String,
  attempts: Number,
  expiresAt: Date,
  verified: Boolean,
  resetHash: { type: String, index: { sparse: true } },
}, { versionKey: false });
const Recovery = mongoose.models.PasswordRecovery || mongoose.model("PasswordRecovery", recoverySchema);
const rateSchema = new mongoose.Schema({
  _id: String, count: Number, expiresAt: { type: Date, expires: 0 },
}, { versionKey: false });
const Rate = mongoose.models.PasswordRecoveryRate || mongoose.model("PasswordRecoveryRate", rateSchema);
function configuration() {
  const secret = process.env.PASSWORD_RESET_SECRET;
  const credentials = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!secret || secret.length < 32 || (!credentials && !process.env.GOOGLE_APPLICATION_CREDENTIALS && !process.env.GOOGLE_CLOUD_PROJECT)) {
    throw new Error("Password recovery configuration unavailable");
  }
  let app = getApps().find(item => item.name === "twiller-password-recovery");
  if (!app) {
    app = initializeApp({
      projectId: "twiller-efad3",
      credential: credentials ? cert(JSON.parse(credentials)) : applicationDefault(),
    }, "twiller-password-recovery");
  }
  return { secret, auth: getAuth(app) };
}

function safeFailure(res, status = 400) {
  return res.status(status).json({ message: status === 503
    ? "Password recovery is temporarily unavailable."
    : "The verification request could not be completed." });
}

async function withinRateLimit(req, secret) {
  const window = Math.floor(Date.now() / (15 * 60 * 1000));
  const key = digest(secret, `rate:${req.ip}:${window}`);
  const rate = await Rate.findOneAndUpdate({ _id: key }, {
    $inc: { count: 1 },
    $setOnInsert: { expiresAt: new Date((window + 2) * 15 * 60 * 1000) },
  }, { upsert: true, new: true });
  return rate.count <= 100;
}

export const passwordRecoveryRouter = express.Router();

passwordRecoveryRouter.post("/", async (req, res) => {
  try {
    const value = typeof req.body?.email === "string" ? req.body.email.trim() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || value.length > 254) return safeFailure(res);
    if (!process.env.BREVO_API_KEY || !process.env.BREVO_SENDER_EMAIL) return safeFailure(res, 503);
    const { secret, auth } = configuration();
    if (!await withinRateLimit(req, secret)) return res.status(429).json({ message: "Too many requests. Please try again later." });
    const challenge = randomToken();
    const normalized = value.toLowerCase();
    let account;
    try {
      account = await auth.getUserByEmail(normalized);
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
    }
    if (!canRecoverWithEmail(account) ||
      !await User.exists({ email: { $regex: `^${account.email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } })) {
      return res.json({ challenge, message: "If the account is eligible, a verification code will be sent." });
    }
    const now = new Date();
    const code = String(crypto.randomInt(100000, 1000000));
    const challengeHash = digest(secret, `challenge:${challenge}`);
    const fields = {
      day: dayKey(now), challengeHash, attempts: 0, verified: false,
      expiresAt: new Date(now.getTime() + lifetimeMs),
    };
    fields.codeHash = digest(secret, `code:${challenge}:${code}`);
    if (!await claimDailyRecovery(Recovery, account.uid, fields)) {
      return res.status(429).json({ message: dailyWarning });
    }
    try {
      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json" },
          body: JSON.stringify({
            sender: { name: "Twiller", email: process.env.BREVO_SENDER_EMAIL },
            to: [{ email: account.email }],
            subject: "Twiller password recovery code",
            textContent: `Your verification code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
          }),
          signal: AbortSignal.timeout(10000),
        });
      if (!response.ok) {
        console.warn("Password recovery email rejected", { status: response.status });
        throw new Error("Email delivery failed");
      }
    } catch {
      await Recovery.deleteOne({ _id: account.uid, challengeHash });
      return safeFailure(res, 503);
    }
    return res.json({ challenge, message: "If the account is eligible, a verification code will be sent." });
  } catch (error) {
    const code = typeof error?.code === "string" && /^[a-z0-9/-]{1,80}$/i.test(error.code) ? error.code : "unknown";
    console.warn("Password recovery request failed", { code });
    return safeFailure(res, 503);
  }
});

passwordRecoveryRouter.post("/verify", async (req, res) => {
  try {
    const { challenge, code } = req.body ?? {};
    if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      typeof code !== "string" || !/^\d{6}$/.test(code)) return safeFailure(res);
    const { secret } = configuration();
    if (!await withinRateLimit(req, secret)) return res.status(429).json({ message: "Too many requests. Please try again later." });
    const challengeHash = digest(secret, `challenge:${challenge}`);
    const record = await Recovery.findOneAndUpdate({
      challengeHash, verified: false, attempts: { $lt: 5 }, expiresAt: { $gt: new Date() },
    }, { $inc: { attempts: 1 } }, { new: true });
    if (!record) return safeFailure(res);
    let valid = false;
    if (record.codeHash) {
      const expected = Buffer.from(record.codeHash, "hex");
      const supplied = Buffer.from(digest(secret, `code:${challenge}:${code}`), "hex");
      valid = expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
    }
    if (!valid) return safeFailure(res);
    const resetToken = randomToken();
    const claimed = await Recovery.findOneAndUpdate({ _id: record._id, challengeHash, verified: false, expiresAt: { $gt: new Date() } }, {
      $set: { verified: true, resetHash: digest(secret, `reset:${resetToken}`) },
      $unset: { codeHash: 1, challengeHash: 1 },
    }, { new: true });
    if (!claimed) return safeFailure(res);
    return res.json({ resetToken });
  } catch {
    return safeFailure(res, 503);
  }
});

passwordRecoveryRouter.post("/complete", async (req, res) => {
  try {
    const { resetToken, password } = req.body ?? {};
    if (typeof resetToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(resetToken) ||
      typeof password !== "string" || password.length < 12 || password.length > 128) return safeFailure(res);
    const { secret, auth } = configuration();
    const record = await Recovery.findOneAndUpdate({
      resetHash: digest(secret, `reset:${resetToken}`), verified: true, expiresAt: { $gt: new Date() },
    }, { $unset: { resetHash: 1 }, $set: { verified: false } }, { new: true });
    if (!record) return safeFailure(res);
    await auth.updateUser(record._id, { password });
    return res.json({ message: "Password updated. You can now sign in." });
  } catch {
    return safeFailure(res, 503);
  }
});
