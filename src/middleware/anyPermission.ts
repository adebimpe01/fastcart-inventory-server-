import { NextFunction, Request, Response } from "express";
import { Permission } from "../config/permissions";

// Passes if the user has AT LEAST ONE of the listed permissions (owner always passes).
export const requireAnyPermission = (...options: Permission[]) =>
  (req: Request, res: Response, next: NextFunction) => {
    const u = req.user;
    if (!u) return res.status(401).json({ error: "Not authenticated" });
    if (u.role === "OWNER" || options.some((p) => u.permissions.includes(p))) return next();
    res.status(403).json({ error: "You don't have permission to do that", needed: options });
  };
