import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";

const EXEMPT_PATH = "/healthz";
const CHALLENGE = 'Basic realm="stock-trader", charset="UTF-8"';

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();
/** Compares digests, so the comparison takes the same time whatever the two strings are. */
const sameSecret = (a: string, b: string): boolean => timingSafeEqual(digest(a), digest(b));

/** The password from an `Authorization: Basic` header, or null when the header is not one. Any username is accepted. */
function passwordFrom(header: string | undefined): string | null {
  const match = /^Basic\s+(\S+)$/i.exec(header ?? "");
  if (!match) return null;
  const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon === -1 ? null : decoded.slice(colon + 1);
}

/**
 * Optional HTTP Basic auth for the dashboard and API. With no password every request passes.
 * The health check stays open so the platform can probe it.
 */
export function basicAuth(password: string | null): MiddlewareHandler {
  return async (c, next) => {
    if (!password || c.req.path === EXEMPT_PATH) return next();
    const given = passwordFrom(c.req.header("authorization"));
    if (given !== null && sameSecret(given, password)) return next();
    return c.text("Authentication required", 401, { "WWW-Authenticate": CHALLENGE });
  };
}
