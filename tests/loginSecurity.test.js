import test from "node:test";
import assert from "node:assert/strict";
import { getLoginDetails, requiresEmailOtp } from "../utils/loginDetails.js";
import { isMobileLoginAllowed } from "../utils/loginTime.js";
import { hashToken, readSessionToken } from "../utils/loginSession.js";

const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const edge = chrome + " Edg/131.0.0.0";
const mobile = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const request = ua => ({ get: () => ua, ip: "192.0.2.1", socket: {} });

test("Chrome requires OTP and Edge does not", () => {
  assert.equal(requiresEmailOtp(getLoginDetails(request(chrome)).browser), true);
  assert.equal(requiresEmailOtp(getLoginDetails(request(edge)).browser), false);
  assert.equal(getLoginDetails(request(mobile)).device, "Mobile");
  assert.equal(getLoginDetails(request(edge)).ipAddress, "192.0.2.1");
});
test("mobile window is 10 AM inclusive to 1 PM exclusive IST", () => {
  assert.equal(isMobileLoginAllowed(new Date("2026-12-31T04:29:59Z")), false);
  assert.equal(isMobileLoginAllowed(new Date("2026-12-31T04:30:00Z")), true);
  assert.equal(isMobileLoginAllowed(new Date("2026-12-31T07:29:59Z")), true);
  assert.equal(isMobileLoginAllowed(new Date("2026-12-31T07:30:00Z")), false);
});
test("session token is read from its cookie and stored as a hash", () => {
  assert.equal(readSessionToken({ headers: { cookie: "other=x; twiller_session=abc" } }), "abc");
  assert.notEqual(hashToken("abc"), "abc");
});
