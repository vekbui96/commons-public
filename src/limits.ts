/**
 * In-memory rate limits (contract: "Limits"). Fixed windows, bounded maps that are
 * swept as they go, an injectable clock. Per process; a restart forgets them.
 */

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;

export interface Verdict {
  ok: boolean;
  /** Seconds until the window resets (only meaningful when !ok). */
  retryAfter: number;
}

/** Counts hits per key in fixed windows of `windowMs`; over `limit` is refused. */
export class WindowCounter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private sweptAt = 0;

  constructor(
    private readonly windowMs: number,
    private readonly limit: number,
  ) {}

  get size(): number {
    return this.windows.size;
  }

  private current(key: string, now: number) {
    this.sweep(now);
    let w = this.windows.get(key);
    if (!w || now - w.start >= this.windowMs) {
      w = { start: now, count: 0 };
      this.windows.set(key, w);
    }
    return w;
  }

  private retry(w: { start: number }, now: number): number {
    return Math.max(1, Math.ceil((w.start + this.windowMs - now) / 1000));
  }

  /** Counts one hit and says whether it is within the limit. */
  hit(key: string, now: number): Verdict {
    const w = this.current(key, now);
    w.count += 1;
    return { ok: w.count <= this.limit, retryAfter: this.retry(w, now) };
  }

  /** Whether one more hit would still be allowed, without counting it. */
  peek(key: string, now: number): Verdict {
    const w = this.windows.get(key);
    if (!w || now - w.start >= this.windowMs) return { ok: true, retryAfter: 0 };
    return { ok: w.count < this.limit, retryAfter: this.retry(w, now) };
  }

  count(key: string, now: number): number {
    const w = this.windows.get(key);
    return w && now - w.start < this.windowMs ? w.count : 0;
  }

  sweep(now: number, force = false): void {
    if (!force && now - this.sweptAt < this.windowMs) return;
    this.sweptAt = now;
    for (const [k, w] of this.windows) if (now - w.start >= this.windowMs) this.windows.delete(k);
  }
}

/** Expiring flags/values keyed by string, bounded: when full, the oldest entries go first. */
export class ExpiringMap<V> {
  private readonly items = new Map<string, { until: number; value: V }>();

  constructor(private readonly maxEntries: number) {}

  get(key: string, now: number): V | undefined {
    const item = this.items.get(key);
    if (!item) return undefined;
    if (item.until <= now) {
      this.items.delete(key);
      return undefined;
    }
    return item.value;
  }

  until(key: string, now: number): number | undefined {
    const item = this.items.get(key);
    return item && item.until > now ? item.until : undefined;
  }

  set(key: string, value: V, until: number): void {
    this.items.delete(key);
    this.items.set(key, { until, value });
    while (this.items.size > this.maxEntries) {
      const oldest = this.items.keys().next().value as string;
      this.items.delete(oldest);
    }
  }

  get size(): number {
    return this.items.size;
  }
}

export interface LimitsConfig {
  perIpPerMinute: number;
  unavailablePerIpPerMinute: number;
  lockoutMs: number;
  runsPerTagPerHour: number;
  logWindowMs: number;
  dailyCountCap: number;
  globalPerMinute: number;
  maxTrackedIps: number;
}

export const DEFAULT_LIMITS: LimitsConfig = {
  perIpPerMinute: 30,
  unavailablePerIpPerMinute: 10,
  lockoutMs: 10 * MINUTE,
  runsPerTagPerHour: 30,
  logWindowMs: MINUTE,
  dailyCountCap: 500,
  globalPerMinute: 300,
  maxTrackedIps: 10_000,
};

export class Limits {
  readonly global: WindowCounter;
  readonly perIp: WindowCounter;
  readonly unavailable: WindowCounter;
  readonly lockouts: ExpiringMap<true>;
  readonly runsPerTag: WindowCounter;
  /** tag|ip -> last counted log tap. */
  readonly logSeen: ExpiringMap<true>;
  /** tag|UTC day -> counts that day. */
  private readonly daily = new Map<string, number>();

  constructor(readonly cfg: LimitsConfig = DEFAULT_LIMITS) {
    this.global = new WindowCounter(MINUTE, cfg.globalPerMinute);
    this.perIp = new WindowCounter(MINUTE, cfg.perIpPerMinute);
    this.unavailable = new WindowCounter(MINUTE, cfg.unavailablePerIpPerMinute);
    this.lockouts = new ExpiringMap(cfg.maxTrackedIps);
    this.runsPerTag = new WindowCounter(HOUR, cfg.runsPerTagPerHour);
    this.logSeen = new ExpiringMap(cfg.maxTrackedIps * 2);
  }

  /** Too many distinct IPs tracked at once: treat the gateway as busy. */
  overloaded(now: number): boolean {
    if (this.perIp.size <= this.cfg.maxTrackedIps) return false;
    this.perIp.sweep(now, true);
    return this.perIp.size > this.cfg.maxTrackedIps;
  }

  /** Records a tag_unavailable answer; locks the IP out after too many in a minute. */
  noteUnavailable(ip: string, now: number): void {
    if (!this.unavailable.hit(ip, now).ok) this.lockouts.set(ip, true, now + this.cfg.lockoutMs);
  }

  lockedFor(ip: string, now: number): number | null {
    const until = this.lockouts.until(ip, now);
    return until === undefined ? null : Math.max(1, Math.ceil((until - now) / 1000));
  }

  /** Decides whether a log tap counts: `counted`, `deduped` (same tag + IP within the window) or `capped`. */
  logTap(tagId: string, ip: string, now: number): "counted" | "deduped" | "capped" {
    const seenKey = `${tagId}|${ip}`;
    if (this.logSeen.get(seenKey, now)) return "deduped";
    const day = new Date(now).toISOString().slice(0, 10);
    const dayKey = `${tagId}|${day}`;
    const used = this.daily.get(dayKey) ?? 0;
    if (used >= this.cfg.dailyCountCap) return "capped";
    this.daily.set(dayKey, used + 1);
    this.logSeen.set(seenKey, true, now + this.cfg.logWindowMs);
    if (this.daily.size > 5000) {
      for (const k of this.daily.keys()) if (!k.endsWith(`|${day}`)) this.daily.delete(k);
    }
    return "counted";
  }
}
