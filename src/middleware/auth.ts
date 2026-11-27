import { NextFunction, Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { verifyAccess } from "../services/tokens";

export interface AuthUser {
  id: string;
  businessId: string;   // TENANT: always from the verified token / DB, never from the request body
  storeId: string | null;
  role: string;
  permissions: string[];
}

declare global {
  namespace Express { interface Request { user?: AuthUser } }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.fc_access ?? req.headers.authorization?.replace("Bearer ", "");
    if (!token) return res.status(401).json({ error: "Not authenticated" });
    const payload = verifyAccess(token);
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || user.tokenVersion !== payload.tv || user.status !== "ACTIVE")
      return res.status(401).json({ error: "Session expired" });
    req.user = {
      id: user.id, businessId: user.businessId, storeId: user.storeId,
      role: user.role, permissions: user.permissions,
    };
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}
