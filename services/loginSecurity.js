import crypto from "node:crypto";
import express from "express";
import mongoose from "mongoose";
import User from "../modals/user.js";
import LoginHistory from "../modals/loginhistory.js";
import { firebaseAuth, requireUser } from "./subscriptions.js";
import { getLoginDetails, requiresEmailOtp } from "../utils/loginDetails.js";
import { isMobileLoginAllowed } from "../utils/loginTime.js";
import { issueLoginSession, LoginSession, readSessionToken, hashToken, sessionCookie } from "../utils/loginSession.js";

const challengeSchema = new mongoose.Schema({
  _id: String, digest: String, nonce: String, attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, index: { expires: 0 } }, nextSendAt: Date,
});
const Challenge = mongoose.models.LoginChallenge || mongoose.model("LoginChallenge", challengeSchema);
function otpDigest(uid, nonce, code) {
  if (!process.env.PASSWORD_RESET_SECRET) throw new Error("OTP configuration unavailable");
  return crypto.createHmac("sha256", process.env.PASSWORD_RESET_SECRET)
    .update(`twiller-login-otp:${uid}:${nonce}:${code}`).digest("hex");
}
async function identityFor(req) {
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1];
  if (!token) return null;
  try {
    const identity = await firebaseAuth().verifyIdToken(token, true);
    if (!identity.email || !Number.isFinite(identity.auth_time) || Date.now() / 1000 - identity.auth_time > 600) return null;
    return identity;
  } catch { return null; }
}
async function accountFor(identity) {
  const email = identity.email.toLowerCase();
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return User.findOne({
    email: { $regex: `^${escaped}$`, $options: "i" },
    $or: [{ firebaseUid: identity.uid }, { firebaseUid: { $exists: false } }, { firebaseUid: null }],
  });
}
async function finish(req, res, identity, user, details) {
  const linked = await User.findOneAndUpdate({ _id: user._id,
    $or: [{ firebaseUid: identity.uid }, { firebaseUid: { $exists: false } }, { firebaseUid: null }] },
    { $set: { firebaseUid: identity.uid } }, { new: true });
  if (!linked) return res.status(403).json({ message: "Account could not be verified." });
  await LoginHistory.create({ user: user._id, ...details, loginAt: new Date() });
  await issueLoginSession(res, identity.uid, user._id);
  return res.json({ success: true, user: { _id: user._id, email: user.email, username: user.username,
    displayName: user.displayName, avatar: user.avatar, bio: user.bio, location: user.location,
    website: user.website, joinedDate: user.joinedDate } });
}
function mobileAllowed(res, details) {
  if (details.device !== "Mobile" || isMobileLoginAllowed()) return true;
  res.status(403).json({ message: "Mobile login is allowed only from 10:00 AM to 1:00 PM IST." });
  return false;
}
export function createLoginSecurityRouter() {
  const router = express.Router();
  router.post("/auth/register", async (req, res) => {
    const identity = await identityFor(req);
    if (!identity) return res.status(401).json({ message: "Please sign in again." });
    try {
      const existing = await accountFor(identity);
      if (existing) return res.json({ success: true });
      const { username, displayName, avatar } = req.body || {};
      if (![username, displayName, avatar].every(value => typeof value === "string" && value.length > 0 && value.length <= 2048)) {
        return res.status(400).json({ message: "Invalid profile." });
      }
      await User.create({ username, displayName, avatar, email: identity.email.toLowerCase(), firebaseUid: identity.uid });
      return res.status(201).json({ success: true });
    } catch { return res.status(409).json({ message: "Unable to register account." }); }
  });
  router.post("/auth/login-session", async (req, res) => {
    const identity = await identityFor(req);
    if (!identity) return res.status(401).json({ message: "Please sign in again." });
    const details = getLoginDetails(req);
    if (!mobileAllowed(res, details)) return;
    try {
      const user = await accountFor(identity);
      if (!user) return res.status(403).json({ message: "Account could not be verified." });
      if (!requiresEmailOtp(details.browser)) {
        // Legacy accounts without a verified email or bound UID must first prove email ownership.
        const bound = await User.exists({ _id: user._id, firebaseUid: identity.uid });
        if (!identity.email_verified && !bound) return res.status(403).json({
          message: "Verify this account once using Chrome before signing in here.",
        });
        return await finish(req, res, identity, user, details);
      }
      if (!process.env.BREVO_API_KEY || !process.env.BREVO_SENDER_EMAIL) throw new Error("Email unavailable");
      const code = crypto.randomInt(100000, 1000000).toString();
      const nonce = crypto.randomBytes(16).toString("hex");
      const digest = otpDigest(identity.uid, nonce, code);
      const now = new Date();
      try {
        await Challenge.findOneAndUpdate({ _id: identity.uid,
          $or: [{ nextSendAt: { $lte: now } }, { nextSendAt: { $exists: false } }] },
          { $set: { digest, nonce, attempts: 0, expiresAt: new Date(+now + 300000),
            nextSendAt: new Date(+now + 60000) } }, { upsert: true, new: true });
      } catch (error) {
        if (error.code === 11000) return res.status(429).json({ message: "Please wait before requesting another OTP." });
        throw error;
      }
      try {
        const response = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST", headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json" },
          body: JSON.stringify({ sender: { name: "Twiller", email: process.env.BREVO_SENDER_EMAIL },
            to: [{ email: identity.email }], subject: "Twiller login verification",
            textContent: `Your Twiller login OTP is ${code}. It expires in 5 minutes.` }),
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error("Email unavailable");
      } catch {
        await Challenge.deleteOne({ _id: identity.uid, nonce });
        return res.status(503).json({ message: "Unable to send the login OTP. Please try again." });
      }
      return res.json({ otpRequired: true });
    } catch {
      return res.status(503).json({ message: "Login is temporarily unavailable." });
    }
  });
  router.post("/auth/login-verify", async (req, res) => {
    const identity = await identityFor(req);
    const code = typeof req.body?.otp === "string" ? req.body.otp : "";
    if (!identity || !/^\d{6}$/.test(code)) return res.status(400).json({ message: "Invalid or expired OTP." });
    const details = getLoginDetails(req);
    if (!mobileAllowed(res, details)) return;
    try {
      const challenge = await Challenge.findOneAndUpdate({
        _id: identity.uid, expiresAt: { $gt: new Date() }, attempts: { $lt: 5 },
      }, { $inc: { attempts: 1 } }, { new: true });
      if (!challenge) return res.status(400).json({ message: "Invalid or expired OTP." });
      const actual = Buffer.from(otpDigest(identity.uid, challenge.nonce, code), "hex");
      const expected = Buffer.from(challenge.digest, "hex");
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        return res.status(400).json({ message: "Invalid or expired OTP." });
      }
      const consumed = await Challenge.deleteOne({ _id: identity.uid, nonce: challenge.nonce });
      if (!consumed.deletedCount) return res.status(400).json({ message: "OTP already used." });
      const user = await accountFor(identity);
      if (!user) return res.status(403).json({ message: "Account could not be verified." });
      return await finish(req, res, identity, user, details);
    } catch { return res.status(503).json({ message: "Login is temporarily unavailable." }); }
  });
  router.get("/auth/session", requireUser, (req, res) => res.json({ user: {
    _id: req.account._id, email: req.account.email, username: req.account.username,
    displayName: req.account.displayName, avatar: req.account.avatar, bio: req.account.bio,
    location: req.account.location, website: req.account.website, joinedDate: req.account.joinedDate,
  } }));
  router.post("/auth/logout", async (req, res) => {
    const token = readSessionToken(req);
    if (token && /^[a-f0-9]{64}$/.test(token)) await LoginSession.deleteOne({ tokenHash: hashToken(token) });
    res.clearCookie(sessionCookie, { path: "/" });
    return res.json({ success: true });
  });
  router.get("/login-history/:userId", requireUser, async (req, res) => {
    if (String(req.account._id) !== req.params.userId) return res.status(403).json({ message: "Access denied." });
    const history = await LoginHistory.find({ user: req.account._id }).sort({ loginAt: -1 }).limit(50).lean();
    return res.json(history);
  });
  return router;
}
