import test from "node:test";
import assert from "node:assert/strict";
import { ALL_PERMISSIONS, isValidPermission, ROLE_DEFAULTS } from "../src/config/permissions";
import { planOf, PLANS } from "../src/config/plans";
import { dayKey, round2, startOfDay } from "../src/lib/time";

test("permissions: OWNER has all permissions and ADMIN excludes billing.manage", () => {
  assert.equal(ROLE_DEFAULTS.OWNER.length, ALL_PERMISSIONS.length);
  assert.equal(ROLE_DEFAULTS.ADMIN.includes("billing.manage"), false);
  assert.equal(isValidPermission("sales.refund"), true);
  assert.equal(isValidPermission("not.a.permission"), false);
});

test("plans: planOf returns matching plan and falls back to BASIC", () => {
  assert.equal(planOf("PRO").maxStores, 3);
  assert.equal(planOf("ENTERPRISE").maxStores, null);
  assert.equal(planOf("UNKNOWN").name, PLANS.BASIC.name);
});

test("time helpers: round2 and dayKey/startOfDay work consistently", () => {
  assert.equal(round2(12.345), 12.35);
  assert.equal(round2(10), 10);
  const sample = new Date("2026-12-05T15:30:00Z");
  assert.equal(dayKey(sample), "2026-12-05");
  assert.equal(startOfDay(sample).getTime() <= sample.getTime(), true);
});
