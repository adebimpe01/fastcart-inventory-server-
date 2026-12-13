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

export interface AiSnapshot {
  business: { id: string; name: string; type: string };
  store: { id: string; name: string };
  permissions: { viewSales: boolean; viewFinancials: boolean };
  inventory: {
    totalProducts: number;
    outOfStock: { id: string; name: string; reorderLevel: number }[];
    lowStock: { id: string; name: string; quantity: number; reorderLevel: number }[];
    expiringSoon: { id: string; name: string; quantity: number; daysToExpiry: number }[];
    pendingOrders: { number: string; supplier: string; total: number }[];
  };
  sales?: {
    orders7d: number;
    orders30d: number;
    topProducts: { name: string; qty: number }[];
  };
  financials?: {
    revenue7d: number;
    revenue30d: number;
    grossProfit30d: number;
    margin30d: number;
    stockCostValue: number;
    stockRetailValue: number;
  };
}

const naira = (n: number) => "₦" + round2(n).toLocaleString("en-NG");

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
      if (days <= 30) {
        expiringSoon.push({ id: p.id, name: p.name, quantity: qty, daysToExpiry: days });
      }
    }
  }

  expiringSoon.sort((a, b) => a.daysToExpiry - b.daysToExpiry);

  const snapshot: AiSnapshot = {
    business,
    store,
    permissions: { viewSales, viewFinancials },
    inventory: {
      totalProducts: products.length,
      outOfStock: outOfStock.slice(0, 15),
      lowStock: lowStock.slice(0, 15),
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
    let revenue30d = 0;
    let cogs30d = 0;
    const prodQty = new Map<string, { name: string; qty: number }>();

    for (const s of sales) {
      const total = Number(s.total);
      revenue30d += total;
      if (s.createdAt >= from7d) {
        orders7d++;
        revenue7d += total;
      }
      for (const item of s.items) {
        const cur = prodQty.get(item.product.id) ?? { name: item.product.name, qty: 0 };
        cur.qty += item.quantity;
        prodQty.set(item.product.id, cur);
        if (item.product.costPrice != null) {
          cogs30d += item.quantity * Number(item.product.costPrice);
        }
      }
    }

    if (viewSales) {
      snapshot.sales = {
        orders7d,
        orders30d: sales.length,
        topProducts: [...prodQty.values()].sort((a, b) => b.qty - a.qty).slice(0, 5),
      };
    }

    if (viewFinancials) {
      const grossProfit30d = revenue30d - cogs30d;
      snapshot.financials = {
        revenue7d: round2(revenue7d),
        revenue30d: round2(revenue30d),
        grossProfit30d: round2(grossProfit30d),
        margin30d: revenue30d > 0 ? round2((grossProfit30d / revenue30d) * 100) : 0,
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

  if (s.inventory.expiringSoon.length > 0) {
    const expiredCount = s.inventory.expiringSoon.filter((p) => p.daysToExpiry < 0).length;
    const first = s.inventory.expiringSoon[0];
    cards.push({
      id: "expiry-watch",
      category: "expiry",
      severity: expiredCount > 0 || first.daysToExpiry <= 7 ? "critical" : "warning",
      title: expiredCount > 0 ? `${expiredCount} expired item${expiredCount > 1 ? "s" : ""} in stock` : `${s.inventory.expiringSoon.length} item${s.inventory.expiringSoon.length > 1 ? "s" : ""} expiring within 30 days`,
      summary:
        first.daysToExpiry < 0
          ? `${first.name} expired ${-first.daysToExpiry}d ago (${first.quantity} units). Remove from shelves.`
          : `${first.name} expires in ${first.daysToExpiry}d (${first.quantity} units). Consider a clearance discount.`,
      href: "/inventory?status=soon",
      actionLabel: "Review expiry",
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
      summary: `Estimated gross profit ${naira(s.financials.grossProfit30d)} (${s.financials.margin30d}% margin). Stock value: ${naira(s.financials.stockRetailValue)} retail.`,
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

export function answerLocally(question: string, s: AiSnapshot): string {
  const q = question.toLowerCase();

  if (q.includes("restock") || q.includes("out of stock") || q.includes("low stock") || q.includes("reorder")) {
    const parts: string[] = [];
    if (s.inventory.outOfStock.length > 0) {
      parts.push(`**Out of stock (${s.inventory.outOfStock.length}):** ${s.inventory.outOfStock.slice(0, 6).map((p) => p.name).join(", ")}.`);
    }
    if (s.inventory.lowStock.length > 0) {
      parts.push(`**Low stock (${s.inventory.lowStock.length}):** ${s.inventory.lowStock.slice(0, 6).map((p) => `${p.name} (${p.quantity}/${p.reorderLevel})`).join(", ")}.`);
    }
    if (s.inventory.pendingOrders.length > 0) {
      parts.push(`**Pending deliveries:** ${s.inventory.pendingOrders.map((po) => `${po.number} (${po.supplier})`).join(", ")}.`);
    }
    return parts.length > 0
      ? parts.join("\n\n")
      : `All ${s.inventory.totalProducts} products in ${s.store.name} are above their reorder levels.`;
  }

  if (q.includes("expir")) {
    if (s.inventory.expiringSoon.length === 0) {
      return `No products in ${s.store.name} are expired or expiring within the next 30 days.`;
    }
    const list = s.inventory.expiringSoon
      .slice(0, 8)
      .map((p) =>
        p.daysToExpiry < 0
          ? `- **${p.name}**: expired ${-p.daysToExpiry}d ago (${p.quantity} in stock)`
          : `- **${p.name}**: expires in ${p.daysToExpiry}d (${p.quantity} in stock)`
      )
      .join("\n");
    return `Here are the items needing expiry attention in **${s.store.name}**:\n\n${list}`;
  }

  if (q.includes("profit") || q.includes("margin") || q.includes("revenue") || q.includes("valuation") || q.includes("worth")) {
    if (!s.financials) {
      return "You don't have the `View Financial Insights` (`ai.viewFinancials`) permission. Ask an Owner or Admin if you need access to revenue and margin figures.";
    }
    return [
      `Financial summary for **${s.business.name}**:`,
      `- **Last 7 days revenue:** ${naira(s.financials.revenue7d)}`,
      `- **Last 30 days revenue:** ${naira(s.financials.revenue30d)}`,
      `- **Estimated 30-day gross profit:** ${naira(s.financials.grossProfit30d)} (${s.financials.margin30d}% margin)`,
      `- **Current stock value (${s.store.name}):** ${naira(s.financials.stockCostValue)} at cost · ${naira(s.financials.stockRetailValue)} at retail`,
    ].join("\n");
  }

  if (q.includes("sale") || q.includes("top") || q.includes("sell") || q.includes("order")) {
    if (!s.sales) {
      return "You don't have the `View Sales Insights` (`ai.viewSales`) permission. Ask an Owner or Admin if you need access to sales analytics.";
    }
    const top = s.sales.topProducts.length
      ? s.sales.topProducts.map((p, i) => `${i + 1}. **${p.name}** — ${p.qty} sold`).join("\n")
      : "No completed sales in the last 30 days yet.";
    return `Sales activity for **${s.business.name}**:\n- **Orders (last 7 days):** ${s.sales.orders7d}\n- **Orders (last 30 days):** ${s.sales.orders30d}\n\n**Top products (30d):**\n${top}`;
  }

  // General overview fallback
  const summary = [
    `Here is a live snapshot for **${s.business.name}** (${s.store.name}):`,
    `- **Active products:** ${s.inventory.totalProducts} (${s.inventory.outOfStock.length} out of stock, ${s.inventory.lowStock.length} low stock)`,
    `- **Expiring within 30d:** ${s.inventory.expiringSoon.length}`,
    `- **Pending purchase orders:** ${s.inventory.pendingOrders.length}`,
  ];
  if (s.sales) summary.push(`- **Orders (7d / 30d):** ${s.sales.orders7d} / ${s.sales.orders30d}`);
  if (s.financials) summary.push(`- **30-day revenue:** ${naira(s.financials.revenue30d)} (margin ${s.financials.margin30d}%)`);
  summary.push("\nAsk me about **restock priorities**, **expiring items**, **top-selling products**, or **profit margins**.");
  return summary.join("\n");
}

export async function generateAiReply(
  question: string,
  history: { role: "user" | "assistant"; content: string }[],
  snapshot: AiSnapshot
): Promise<{ reply: string; provider: "gemini" | "openai" | "builtin" }> {
  const systemPrompt = [
    `You are FastCart AI, a concise, professional retail & pharmacy operations assistant for "${snapshot.business.name}" (${snapshot.business.type}), currently viewing branch "${snapshot.store.name}".`,
    `Only use the verified live data in the JSON snapshot below. Never invent numbers or products. Format currency in Naira (₦).`,
    !snapshot.permissions.viewSales ? "The user does NOT have permission to view sales data; politely decline if asked about sales." : "",
    !snapshot.permissions.viewFinancials ? "The user does NOT have permission to view financial/revenue/profit data; politely decline if asked about revenue, profit, or stock value." : "",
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
        return { reply: text.trim(), provider: "gemini" };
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
        return { reply: text.trim(), provider: "openai" };
      }
    } catch {
      // Fall through to built-in engine
    }
  }

  return { reply: answerLocally(question, snapshot), provider: "builtin" };
}
