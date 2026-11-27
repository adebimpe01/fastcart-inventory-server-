import { NextFunction, Request, Response } from "express";
import { Permission } from "../config/permissions";

// Usage: router.post("/", requireAuth, requirePermission("inventory.update"), handler)
export const requirePermission = (...needed: Permission[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const u = req.user;
    if (!u) return res.status(401).json({ error: "Not authenticated" });
    if (u.role === "OWNER") return next();
    const ok = needed.every((p) => u.permissions.includes(p));
    if (!ok) return res.status(403).json({ error: "You don't have permission to do that", needed });
    next();
  };
