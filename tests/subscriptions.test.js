import test from "node:test";
import assert from "node:assert/strict";
import { paymentWindow, paymentCutoff, monthKey, plans } from "../services/subscriptions.js";

test("payment window includes 10 AM IST and excludes 11 AM IST", () => {
  assert.equal(paymentWindow(new Date("2026-12-30T04:29:59Z")), false);
  assert.equal(paymentWindow(new Date("2026-12-30T04:30:00Z")), true);
  assert.equal(paymentWindow(new Date("2026-12-30T05:29:59Z")), true);
  assert.equal(paymentWindow(new Date("2026-12-30T05:30:00Z")), false);
  assert.equal(paymentCutoff(new Date("2026-12-30T04:45:12.123Z")),
    new Date("2026-12-30T05:30:00Z").getTime());
});

test("monthly limits and prices match the plans", () => {
  assert.deepEqual(plans.Free, { price: 0, limit: 1 });
  assert.deepEqual(plans.Bronze, { price: 100, limit: 3 });
  assert.deepEqual(plans.Silver, { price: 300, limit: 5 });
  assert.equal(plans.Gold.price, 1000);
  assert.equal(plans.Gold.limit, Infinity);
  assert.notEqual(monthKey(new Date("2026-12-31T18:29:59Z")),
    monthKey(new Date("2026-12-31T18:30:00Z")));
});
