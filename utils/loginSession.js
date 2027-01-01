import crypto from "node:crypto";
import mongoose from "mongoose";

const sessionSchema = new mongoose.Schema({
  tokenHash: { type: String, required: true, unique: true },
  uid: { type: String, required: true },
  user: { type: mongoose.Schema.Types.ObjectId, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
});
export const LoginSession = mongoose.models.LoginSession || mongoose.model("LoginSession", sessionSchema);
export const sessionCookie = "twiller_session";
export const hashToken = token => crypto.createHash("sha256").update(token).digest("hex");
export function readSessionToken(req) {
  return (req.headers.cookie || "").split(";").map(part => part.trim())
    .find(part => part.startsWith(sessionCookie + "="))?.slice(sessionCookie.length + 1);
}
export async function findLoginSession(req, uid) {
  const token = readSessionToken(req);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return LoginSession.findOne({ tokenHash: hashToken(token), uid, expiresAt: { $gt: new Date() } }).lean();
}
export async function issueLoginSession(res, uid, user) {
  const token = crypto.randomBytes(32).toString("hex");
  const maxAge = 12 * 60 * 60 * 1000;
  await LoginSession.create({ tokenHash: hashToken(token), uid, user, expiresAt: new Date(Date.now() + maxAge) });
  res.cookie(sessionCookie, token, { httpOnly: true, secure: process.env.NODE_ENV === "production",
    sameSite: "lax", path: "/", maxAge });
}
