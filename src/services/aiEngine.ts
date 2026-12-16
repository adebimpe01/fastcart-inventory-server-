import { prisma } from "../lib/prisma";
import { AuthUser } from "../middleware/auth";
import { DAY, round2, startOfDay } from "../lib/time";

export interface AiInsightItem {
  id: string;
  category: "inventory" | "expiry" | "restock" | "sales" | "financial";
  severity: "critical" | "warning" | "info" | "positive";
  title: string;
  summary: string;
  href: string;
  actionLabel: string;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AiSnapshot {
  business: { id: string; name: string; type: string };
  store: { id: string; name: string };
  permissions: { viewSales: boolean; viewFinancials: boolean };
  inventory: {
    totalProducts: number;
    outOfStock: { id: string; name: string; reorderLevel: number }[];
    lowStock: { id: string; name: string; quantity: number; reorderLevel: number }[];
    expired: { id: string; name: string; quantity: number; daysExpired: number }[];
    expiringSoon: { id: string; name: string; quantity: number; daysToExpiry: number }[];
    pendingOrders: { number: string; supplier: string; total: number }[];
  };
  sales?: {
    orders7d: number;
    orders30d: number;
    topProducts: { name: string; qty: number; revenue: number }[];
  };
  financials?: {
    revenue7d: number;
    cogs7d: number;
    grossProfit7d: number;
    margin7d: number;
    revenue30d: number;
    cogs30d: number;
    grossProfit30d: number;
    margin30d: number;
    productsMissingCost30d: number;
    topProfitProducts30d: { name: string; qty: number; revenue: number; estProfit: number }[];
    stockCostValue: number;
    stockRetailValue: number;
  };
}

const naira = (n: number) => "₦" + round2(n).toLocaleString("en-NG");

export function cleanAiText(text: string): string {
  return text
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/\*/g, "")
    .trim();
}

export async function buildAiSnapshot(user: AuthUser, storeId: string): Promise<AiSnapshot | null> {
  const [business, store] = await Promise.all([
    prisma.business.findUnique({
      where: { id: user.businessId },
      select: { id: true, name: true, type: true },
    }),
    prisma.store.findUnique({
      where: { id: storeId },
      select: { id: true, name: true },
    }),
  ]);
  if (!business || !store) return null;

  const has = (p: string) => user.role === "OWNER" || user.permissions.includes(p);
  const viewSales = has("ai.viewSales");
  const viewFinancials = has("ai.viewFinancials");

  const today = startOfDay(new Date());
  const from30d = new Date(today.getTime() - 29 * DAY);
  const from7d = new Date(today.getTime() - 6 * DAY);

  const [products, pendingPos] = await Promise.all([
    prisma.product.findMany({
      where: { businessId: user.businessId, active: true },
      include: { stock: { where: { storeId } } },
      orderBy: { name: "asc" },
    }),
    prisma.purchaseOrder.findMany({
      where: { businessId: user.businessId, status: "PENDING" },
      include: { supplier: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
      take: 10,
    }),
  ]);

  const outOfStock: AiSnapshot["inventory"]["outOfStock"] = [];
  const lowStock: AiSnapshot["inventory"]["lowStock"] = [];
  const expired: AiSnapshot["inventory"]["expired"] = [];
  const expiringSoon: AiSnapshot["inventory"]["expiringSoon"] = [];
  let stockCostValue = 0;
  let stockRetailValue = 0;

  for (const p of products) {
    const qty = p.stock[0]?.quantity ?? 0;
    stockCostValue += qty * Number(p.costPrice ?? 0);
    stockRetailValue += qty * Number(p.price);

    if (qty <= 0) {
      outOfStock.push({ id: p.id, name: p.name, reorderLevel: p.reorderLevel });
    } else if (qty <= p.reorderLevel) {
      lowStock.push({ id: p.id, name: p.name, quantity: qty, reorderLevel: p.reorderLevel });
    }

    if (p.expiryDate && qty > 0) {
      const days = Math.ceil((p.expiryDate.getTime() - today.getTime()) / DAY);
      if (days < 0) {
        expired.push({ id: p.id, name: p.name, quantity: qty, daysExpired: -days });
      } else if (days <= 30) {
        expiringSoon.push({ id: p.id, name: p.name, quantity: qty, daysToExpiry: days });
      }
    }
  }

  expired.sort((a, b) => b.daysExpired - a.daysExpired);
  expiringSoon.sort((a, b) => a.daysToExpiry - b.daysToExpiry);

  const snapshot: AiSnapshot = {
    business,
    store,
    permissions: { viewSales, viewFinancials },
    inventory: {
      totalProducts: products.length,
      outOfStock: outOfStock.slice(0, 15),
      lowStock: lowStock.slice(0, 15),
      expired: expired.slice(0, 15),
      expiringSoon: expiringSoon.slice(0, 15),
      pendingOrders: pendingPos.map((po) => ({
        number: po.number,
        supplier: po.supplier.name,
        total: Number(po.total),
      })),
    },
  };

  if (viewSales || viewFinancials) {
    const sales = await prisma.sale.findMany({
      where: { businessId: user.businessId, status: "COMPLETED", createdAt: { gte: from30d } },
      select: {
        createdAt: true,
        total: true,
        items: {
          select: {
            quantity: true,
            unitPrice: true,
            product: { select: { id: true, name: true, costPrice: true } },
          },
        },
      },
    });

    let orders7d = 0;
    let revenue7d = 0;
    let cogs7d = 0;
    let revenue30d = 0;
    let cogs30d = 0;
    const missingCostIds = new Set<string>();
    const prodMap = new Map<string, { name: string; qty: number; revenue: number; estProfit: number }>();

    for (const s of sales) {
      const total = Number(s.total);
      const is7d = s.createdAt >= from7d;
      revenue30d += total;
      if (is7d) {
        orders7d++;
        revenue7d += total;
      }

      for (const item of s.items) {
        const lineRev = item.quantity * Number(item.unitPrice);
        const unitCost = item.product.costPrice != null ? Number(item.product.costPrice) : null;
        const lineCost = unitCost != null ? item.quantity * unitCost : 0;

        if (unitCost == null) {
          missingCostIds.add(item.product.id);
        } else {
          cogs30d += lineCost;
          if (is7d) cogs7d += lineCost;
        }

        const cur = prodMap.get(item.product.id) ?? {
          name: item.product.name,
          qty: 0,
          revenue: 0,
          estProfit: 0,
        };
        cur.qty += item.quantity;
        cur.revenue += lineRev;
        cur.estProfit += lineRev - lineCost;
        prodMap.set(item.product.id, cur);
      }
    }

    const allProds = [...prodMap.values()].map((p) => ({
      name: p.name,
      qty: p.qty,
      revenue: round2(p.revenue),
      estProfit: round2(p.estProfit),
    }));

    if (viewSales) {
      snapshot.sales = {
        orders7d,
        orders30d: sales.length,
        topProducts: [...allProds]
          .sort((a, b) => b.qty - a.qty)
          .slice(0, 5)
          .map(({ name, qty, revenue }) => ({ name, qty, revenue })),
      };
    }

    if (viewFinancials) {
      const grossProfit30d = revenue30d - cogs30d;
      const grossProfit7d = revenue7d - cogs7d;
      snapshot.financials = {
        revenue7d: round2(revenue7d),
        cogs7d: round2(cogs7d),
        grossProfit7d: round2(grossProfit7d),
        margin7d: revenue7d > 0 ? round2((grossProfit7d / revenue7d) * 100) : 0,
        revenue30d: round2(revenue30d),
        cogs30d: round2(cogs30d),
        grossProfit30d: round2(grossProfit30d),
        margin30d: revenue30d > 0 ? round2((grossProfit30d / revenue30d) * 100) : 0,
        productsMissingCost30d: missingCostIds.size,
        topProfitProducts30d: [...allProds].sort((a, b) => b.estProfit - a.estProfit).slice(0, 5),
        stockCostValue: round2(stockCostValue),
        stockRetailValue: round2(stockRetailValue),
      };
    }
  }

  return snapshot;
}

export function buildInsightCards(s: AiSnapshot): AiInsightItem[] {
  const cards: AiInsightItem[] = [];

  if (s.inventory.outOfStock.length > 0) {
    const names = s.inventory.outOfStock.slice(0, 3).map((p) => p.name).join(", ");
    cards.push({
      id: "out-of-stock",
      category: "inventory",
      severity: "critical",
      title: `${s.inventory.outOfStock.length} product${s.inventory.outOfStock.length > 1 ? "s" : ""} out of stock`,
      summary: `Immediate restock recommended for ${names}${s.inventory.outOfStock.length > 3 ? " and more" : ""} in ${s.store.name}.`,
      href: "/inventory?status=out",
      actionLabel: "View out-of-stock",
    });
  }

  if (s.inventory.lowStock.length > 0) {
    const names = s.inventory.lowStock.slice(0, 3).map((p) => `${p.name} (${p.quantity} left)`).join(", ");
    cards.push({
      id: "low-stock",
      category: "restock",
      severity: "warning",
      title: `${s.inventory.lowStock.length} item${s.inventory.lowStock.length > 1 ? "s" : ""} below reorder level`,
      summary: `Running low: ${names}. Consider creating a purchase order before stock runs out.`,
      href: "/restock",
      actionLabel: "Create purchase order",
    });
  }

  if (s.inventory.expired.length > 0) {
    const first = s.inventory.expired[0];
    cards.push({
      id: "expired-stock",
      category: "expiry",
      severity: "critical",
      title: `${s.inventory.expired.length} expired product${s.inventory.expired.length > 1 ? "s" : ""} in stock`,
      summary: `${first.name} expired ${first.daysExpired}d ago (${first.quantity} units). Remove expired stock from shelves immediately.`,
      href: "/inventory?status=soon",
      actionLabel: "Review expired items",
    });
  }

  if (s.inventory.expiringSoon.length > 0) {
    const first = s.inventory.expiringSoon[0];
    cards.push({
      id: "expiring-soon",
      category: "expiry",
      severity: first.daysToExpiry <= 7 ? "critical" : "warning",
      title: `${s.inventory.expiringSoon.length} product${s.inventory.expiringSoon.length > 1 ? "s" : ""} expiring within 30 days`,
      summary:
        first.daysToExpiry === 0
          ? `${first.name} expires today (${first.quantity} units). Consider a clearance discount.`
          : `${first.name} expires in ${first.daysToExpiry}d (${first.quantity} units). Consider prioritizing it for sale.`,
      href: "/inventory?status=soon",
      actionLabel: "Review expiring items",
    });
  }

  if (s.inventory.pendingOrders.length > 0) {
    cards.push({
      id: "pending-pos",
      category: "restock",
      severity: "info",
      title: `${s.inventory.pendingOrders.length} pending purchase order${s.inventory.pendingOrders.length > 1 ? "s" : ""}`,
      summary: `Latest: ${s.inventory.pendingOrders[0].number} from ${s.inventory.pendingOrders[0].supplier}. Mark as delivered once received.`,
      href: "/restock",
      actionLabel: "View orders",
    });
  }

  if (s.sales) {
    const top = s.sales.topProducts[0];
    cards.push({
      id: "sales-velocity",
      category: "sales",
      severity: s.sales.orders7d > 0 ? "positive" : "info",
      title: `${s.sales.orders7d} order${s.sales.orders7d === 1 ? "" : "s"} in the last 7 days`,
      summary: top
        ? `Top seller over 30 days: ${top.name} (${top.qty} units sold across ${s.sales.orders30d} orders).`
        : "No completed sales in the last 30 days yet.",
      href: "/pos",
      actionLabel: "Open POS",
    });
  }

  if (s.financials) {
    cards.push({
      id: "financial-health",
      category: "financial",
      severity: s.financials.grossProfit30d >= 0 ? "positive" : "warning",
      title: `30-day revenue: ${naira(s.financials.revenue30d)}`,
      summary: `Estimated gross profit ${naira(s.financials.grossProfit30d)} (${s.financials.margin30d}% margin). Stock value: ${naira(s.financials.stockRetailValue)} retail (${naira(s.financials.stockCostValue)} cost).`,
      href: "/reports",
      actionLabel: "Open reports",
    });
  }

  if (cards.length === 0) {
    cards.push({
      id: "healthy-store",
      category: "inventory",
      severity: "positive",
      title: "Inventory looks healthy",
      summary: `All ${s.inventory.totalProducts} active products in ${s.store.name} are stocked and within shelf-life targets.`,
      href: "/inventory",
      actionLabel: "View inventory",
    });
  }

  return cards;
}

function inferLastTopic(history: ChatTurn[]): "profit" | "sales" | "expiry" | "restock" | "valuation" | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const t = history[i].content.toLowerCase();
    if (t.includes("profit") || t.includes("margin") || t.includes("gross")) return "profit";
    if (t.includes("stock value") || t.includes("valuation")) return "valuation";
    if (t.includes("expir")) return "expiry";
    if (t.includes("restock") || t.includes("out of stock") || t.includes("low stock")) return "restock";
    if (t.includes("sales") || t.includes("orders") || t.includes("top seller")) return "sales";
  }
  return null;
}

function formatProfitAnswer(s: AiSnapshot, period: "7d" | "30d"): string {
  if (!s.financials) {
    return "I'd love to help with that, but your account doesn't currently have the View Financial Insights (ai.viewFinancials) permission. Please ask an Owner or Admin if you need access to revenue and profit details.";
  }

  const is7d = period === "7d";
  const rev = is7d ? s.financials.revenue7d : s.financials.revenue30d;
  const cogs = is7d ? s.financials.cogs7d : s.financials.cogs30d;
  const profit = is7d ? s.financials.grossProfit7d : s.financials.grossProfit30d;
  const margin = is7d ? s.financials.margin7d : s.financials.margin30d;
  const label = is7d ? "last 7 days" : "last 30 days";

  const lines = [
    `Based on your recorded completed sales for the ${label} in ${s.business.name}:`,
    "",
    `• Revenue: ${naira(rev)}`,
    `• Estimated cost of goods sold: ${naira(cogs)}`,
    `• Estimated gross profit: ${naira(profit)}`,
    `• Gross profit margin: ${margin}%`,
    "",
    "Important: This is an estimated gross profit, not net profit. Operating expenses (such as rent, salaries, or utilities) are not included, and historical cost is calculated using each product's current cost price.",
  ];

  if (s.financials.productsMissingCost30d > 0) {
    lines.push(
      `Note: ${s.financials.productsMissingCost30d} sold product${s.financials.productsMissingCost30d > 1 ? "s are" : " is"} missing a cost price in Inventory, which can make estimated profit look higher than actual profit.`
    );
  }

  lines.push("\nWould you like me to explain how this profit was calculated or show which product made the most profit?");
  return lines.join("\n");
}

export function answerLocally(
  question: string,
  s: AiSnapshot,
  history: ChatTurn[] = []
): string {
  const q = question.trim().toLowerCase();

  // 1. Greeting
  if (/^(hi|hy|hello|hey|good\s*(morning|afternoon|evening)|howdy)\b[!.,\s]*$/i.test(q)) {
    return [
      `Hello! Welcome to FastCart AI for ${s.business.name} (${s.store.name}).`,
      "",
      "I can help you check:",
      "• Items that are out of stock or running low",
      "• Expired products and items approaching expiry",
      ...(s.permissions.viewSales ? ["• Recent sales activity and top-selling products"] : []),
      ...(s.permissions.viewFinancials ? ["• Estimated gross profit, margins, and stock valuation"] : []),
      "",
      "What would you like to look at first?",
    ].join("\n");
  }

  // 2. General "What is FastCart" / capabilities question (tolerate common typo "fastcast")
  if (
    /what\s+is\s+(fastcart|fastcast|this\s+app|this\s+platform)/.test(q) ||
    /about\s+(fastcart|fastcast)/.test(q) ||
    /how\s+does\s+(fastcart|fastcast)\s+work/.test(q) ||
    /what\s+can\s+you\s+do/.test(q)
  ) {
    return [
      "Hello! FastCart is a supermarket and pharmacy management platform designed to help you run daily operations in one place.",
      "",
      "With FastCart, you can:",
      "• Manage products, branch stock levels, and expiry dates",
      "• Record sales at the Point of Sale, print receipts, and handle refunds",
      "• Track suppliers, purchase orders, customers, and staff permissions",
      "• Monitor revenue, estimated profit, and business reports",
      "• Use AI-powered insights to spot restock needs and expiry risks early",
      "",
      `Right now I'm connected to live data for ${s.business.name} (${s.store.name}). Feel free to ask about your inventory, expiry dates, sales, or profit!`,
    ].join("\n");
  }

  // 3. Follow-up: "How was this profit calculated?" / "yes" after profit answer
  const lastTopic = inferLastTopic(history);
  if (
    (q.includes("how") && (q.includes("calculat") || q.includes("work"))) ||
    (/^(yes|yeah|sure|please|ok|okay)\b/.test(q) && lastTopic === "profit")
  ) {
    return [
      "Here is how FastCart estimates gross profit:",
      "",
      "1. Net Revenue = Completed sale totals over the selected period (refunded sales are excluded).",
      "2. Estimated Cost of Goods Sold (COGS) = Sum of (quantity sold × each product's current cost price).",
      "3. Estimated Gross Profit = Net Revenue − Estimated COGS.",
      "4. Gross Profit Margin = (Estimated Gross Profit ÷ Net Revenue) × 100.",
      "",
      "Keep in mind that updating a product's cost price in Inventory affects this estimate, and operating expenses are not deducted.",
    ].join("\n");
  }

  // 4. Follow-up: "What about last week?" / "last 7 days"
  if (q.includes("last week") || q.includes("this week") || q.includes("7 days") || q.includes("7d")) {
    if (lastTopic === "profit" || q.includes("profit") || q.includes("revenue") || q.includes("margin")) {
      return formatProfitAnswer(s, "7d");
    }
    if (s.sales) {
      return `In the last 7 days, ${s.business.name} recorded ${s.sales.orders7d} completed order${s.sales.orders7d === 1 ? "" : "s"}${s.financials ? ` totaling ${naira(s.financials.revenue7d)} in revenue (estimated gross profit: ${naira(s.financials.grossProfit7d)})` : ""}.`;
    }
  }

  // 5. Most profitable product
  if (q.includes("most profit") || q.includes("profitable") || q.includes("highest profit")) {
    if (!s.financials) {
      return "I'd love to share product profit rankings, but your account needs the View Financial Insights (ai.viewFinancials) permission.";
    }
    if (s.financials.topProfitProducts30d.length === 0) {
      return `No completed sales have been recorded for ${s.business.name} in the last 30 days yet.`;
    }
    const list = s.financials.topProfitProducts30d
      .map(
        (p, i) =>
          `${i + 1}. ${p.name} — ${naira(p.estProfit)} est. profit (${p.qty} sold · ${naira(p.revenue)} revenue)`
      )
      .join("\n");
    return `Here are your top products by estimated gross profit over the last 30 days:\n\n${list}\n\nNote: These estimates use each product's current cost price.`;
  }

  // 6. Stock valuation (cost vs retail explained)
  if (q.includes("stock value") || q.includes("valuation") || q.includes("inventory worth") || q.includes("worth")) {
    if (!s.financials) {
      return "Your account doesn't currently have the View Financial Insights (ai.viewFinancials) permission needed to view stock valuation.";
    }
    return [
      `Current inventory valuation for ${s.store.name}:`,
      "",
      `• At Cost Price: ${naira(s.financials.stockCostValue)} (what your current on-hand stock cost to purchase)`,
      `• At Retail Price: ${naira(s.financials.stockRetailValue)} (potential revenue if all current stock sells at regular prices)`,
      `• Potential Gross Markup: ${naira(s.financials.stockRetailValue - s.financials.stockCostValue)}`,
    ].join("\n");
  }

  // 7. Profit / margin / revenue
  if (q.includes("profit") || q.includes("margin") || q.includes("revenue")) {
    return formatProfitAnswer(s, "30d");
  }

  // 8. Restock / low stock / out of stock
  if (q.includes("restock") || q.includes("out of stock") || q.includes("low stock") || q.includes("reorder")) {
    const parts: string[] = [];
    if (s.inventory.outOfStock.length > 0) {
      parts.push(
        `Out of stock (${s.inventory.outOfStock.length}):\n` +
          s.inventory.outOfStock.slice(0, 6).map((p) => `• ${p.name}`).join("\n")
      );
    }
    if (s.inventory.lowStock.length > 0) {
      parts.push(
        `Running low (${s.inventory.lowStock.length}):\n` +
          s.inventory.lowStock
            .slice(0, 6)
            .map((p) => `• ${p.name} — ${p.quantity} left (reorder at ${p.reorderLevel})`)
            .join("\n")
      );
    }
    if (s.inventory.pendingOrders.length > 0) {
      parts.push(
        `Pending purchase orders:\n` +
          s.inventory.pendingOrders.map((po) => `• ${po.number} from ${po.supplier}`).join("\n")
      );
    }
    if (parts.length === 0) {
      return `Good news! All ${s.inventory.totalProducts} active products in ${s.store.name} are above their reorder levels right now.`;
    }
    return `Here is what needs restocking in ${s.store.name}:\n\n${parts.join("\n\n")}\n\nYou can create a new purchase order anytime from Restock & Suppliers.`;
  }

  // 9. Expiry (clearly separating already expired vs expiring within 30 days)
  if (q.includes("expir")) {
    if (s.inventory.expired.length === 0 && s.inventory.expiringSoon.length === 0) {
      return `Great news! None of the products in ${s.store.name} are expired or expiring within the next 30 days.`;
    }
    const sections: string[] = [];
    if (s.inventory.expired.length > 0) {
      sections.push(
        `Already expired (${s.inventory.expired.length}) — remove from shelves:\n` +
          s.inventory.expired
            .slice(0, 8)
            .map((p) => `• ${p.name} — expired ${p.daysExpired} day${p.daysExpired === 1 ? "" : "s"} ago (${p.quantity} units)`)
            .join("\n")
      );
    }
    if (s.inventory.expiringSoon.length > 0) {
      sections.push(
        `Approaching expiry within 30 days (${s.inventory.expiringSoon.length}):\n` +
          s.inventory.expiringSoon
            .slice(0, 8)
            .map((p) =>
              p.daysToExpiry === 0
                ? `• ${p.name} — expires today (${p.quantity} units)`
                : `• ${p.name} — expires in ${p.daysToExpiry} day${p.daysToExpiry === 1 ? "" : "s"} (${p.quantity} units)`
            )
            .join("\n")
      );
    }
    return `Here is the expiry breakdown for ${s.store.name}:\n\n${sections.join("\n\n")}`;
  }

  // 10. Sales & top products
  if (q.includes("sale") || q.includes("top") || q.includes("sell") || q.includes("order")) {
    if (!s.sales) {
      return "I'd love to share sales insights, but your account doesn't currently have the View Sales Insights (ai.viewSales) permission. Please ask an Owner or Admin if you need access.";
    }
    const top = s.sales.topProducts.length
      ? s.sales.topProducts.map((p, i) => `${i + 1}. ${p.name} — ${p.qty} units sold (${naira(p.revenue)})`).join("\n")
      : "No completed sales have been recorded in the last 30 days yet.";
    return [
      `Here is the sales summary for ${s.business.name}:`,
      "",
      `• Orders in the last 7 days: ${s.sales.orders7d}`,
      `• Orders in the last 30 days: ${s.sales.orders30d}`,
      "",
      "Top-selling products (last 30 days):",
      top,
    ].join("\n");
  }

  // 11. General store health fallback
  const summary = [
    `Here is a live overview for ${s.business.name} (${s.store.name}):`,
    "",
    `• Active products: ${s.inventory.totalProducts} (${s.inventory.outOfStock.length} out of stock, ${s.inventory.lowStock.length} running low)`,
    `• Already expired: ${s.inventory.expired.length} · Expiring within 30 days: ${s.inventory.expiringSoon.length}`,
    `• Pending purchase orders: ${s.inventory.pendingOrders.length}`,
  ];
  if (s.sales) summary.push(`• Orders (7d / 30d): ${s.sales.orders7d} / ${s.sales.orders30d}`);
  if (s.financials) summary.push(`• 30-day revenue: ${naira(s.financials.revenue30d)} (est. gross profit ${naira(s.financials.grossProfit30d)}, ${s.financials.margin30d}% margin)`);
  summary.push("\nYou can ask me about FastCart features, restock priorities, expired vs. expiring items, top sellers, or how profit is calculated.");
  return summary.join("\n");
}

export async function generateAiReply(
  question: string,
  history: ChatTurn[],
  snapshot: AiSnapshot
): Promise<{ reply: string; provider: "gemini" | "openai" | "builtin" }> {
  const systemPrompt = [
    `You are FastCart AI, a warm, friendly, and professional retail & pharmacy operations assistant for "${snapshot.business.name}" (${snapshot.business.type}), currently viewing branch "${snapshot.store.name}".`,
    `Answer the user's actual question directly—do not repeat a generic health check if they ask a general question about FastCart or a specific follow-up.`,
    `Keep expired items (inventory.expired) clearly separate from approaching-expiry items (inventory.expiringSoon).`,
    `When discussing profit, always clarify it is an estimated gross profit (excluding operating expenses, using current product cost prices) and state the exact period covered.`,
    `Only use verified live data from the JSON snapshot below—never invent numbers or products. Format currency in Naira (₦).`,
    `Formatting rule: Write in clean plain text only. NEVER use Markdown asterisks (* or **), underscores (__), backticks, or # headings. For lists, use simple bullet points (•) or numbered items (1., 2.) with clean line breaks.`,
    !snapshot.permissions.viewSales ? "The user does NOT have permission to view sales data; politely explain that if asked about sales." : "",
    !snapshot.permissions.viewFinancials ? "The user does NOT have permission to view financial/revenue/profit data; politely explain that if asked about revenue, profit, or stock value." : "",
    `Live Snapshot:\n${JSON.stringify(snapshot)}`,
  ].filter(Boolean).join("\n\n");

  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey) {
    try {
      const contents = [
        ...history.slice(-6).map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.content }],
        })),
        { role: "user", parts: [{ text: question }] },
      ];
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
          }),
        }
      );
      const data: any = await resp.json().catch(() => null);
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (resp.ok && typeof text === "string" && text.trim()) {
        return { reply: cleanAiText(text), provider: "gemini" };
      }
    } catch {
      // Fall through to OpenAI or built-in engine
    }
  }

  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    try {
      const resp = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${openaiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: process.env.OPENAI_MODEL || "gpt-4o-mini",
          messages: [
            { role: "system", content: systemPrompt },
            ...history.slice(-6).map((m) => ({ role: m.role, content: m.content })),
            { role: "user", content: question },
          ],
          temperature: 0.3,
        }),
      });
      const data: any = await resp.json().catch(() => null);
      const text = data?.choices?.[0]?.message?.content;
      if (resp.ok && typeof text === "string" && text.trim()) {
        return { reply: cleanAiText(text), provider: "openai" };
      }
    } catch {
      // Fall through to built-in engine
    }
  }

  return { reply: cleanAiText(answerLocally(question, snapshot, history)), provider: "builtin" };
}
