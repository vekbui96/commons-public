import { BlockList, isIP } from "node:net";

/** Decides whether a TCP peer is a reverse proxy whose X-Forwarded-For may be believed. */
export type TrustProxy = (peer: string | undefined) => boolean;

/** `::ffff:1.2.3.4` (an IPv4 peer on a dual-stack socket) as plain `1.2.3.4`. */
function unmap(addr: string): string {
  return addr.startsWith("::ffff:") && isIP(addr.slice(7)) === 4 ? addr.slice(7) : addr;
}

export function isLoopback(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = unmap(addr);
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

/**
 * GATEWAY_TRUSTED_PROXIES: comma-separated `loopback`, IP addresses and CIDR ranges.
 * Unset or empty means `loopback`, today's behaviour (tailscaled's Funnel proxy is a loopback
 * peer). Behind Caddy in Docker it names Caddy's address on the `edge` network. An entry that
 * isn't one of those three forms stops the start, so a typo can't silently trust nobody.
 */
export function parseTrustedProxies(value: string | undefined): TrustProxy {
  const spec = value?.trim() || "loopback";
  const list = new BlockList();
  let loopback = false;
  for (const raw of spec.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === "loopback") {
      loopback = true;
      continue;
    }
    const parts = entry.split("/");
    const addr = parts[0] ?? "";
    const family = isIP(addr);
    const bits = parts[1];
    const max = family === 4 ? 32 : 128;
    if (
      family === 0 ||
      parts.length > 2 ||
      (bits !== undefined && !/^\d{1,3}$/.test(bits)) ||
      Number(bits) > max
    ) {
      throw new Error(`GATEWAY_TRUSTED_PROXIES: "${entry}" is not loopback, an IP address or a CIDR range`);
    }
    const type = family === 4 ? "ipv4" : "ipv6";
    if (bits === undefined) list.addAddress(addr, type);
    else list.addSubnet(addr, Number(bits), type);
  }
  return (peer) => {
    if (!peer) return false;
    if (loopback && isLoopback(peer)) return true;
    const a = unmap(peer);
    const family = isIP(a);
    return family !== 0 && list.check(a, family === 4 ? "ipv4" : "ipv6");
  };
}
