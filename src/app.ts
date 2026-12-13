import express from "express";
import cors from "cors";
import helmet from "helmet";
import "express-async-errors";
import { productsRouter } from "./routes/products";
import { categoriesRouter } from "./routes/categories";
import { suppliersRouter, purchaseOrdersRouter } from "./routes/restock";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import { authRouter } from "./routes/auth";
import { employeesRouter, invitationsRouter } from "./routes/employees";
import { storesRouter } from "./routes/stores";
import { customersRouter } from "./routes/customers";
import { settingsRouter } from "./routes/settings";
import { subscriptionsRouter } from "./routes/subscriptions";
import { dashboardRouter } from "./routes/dashboard";
import { salesRouter } from "./routes/sales";
import { reportsRouter } from "./routes/reports";
import { searchRouter } from "./routes/search";
import { notificationsRouter } from "./routes/notifications";
import { aiRouter } from "./routes/ai";

export const app = express();
app.set("trust proxy", 1);

app.use(helmet());
app.use(cors({ origin: process.env.CLIENT_URL, credentials: true }));
app.use(express.json({
  verify: (req: any, _res, buf) => { req.rawBody = buf; },
}));
app.use(cookieParser());

app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 50 }), authRouter);
app.use("/api/invitations", invitationsRouter);
app.use("/api/employees", employeesRouter);
app.use("/api/products", productsRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/suppliers", suppliersRouter);
app.use("/api/purchase-orders", purchaseOrdersRouter);
app.use("/api/stores", storesRouter);
app.use("/api/customers", customersRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/subscriptions", subscriptionsRouter);
app.use("/api/dashboard", dashboardRouter);
app.use("/api/reports", reportsRouter);
app.use("/api/sales", salesRouter);
app.use("/api/search", searchRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/ai", rateLimit({ windowMs: 60 * 1000, limit: 30 }), aiRouter);

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong" });
});
