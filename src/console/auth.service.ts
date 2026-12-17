import crypto from "crypto";
import { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config";
import { isShiftInPast } from "../lib/prisma";

export interface AuthUser {
  sub: string;
  email: string;
  name: string;
  role: "ADMIN" | "DISPATCHER";
  authMethod: "MICROSOFT_SSO" | "TEST_CREDENTIALS";
  allowAllSites: boolean;
  allowedSites: string[];
  iat: number;
  exp: number;
}

function base64UrlEncode(input: string): string {
  return Buffer.from(input, "utf-8")
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  return Buffer.from(padded, "base64").toString("utf-8");
}

export function issueAuthToken(
  user: Omit<AuthUser, "iat" | "exp">,
  ttlSeconds = 60 * 60 * 24
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: AuthUser = {
    ...user,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const data = `${headerB64}.${payloadB64}`;
  const sig = crypto
    .createHmac("sha256", config.AUTH_JWT_SECRET)
    .update(data)
    .digest("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return `${data}.${sig}`;
}

export function verifyAuthToken(token: string): AuthUser | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const expectedSig = crypto
      .createHmac("sha256", config.AUTH_JWT_SECRET)
      .update(`${headerB64}.${payloadB64}`)
      .digest("base64")
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");

    if (expectedSig.length !== sigB64.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(sigB64))) {
      return null;
    }

    const decoded = JSON.parse(base64UrlDecode(payloadB64)) as AuthUser;
    if (!decoded.exp || decoded.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function extractAuthUser(req: FastifyRequest): AuthUser | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  return verifyAuthToken(token);
}

export function requireAuth(req: FastifyRequest, reply: FastifyReply): AuthUser | null {
  const user = extractAuthUser(req);
  if (!user) {
    reply.status(401).send({ error: "Authentication required. Sign in via Microsoft SSO or test credentials." });
    return null;
  }
  return user;
}

/**
 * Role-based site access authorization hook.
 * MVP default (`MVP_ALLOW_ALL_SITES=true`): allows all authenticated roles access to all sites
 * while preserving per-user `allowedSites` checks for production enforcement.
 */
export function canAccessSite(user: AuthUser, siteCode: string): boolean {
  if (config.MVP_ALLOW_ALL_SITES) return true;
  if (user.role === "ADMIN" || user.allowAllSites) return true;
  return user.allowedSites.map((s) => s.toUpperCase()).includes(siteCode.toUpperCase());
}

/**
 * Past-shift backdate protection:
 * Once a shift's time window has passed, only an ADMIN can edit, reassign, or backdate it.
 */
export function assertCanModifyShift(
  user: AuthUser,
  shift: { startTime: Date; endTime: Date; status: string }
): { allowed: boolean; reason?: string } {
  if (isShiftInPast(shift) && user.role !== "ADMIN") {
    return {
      allowed: false,
      reason: "Historical shift is locked. Only an ADMIN is authorized to modify or backdate past shift records.",
    };
  }
  return { allowed: true };
}
