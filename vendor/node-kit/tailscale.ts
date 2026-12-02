/**
 * Windows runtime pieces for the owner checks, from commons-api src/core/tailscale.ts and the hub action
 * server: who owns this node, its tailnet IPs and DNS name, and whether a TCP peer is the Tailscale service.
 * Production only; tests inject their own values into OwnerConfig.
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Socket } from "node:net";
import type { PeerCheck, PeerVerdict } from "./owner.ts";

export const TAILSCALE_EXE = "C:\\Program Files\\Tailscale\\tailscale.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const NETSTAT = "C:\\Windows\\System32\\netstat.exe";

export type Runner = (
  file: string,
  args: string[],
  timeout?: number,
) => Promise<{ code: number; stdout: string }>;

export const runFile: Runner = (file, args, timeout = 20000) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      resolve({ code: err ? 1 : 0, stdout: String(stdout ?? "") });
    });
  });

export interface TailscaleIdentity {
  ownerLogin: string;
  selfIps: string[];
  /** This node's MagicDNS name without the trailing dot, when tailscale reports one. */
  dnsName?: string;
}

interface StatusJson {
  Self?: { UserID?: number; TailscaleIPs?: string[]; Tags?: string[]; DNSName?: string };
  User?: Record<string, { LoginName?: string }>;
}

/** Parses `tailscale status --json`: the login that owns this node and its tailnet IPs. A tagged node has no owner. */
export function parseStatus(text: string): TailscaleIdentity | null {
  let status: StatusJson;
  try {
    status = JSON.parse(text) as StatusJson;
  } catch {
    return null;
  }
  const self = status.Self ?? {};
  if (Array.isArray(self.Tags) && self.Tags.length) return null;
  const login = status.User?.[String(self.UserID)]?.LoginName;
  if (!login) return null;
  const dnsName = typeof self.DNSName === "string" && self.DNSName ? self.DNSName.replace(/\.$/, "") : "";
  return { ownerLogin: login, selfIps: self.TailscaleIPs ?? [], ...(dnsName ? { dnsName } : {}) };
}

export async function readTailscaleIdentity(run: Runner = runFile): Promise<TailscaleIdentity | null> {
  const r = await run(TAILSCALE_EXE, ["status", "--json"]);
  return r.code === 0 ? parseStatus(r.stdout) : null;
}

/** The last identity read, cached next to the service's data (never in a repo). */
export function readIdentityCache(file: string): TailscaleIdentity | null {
  try {
    const c = JSON.parse(readFileSync(file, "utf8")) as Partial<TailscaleIdentity>;
    if (!c.ownerLogin) return null;
    return {
      ownerLogin: c.ownerLogin,
      selfIps: c.selfIps ?? [],
      ...(typeof c.dnsName === "string" && c.dnsName ? { dnsName: c.dnsName } : {}),
    };
  } catch {
    return null;
  }
}

export function writeIdentityCache(file: string, id: TailscaleIdentity, writer: string): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const note = `written by ${writer} at start from tailscale status --json; fallback only`;
    writeFileSync(file, JSON.stringify({ ...id, loadedAt: new Date().toISOString(), note }, null, 2));
  } catch {
    // informational cache only
  }
}

/** Parses `netstat -ano -p TCP` for the pid owning the client end of 127.0.0.1:<remotePort> -> 127.0.0.1:<localPort>. */
export function peerPidFromNetstat(stdout: string, remotePort: number, localPort: number): number | null {
  const rx = new RegExp(
    `^\\s*TCP\\s+127\\.0\\.0\\.1:${remotePort}\\s+127\\.0\\.0\\.1:${localPort}\\s+\\S+\\s+(\\d+)\\s*$`,
    "m",
  );
  const m = rx.exec(stdout);
  return m ? parseInt(m[1]!, 10) : null;
}

/**
 * Trusted peers: the Tailscale service process and its direct children (tailscaled's /subproc does the
 * proxying). A local process that dials 127.0.0.1 with a forged identity header fails this check.
 * Verdicts are cached per socket; the trusted pid set is reloaded at most every 30 s on a miss.
 */
export function makePeerCheck(
  localPort: number,
  log: (msg: string) => void = () => {},
  run: Runner = runFile,
): PeerCheck {
  let trusted = new Set<number>();
  let loadedAt = 0;
  const verdicts = new WeakMap<Socket, Promise<PeerVerdict>>();

  async function loadTrusted() {
    const cmd =
      "$s=(Get-CimInstance Win32_Service -Filter \"Name='Tailscale'\").ProcessId; if($s){$c=@(Get-CimInstance Win32_Process -Filter \"ParentProcessId=$s\" | ForEach-Object ProcessId); (@($s)+$c) -join ','}";
    const r = await run(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", cmd]);
    const ids = r.stdout
      .trim()
      .split(",")
      .map((x) => parseInt(x, 10))
      .filter((x) => x > 0);
    if (ids.length) {
      trusted = new Set(ids);
      loadedAt = Date.now();
      log(`trusted tailscale pids: ${ids.join(",")}`);
    } else {
      log("could not read the Tailscale service pid");
    }
  }

  async function peerPid(socket: Socket): Promise<number | null> {
    const r = await run(NETSTAT, ["-ano", "-p", "TCP"], 15000);
    return peerPidFromNetstat(r.stdout, socket.remotePort ?? -1, localPort);
  }

  return (socket) => {
    let verdict = verdicts.get(socket);
    if (!verdict) {
      verdict = (async (): Promise<PeerVerdict> => {
        const addr = String(socket.remoteAddress ?? "");
        if (addr !== "127.0.0.1" && addr !== "::ffff:127.0.0.1") return { ok: false, why: "not loopback" };
        const pid = await peerPid(socket);
        if (!pid) return { ok: false, why: "peer process not found" };
        if (!trusted.has(pid) && Date.now() - loadedAt > 30000) await loadTrusted();
        return trusted.has(pid) ? { ok: true } : { ok: false, why: `peer pid ${pid} is not tailscaled` };
      })();
      verdicts.set(socket, verdict);
    }
    return verdict;
  };
}
