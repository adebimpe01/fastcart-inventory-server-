import test from "node:test";
import assert from "node:assert/strict";
import { ALL_PERMISSIONS, isValidPermission, ROLE_DEFAULTS } from "../src/config/permissions";
import { planOf, PLANS } from "../src/config/plans";
import { dayKey, round2, startOfDay } from "../src/lib/time";
import { answerLocally, buildInsightCards, AiSnapshot } from "../src/services/aiEngine";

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

test("aiEngine: builds insight cards and enforces permissions in local answers", () => {
  const snap: AiSnapshot = {
    business: { id: "b1", name: "Test Mart", type: "SUPERMARKET" },
    store: { id: "s1", name: "Main Store" },
    permissions: { viewSales: false, viewFinancials: false },
    inventory: {
      totalProducts: 4,
      outOfStock: [{ id: "p1", name: "Milk 1L", reorderLevel: 5 }],
      lowStock: [{ id: "p2", name: "Rice 5kg", quantity: 2, reorderLevel: 5 }],
      expiringSoon: [{ id: "p3", name: "Yogurt", quantity: 3, daysToExpiry: 4 }],
      pendingOrders: [],
    },
  };
  const cards = buildInsightCards(snap);
  assert.equal(cards.length, 3);
  assert.equal(cards[0].severity, "critical");

  const restockReply = answerLocally("What needs restocking?", snap);
  assert.equal(restockReply.includes("Milk 1L"), true);

  const profitReply = answerLocally("What is our profit margin?", snap);
  assert.equal(profitReply.includes("ai.viewFinancials"), true);
});
