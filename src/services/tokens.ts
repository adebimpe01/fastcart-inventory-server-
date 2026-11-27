import jwt from "jsonwebtoken";
import { Response } from "express";

export interface JwtPayload {
  sub: string;            // user id
  businessId: string;
  storeId: string | null;
  tv: number;             // tokenVersion, lets us revoke all sessions
}

const access = () => process.env.JWT_ACCESS_SECRET!;
const refresh = () => process.env.JWT_REFRESH_SECRET!;

export const signAccess = (p: JwtPayload) => jwt.sign(p, access(), { expiresIn: "15m" });
export const signRefresh = (p: JwtPayload, remember = false) =>
  jwt.sign(p, refresh(), { expiresIn: remember ? "30d" : "1d" });
export const verifyAccess = (t: string) => jwt.verify(t, access()) as JwtPayload;
export const verifyRefresh = (t: string) => jwt.verify(t, refresh()) as JwtPayload;

const base = { httpOnly: true, sameSite: "lax" as const, secure: process.env.NODE_ENV === "production" };

export function setAuthCookies(res: Response, p: JwtPayload, remember = false) {
  res.cookie("fc_access", signAccess(p), { ...base, maxAge: 15 * 60 * 1000 });
  res.cookie("fc_refresh", signRefresh(p, remember), {
    ...base, path: "/api/auth", maxAge: (remember ? 30 : 1) * 24 * 3600 * 1000,
  });
}
export function clearAuthCookies(res: Response) {
  res.clearCookie("fc_access", base);
  res.clearCookie("fc_refresh", { ...base, path: "/api/auth" });
}
