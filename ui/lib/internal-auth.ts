import { timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";

/**
 * Whether a request comes from the backend: it sends the token the UI uses for it
 * (BACKEND_AUTH_TOKEN = the backend's AUTH_SECRET). Local development runs without one.
 */
export function fromBackend(req: NextRequest): boolean {
  const token = process.env.BACKEND_AUTH_TOKEN;
  if (!token) return process.env.NODE_ENV !== "production";
  const given = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
