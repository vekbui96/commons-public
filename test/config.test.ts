import { describe, expect, it } from "vitest";
import { loadConfig, parseAllowedOrigins, PAGES_ORIGIN } from "../src/config";
import { parseTrustedProxies } from "../src/proxy";
import { clientIp } from "../src/server";

describe("loadConfig", () => {
  it("defaults keep the Windows service as it is: loopback bind, loopback proxy", () => {
    const c = loadConfig({});
    expect(c.host).toBe("127.0.0.1");
    expect(c.port).toBe(8792);
    expect(c.trustProxy("127.0.0.1")).toBe(true);
    expect(c.trustProxy("172.30.0.10")).toBe(false);
  });

  it("refuses a non-loopback host outside a container", () => {
    expect(() => loadConfig({ GATEWAY_HOST: "0.0.0.0" })).toThrow(/loopback/);
    expect(() => loadConfig({ GATEWAY_HOST: "0.0.0.0", GATEWAY_TRUSTED_PROXIES: "10.0.0.1" })).toThrow(
      /loopback/,
    );
  });

  it("in a container: any IP to bind, but trusted proxies must be named", () => {
    expect(() => loadConfig({ GATEWAY_CONTAINER: "1", GATEWAY_HOST: "0.0.0.0" })).toThrow(
      /GATEWAY_TRUSTED_PROXIES/,
    );
    expect(() =>
      loadConfig({ GATEWAY_CONTAINER: "1", GATEWAY_HOST: "edge", GATEWAY_TRUSTED_PROXIES: "loopback" }),
    ).toThrow(/IP address/);
    const c = loadConfig({
      GATEWAY_CONTAINER: "1",
      GATEWAY_HOST: "0.0.0.0",
      GATEWAY_TRUSTED_PROXIES: "loopback,172.30.0.10",
    });
    expect(c.host).toBe("0.0.0.0");
    expect(c.trustProxy("172.30.0.10")).toBe(true);
    expect(c.trustProxy("172.30.0.11")).toBe(false);
  });
});

describe("parseTrustedProxies", () => {
  it("unset or empty is loopback only", () => {
    for (const v of [undefined, "", "  "]) {
      const t = parseTrustedProxies(v);
      expect(t("127.0.0.1")).toBe(true);
      expect(t("::1")).toBe(true);
      expect(t("::ffff:127.0.0.1")).toBe(true);
      expect(t("10.0.0.1")).toBe(false);
      expect(t(undefined)).toBe(false);
    }
  });

  it("takes IPs and CIDR ranges, v4 and v6, and drops loopback unless named", () => {
    const t = parseTrustedProxies("172.30.0.0/24, 2001:db8::1");
    expect(t("172.30.0.10")).toBe(true);
    expect(t("::ffff:172.30.0.10")).toBe(true);
    expect(t("172.30.1.10")).toBe(false);
    expect(t("2001:db8::1")).toBe(true);
    expect(t("2001:db8::2")).toBe(false);
    expect(t("127.0.0.1")).toBe(false);
  });

  it("stops the start on anything else", () => {
    for (const v of ["caddy", "172.30.0.0/33", "172.30.0.0/", "1.2.3.4/8/1", "2001:db8::/129", "*"]) {
      expect(() => parseTrustedProxies(v)).toThrow(/GATEWAY_TRUSTED_PROXIES/);
    }
  });
});

describe("clientIp with a configured proxy", () => {
  const caddy = parseTrustedProxies("loopback,172.30.0.10");
  it("believes X-Forwarded-For from Caddy's address only", () => {
    expect(clientIp("172.30.0.10", "203.0.113.9", caddy)).toBe("203.0.113.9");
    expect(clientIp("127.0.0.1", "203.0.113.9", caddy)).toBe("203.0.113.9");
    // Another container on the edge network can't pick its own rate-limit bucket.
    expect(clientIp("172.30.0.11", "203.0.113.9", caddy)).toBe("172.30.0.11");
    // Default (no third argument) is unchanged: loopback only.
    expect(clientIp("172.30.0.10", "203.0.113.9")).toBe("172.30.0.10");
  });
});

describe("GATEWAY_ALLOWED_ORIGINS", () => {
  it("defaults to the Pages origin only", () => {
    expect(loadConfig({}).allowedOrigins).toEqual([PAGES_ORIGIN]);
    expect(parseAllowedOrigins("  ")).toEqual([PAGES_ORIGIN]);
  });

  it("adds exact https origins and always keeps the Pages origin", () => {
    expect(parseAllowedOrigins("https://commons.example.com")).toEqual([
      PAGES_ORIGIN,
      "https://commons.example.com",
    ]);
    expect(
      parseAllowedOrigins(`${PAGES_ORIGIN}, https://commons.example.com ,https://commons.example.com`),
    ).toEqual([PAGES_ORIGIN, "https://commons.example.com"]);
    expect(parseAllowedOrigins("https://commons.example.com:8443")).toContain(
      "https://commons.example.com:8443",
    );
  });

  it("refuses anything that is not an exact https origin", () => {
    for (const bad of [
      "http://commons.example.com",
      "https://commons.example.com/",
      "https://commons.example.com/commons",
      "https://*.example.com",
      "*",
      "commons.example.com",
      "https://Commons.Example.com",
    ]) {
      expect(() => parseAllowedOrigins(bad), bad).toThrow(/GATEWAY_ALLOWED_ORIGINS/);
    }
  });
});
