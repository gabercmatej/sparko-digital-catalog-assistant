import { expect, test } from "@playwright/test";

/**
 * S7 R4 #10: security headers on every response, and no screen violates the (report-only) CSP. A violation would show
 * as a console message and a `securitypolicyviolation` event; zero of both is the evidence for enforcing the policy.
 */
const SCREENS = ["/domov", "/letak", "/moj-katalog"];
/** S8: a build with SPARKO_CSP_ENFORCE=1 (next.config.ts) sends the full policy enforced; the same assertions apply to it. */
const ENFORCE_FULL = ["on", "1", "true", "yes"].includes((process.env.SPARKO_CSP_ENFORCE ?? "").trim().toLowerCase());
const FULL_KEY = ENFORCE_FULL ? "content-security-policy" : "content-security-policy-report-only";

test("security headers: report-only CSP, HSTS, Permissions-Policy, frame and sniff guards", async ({ request }) => {
  for (const path of ["/prijava", "/domov"]) {
    const res = await request.get(path, { maxRedirects: 0 });
    const h = res.headers();
    expect(h[FULL_KEY], path).toContain("default-src 'self'");
    expect(h[FULL_KEY], path).toContain("frame-ancestors 'none'");
    expect(h[FULL_KEY], path).not.toContain("unsafe-eval");
    // The enforced header always carries at least the anti-framing / base / form / object subset.
    for (const d of ["frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'", "object-src 'none'"]) {
      expect(h["content-security-policy"], path).toContain(d);
    }
    if (ENFORCE_FULL) expect(h["content-security-policy-report-only"], path).toBeUndefined();
    expect(h["strict-transport-security"], path).toMatch(/max-age=\d{7,}/);
    expect(h["permissions-policy"], path).toContain("camera=()");
    expect(h["x-frame-options"], path).toBe("DENY");
    expect(h["x-content-type-options"], path).toBe("nosniff");
  }
});

test("no screen reports a CSP violation", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (m) => {
    // WebKit also logs that a report-only policy without report-to "will have no effect": a notice about the policy
    // itself (report-only by design, next.config.ts), not a violation by the page.
    if (/Content Security Policy|Content-Security-Policy/i.test(m.text()) && !/delivered in report-only mode/i.test(m.text())) violations.push(m.text());
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __csp: string[] }).__csp ??= [];
      (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  for (const path of SCREENS) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    const seen = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
    violations.push(...seen.map((v) => `${path}: ${v}`));
  }
  expect(violations).toEqual([]);
});
