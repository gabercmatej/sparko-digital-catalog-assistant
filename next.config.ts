import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

/**
 * S7 R4 #10. CSP without nonces (node_modules/next/dist/docs/app/guides/content-security-policy.md, "Without Nonces"):
 * everything is same-origin (next/font self-hosts Inter; the only external link, Google Maps, is a navigation).
 * Shipped as Report-Only while the client is testing; tests/e2e/release-headers.spec.ts asserts no page reports a
 * violation, which is the evidence for switching the key to "Content-Security-Policy".
 */
const CSP = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Enforced now (safe subset); the full CSP above stays Report-Only. */
const CSP_ENFORCED = "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'";

/**
 * S8: build-time switch, default OFF (headers() is evaluated at build). SPARKO_CSP_ENFORCE=1 sends the full CSP above
 * as the enforced "Content-Security-Policy" (no Report-Only copy). Used to run the release E2E suite under enforcement as
 * evidence; turning it on in production is a coordinator decision (docs/release/CSP.md lists what is still missing).
 */
const CSP_ENFORCE_FULL = ["on", "1", "true", "yes"].includes((process.env.SPARKO_CSP_ENFORCE ?? "").trim().toLowerCase());
const CSP_HEADERS = CSP_ENFORCE_FULL
  ? [{ key: "Content-Security-Policy", value: CSP }]
  : [
      { key: "Content-Security-Policy-Report-Only", value: CSP },
      { key: "Content-Security-Policy", value: CSP_ENFORCED },
    ];

/**
 * Real store finder (S7 Lead 4, NEXT_PUBLIC_SPARKO_STORE_FINDER, default OFF; same parsing as src/lib/features.ts):
 * only when it is built ON may the app's own origin ask for the location (after the user's click). OFF keeps
 * geolocation=() exactly as before.
 */
const STORE_FINDER_ON = ["on", "1", "true", "yes"].includes((process.env.NEXT_PUBLIC_SPARKO_STORE_FINDER ?? "").trim().toLowerCase());

/** Features the app does not use are off; clipboard and Web Share stay for the "Moj katalog" share and the admin copy. */
const PERMISSIONS_POLICY =
  `camera=(), microphone=(), geolocation=${STORE_FINDER_ON ? "(self)" : "()"}, payment=(), usb=(), serial=(), bluetooth=(), hid=(), midi=(), ` +
  "accelerometer=(), gyroscope=(), magnetometer=(), browsing-topics=(), clipboard-write=(self), web-share=(self)";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Leaflet pages and product photos are served only to signed-in visitors (see src/proxy.ts), so no shared caching.
  async headers() {
    const noStore = [{ key: "Cache-Control", value: "no-store, max-age=0" }];
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          ...CSP_HEADERS,
          // Browsers ignore HSTS on plain http (localhost); on Vercel the site is https-only already. No preload: that is a
          // domain-owner decision.
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "Permissions-Policy", value: PERMISSIONS_POLICY },
        ],
      },
      { source: "/prijava", headers: noStore },
      { source: "/aktivacija", headers: noStore },
      { source: "/skrbnik", headers: noStore },
      {
        source: "/catalog/:path*",
        headers: [{ key: "Cache-Control", value: "private, max-age=86400, stale-while-revalidate=604800" }],
      },
      {
        source: "/products/:path*",
        headers: [{ key: "Cache-Control", value: "private, max-age=86400, stale-while-revalidate=604800" }],
      },
    ];
  },
};

export default nextConfig;
