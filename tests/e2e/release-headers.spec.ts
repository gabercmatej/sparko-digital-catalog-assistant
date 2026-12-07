import { expect, test } from "@playwright/test";

/**
 * S7 R4 #10: security headers on every response, and no screen violates the (report-only) CSP. A violation would show
 * as a console message and a `securitypolicyviolation` event; zero of both is the evidence for enforcing the policy.
 */
const SCREENS = ["/domov", "/letak", "/moj-katalog"];

test("security headers: report-only CSP, HSTS, Permissions-Policy, frame and sniff guards", async ({ request }) => {
  for (const path of ["/prijava", "/domov"]) {
    const res = await request.get(path, { maxRedirects: 0 });
    const h = res.headers();
    expect(h["content-security-policy-report-only"], path).toContain("default-src 'self'");
    expect(h["content-security-policy-report-only"], path).toContain("frame-ancestors 'none'");
    expect(h["content-security-policy-report-only"], path).not.toContain("unsafe-eval");
    expect(h["strict-transport-security"], path).toMatch(/max-age=\d{7,}/);
    expect(h["permissions-policy"], path).toContain("camera=()");
    expect(h["x-frame-options"], path).toBe("DENY");
    expect(h["x-content-type-options"], path).toBe("nosniff");
  }
});

test("no screen reports a CSP violation", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Content-Security-Policy/i.test(m.text())) violations.push(m.text());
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
