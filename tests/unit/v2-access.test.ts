import { describe, expect, it } from "vitest";
import { parseUserList, resolveChatEngine, resolveV2Mode, type V2AccessAccount } from "@/lib/assistant/v2/access";
import { isV2Enabled } from "@/lib/assistant/v2/config";

const reviewer = (username: string): V2AccessAccount => ({ username, role: "reviewer" });
const admin: V2AccessAccount = { username: "sparko-admin", role: "admin" };
const PROD = { NODE_ENV: "production" };
const DEV = { NODE_ENV: "development" };

describe("resolveV2Mode", () => {
  it("defaults to off in production, ignoring the old dev flag", () => {
    expect(resolveV2Mode(PROD)).toBe("off");
    expect(resolveV2Mode({ ...PROD, CHAT_V2_ENABLED: "1" })).toBe("off");
    expect(resolveV2Mode({})).toBe("off");
  });

  it("keeps CHAT_V2_ENABLED=1 working in development as 'all'", () => {
    expect(resolveV2Mode({ ...DEV, CHAT_V2_ENABLED: "1" })).toBe("all");
    expect(resolveV2Mode({ NODE_ENV: "test", CHAT_V2_ENABLED: "1" })).toBe("all");
    expect(resolveV2Mode({ ...DEV, CHAT_V2_ENABLED: "true" })).toBe("off");
    expect(resolveV2Mode(DEV)).toBe("off");
  });

  it("reads CHAT_V2_MODE case-insensitively and lets it override the dev flag", () => {
    for (const m of ["off", "internal", "allowlist", "all"] as const) {
      expect(resolveV2Mode({ ...PROD, CHAT_V2_MODE: m })).toBe(m);
      expect(resolveV2Mode({ ...PROD, CHAT_V2_MODE: ` ${m.toUpperCase()} ` })).toBe(m);
    }
    expect(resolveV2Mode({ ...DEV, CHAT_V2_ENABLED: "1", CHAT_V2_MODE: "off" })).toBe("off");
    expect(resolveV2Mode({ ...DEV, CHAT_V2_ENABLED: "1", CHAT_V2_MODE: "internal" })).toBe("internal");
  });

  it("fails closed on unknown values", () => {
    expect(resolveV2Mode({ ...PROD, CHAT_V2_MODE: "yes" })).toBe("off");
    expect(resolveV2Mode({ ...DEV, CHAT_V2_ENABLED: "1", CHAT_V2_MODE: "everyone" })).toBe("off");
  });

  it("isV2Enabled is true exactly when the mode is not off", () => {
    expect(isV2Enabled(PROD)).toBe(false);
    expect(isV2Enabled({ ...PROD, CHAT_V2_MODE: "internal" })).toBe(true);
    expect(isV2Enabled({ ...DEV, CHAT_V2_ENABLED: "1" })).toBe(true);
    expect(isV2Enabled({ ...PROD, CHAT_V2_MODE: "off" })).toBe(false);
  });
});

describe("parseUserList", () => {
  it("splits on commas, semicolons and whitespace and folds like sign-in", () => {
    expect([...parseUserList(" Ana, ŠPELA;  Žiga\njože ,, ")]).toEqual(["ana", "spela", "ziga", "joze"]);
    expect(parseUserList(undefined).size).toBe(0);
    expect(parseUserList("").size).toBe(0);
  });
});

describe("resolveChatEngine", () => {
  it("unauthenticated is always v1, in every mode", () => {
    for (const m of ["off", "internal", "allowlist", "all"]) {
      const env = { ...PROD, CHAT_V2_MODE: m, CHAT_V2_INTERNAL: "ana", CHAT_V2_ALLOWLIST: "ana" };
      expect(resolveChatEngine(null, env)).toBe("v1");
      expect(resolveChatEngine(undefined, env)).toBe("v1");
    }
  });

  it("off: nobody, admins included", () => {
    const env = { ...PROD, CHAT_V2_MODE: "off", CHAT_V2_INTERNAL: "ana", CHAT_V2_ALLOWLIST: "ana" };
    expect(resolveChatEngine(admin, env)).toBe("v1");
    expect(resolveChatEngine(reviewer("ana"), env)).toBe("v1");
  });

  it("production default (unset) is v1 for everyone", () => {
    expect(resolveChatEngine(admin, PROD)).toBe("v1");
    expect(resolveChatEngine(admin, { ...PROD, CHAT_V2_ENABLED: "1" })).toBe("v1");
    expect(resolveChatEngine(reviewer("ana"), { ...PROD, CHAT_V2_INTERNAL: "ana" })).toBe("v1");
  });

  it("internal: admins plus CHAT_V2_INTERNAL, matched with username folding", () => {
    const env = { ...PROD, CHAT_V2_MODE: "internal", CHAT_V2_INTERNAL: "Špela, tester", CHAT_V2_ALLOWLIST: "ana" };
    expect(resolveChatEngine(admin, env)).toBe("v2");
    expect(resolveChatEngine(reviewer("spela"), env)).toBe("v2");
    expect(resolveChatEngine(reviewer("  ŠPELA "), env)).toBe("v2");
    expect(resolveChatEngine(reviewer("Tester"), env)).toBe("v2");
    expect(resolveChatEngine(reviewer("ana"), env)).toBe("v1");
    expect(resolveChatEngine(reviewer("spel"), env)).toBe("v1");
    expect(resolveChatEngine(reviewer(""), env)).toBe("v1");
  });

  it("internal with an empty list still admits admins only", () => {
    const env = { ...PROD, CHAT_V2_MODE: "internal" };
    expect(resolveChatEngine(admin, env)).toBe("v2");
    expect(resolveChatEngine(reviewer("ana"), env)).toBe("v1");
  });

  it("allowlist: internal plus CHAT_V2_ALLOWLIST", () => {
    const env = { ...PROD, CHAT_V2_MODE: "allowlist", CHAT_V2_INTERNAL: "tester", CHAT_V2_ALLOWLIST: "Ana,Žiga" };
    expect(resolveChatEngine(admin, env)).toBe("v2");
    expect(resolveChatEngine(reviewer("tester"), env)).toBe("v2");
    expect(resolveChatEngine(reviewer("ANA"), env)).toBe("v2");
    expect(resolveChatEngine(reviewer("ziga"), env)).toBe("v2");
    expect(resolveChatEngine(reviewer("mojca"), env)).toBe("v1");
  });

  it("all: every authenticated account", () => {
    const env = { ...PROD, CHAT_V2_MODE: "all" };
    expect(resolveChatEngine(reviewer("anyone"), env)).toBe("v2");
    expect(resolveChatEngine(admin, env)).toBe("v2");
  });

  it("role must be exactly admin (no case games, no other roles)", () => {
    const env = { ...PROD, CHAT_V2_MODE: "internal" };
    expect(resolveChatEngine({ username: "x", role: "Admin" }, env)).toBe("v1");
    expect(resolveChatEngine({ username: "x", role: "owner" }, env)).toBe("v1");
  });
});
