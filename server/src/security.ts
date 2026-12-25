import type { NextFunction, Request, Response } from "express";

/** Styles are injected by the UI library at run time, hence 'unsafe-inline' for them and for nothing else. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.set({
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  next();
}

/**
 * Requests that change something must declare a JSON body, even an empty one.
 * A page of another site cannot send this header without a CORS preflight,
 * which this server never approves.
 */
export function requireJson(req: Request, res: Response, next: NextFunction): void {
  const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (req.method === "GET" || req.method === "HEAD" || type === "application/json") return next();
  res.status(415).json({ error: "Content-Type: application/json is required" });
}
