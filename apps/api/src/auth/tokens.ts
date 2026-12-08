import { createHash, randomBytes } from "node:crypto";

/** 256-bit random session token, URL-safe. Only its SHA-256 is stored. */
export function newSessionToken(): { token: string; hash: Buffer } {
  const token = `kys_${randomBytes(32).toString("base64url")}`;
  return { token, hash: hashToken(token) };
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export const SESSION_COOKIE = "kyapta_session";
/** The till key of a computer set up as a till (Feature 8). */
export const TILL_COOKIE = "kyapta_till";

export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("=")) || null;
  }
  return null;
}

export function readToken(authorization: string | undefined, cookieHeader: string | undefined): string | null {
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7).trim() || null;
  return readCookie(cookieHeader, SESSION_COOKIE);
}