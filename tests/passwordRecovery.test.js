import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { canRecoverWithEmail, claimDailyRecovery, passwordRecoveryRouter } from "../services/passwordRecovery.js";

test("email recovery accepts password accounts and verified Google accounts", () => {
  const google = { email: "user@example.com", providerData: [{ providerId: "google.com" }] };
  assert.equal(canRecoverWithEmail({ ...google, emailVerified: true }), true);
  assert.equal(canRecoverWithEmail({ ...google, emailVerified: false }), false);
  assert.equal(canRecoverWithEmail({ ...google, emailVerified: true, disabled: true }), false);
  assert.equal(canRecoverWithEmail({ email: google.email, providerData: [{ providerId: "password" }] }), true);
  assert.equal(canRecoverWithEmail(null), false);
});

test("daily claim uses a conditional upsert and handles duplicate account keys", async () => {
  const calls = [];
  const store = { async findOneAndUpdate(...args) {
    calls.push(args);
    if (calls.length > 1) throw Object.assign(new Error("duplicate"), { code: 11000 });
  } };
  const fields = { day: "2026-01-01" };
  assert.equal(await claimDailyRecovery(store, "uid", fields), true);
  assert.equal(await claimDailyRecovery(store, "uid", fields), false);
  assert.deepEqual(calls[0][0], { _id: "uid", day: { $ne: fields.day } });
  assert.equal(calls[0][2].upsert, true);
  assert.equal(calls[0][1].$unset.resetHash, 1);
  await assert.rejects(claimDailyRecovery({
    async findOneAndUpdate() { throw new Error("database unavailable"); },
  }, "uid", fields), /database unavailable/);
});

test("invalid recovery and verification requests fail before contacting providers", async () => {
  const app = express();
  app.use(express.json());
  app.use("/forgot-password", passwordRecoveryRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}/forgot-password`;
    for (const [path, body] of [
      ["", { phone: "+919876543210" }],
      ["", { email: "invalid" }],
      ["/verify", { challenge: "bad", code: "123456" }],
      ["/complete", { resetToken: "bad", password: "short" }],
    ]) {
      const response = await fetch(base + path, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 400);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});
