const SECRET_PARAMS = /^(api[_-]?key|key|token|access[_-]?token|auth|secret|password|signature)$/i;

/** Replaces secret query-parameter values so URLs are safe to log or store. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const name of [...u.searchParams.keys()]) {
      if (SECRET_PARAMS.test(name)) u.searchParams.set(name, 'REDACTED');
    }
    return u.toString();
  } catch {
    return url.replace(/([?&](?:api[_-]?key|key|token|access[_-]?token)=)[^&#]*/gi, '$1REDACTED');
  }
}

export class HttpError extends Error {
  override name = 'HttpError';
  readonly status: number;
  /** Redacted: safe to log and persist. */
  readonly url: string;
  constructor(status: number, url: string, body: string) {
    const safeUrl = redactUrl(url);
    const detail = body && !body.trimStart().startsWith('<') ? `: ${body.slice(0, 200)}` : '';
    super(`HTTP ${status} for ${safeUrl}${detail}`);
    this.status = status;
    this.url = safeUrl;
  }
}

/**
 * Hosts sharing one backend are rate-limited as one: every *.myworkdayjobs.com
 * career site sits behind the same Workday edge, which 429s bursts across tenants.
 */
export interface RateLimitGroup {
  hostSuffix: string;
  minIntervalMs: number;
}

export const DEFAULT_RATE_LIMIT_GROUPS: RateLimitGroup[] = [
  { hostSuffix: 'myworkdayjobs.com', minIntervalMs: 3000 },
  { hostSuffix: 'myworkdaysite.com', minIntervalMs: 3000 },
];

export interface PoliteHttpOptions {
  userAgent: string;
  /** Minimum gap between two requests to the same host. */
  minIntervalMs: number;
  groups?: RateLimitGroup[];
  timeoutMs?: number;
  retries?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** "fetch failed" says nothing; its cause (ENOTFOUND, ECONNRESET, a timeout) says what went wrong. */
export function networkErrorText(err: unknown): string {
  const e = err as { message?: string; name?: string; cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError') return 'request timed out';
  const cause = e?.cause?.code ?? e?.cause?.message;
  return cause ? `${e?.message ?? 'network error'} (${cause})` : (e?.message ?? String(err));
}

/**
 * fetch() wrapper that is polite to job boards: one request at a time per host
 * with a minimum gap, an honest User-Agent, a timeout, and bounded retries that
 * honor Retry-After on 429/5xx.
 */
export class PoliteHttp {
  private readonly opts: Required<PoliteHttpOptions>;
  private readonly nextSlotByHost = new Map<string, number>();
  /** Buckets still answering 429 after every retry. Left alone for the rest of this run. */
  private readonly rateLimited = new Set<string>();
  requestCount = 0;
  private offline = false;

  constructor(opts: PoliteHttpOptions) {
    this.opts = {
      timeoutMs: 20_000,
      retries: 4,
      groups: DEFAULT_RATE_LIMIT_GROUPS,
      fetchImpl: globalThis.fetch.bind(globalThis),
      sleep: realSleep,
      now: Date.now,
      ...opts,
    };
  }

  /** The rate-limit bucket for a host and its minimum gap. */
  bucketFor(host: string): { key: string; intervalMs: number } {
    const group = this.opts.groups.find((g) => host === g.hostSuffix || host.endsWith(`.${g.hostSuffix}`));
    return group
      ? { key: group.hostSuffix, intervalMs: group.minIntervalMs }
      : { key: host, intervalMs: this.opts.minIntervalMs };
  }

  private async waitForSlot(host: string): Promise<void> {
    const { key, intervalMs } = this.bucketFor(host);
    const now = this.opts.now();
    const slot = Math.max(now, this.nextSlotByHost.get(key) ?? 0);
    this.nextSlotByHost.set(key, slot + intervalMs);
    if (slot > now) await this.opts.sleep(slot - now);
  }

  rateLimitedGroups(): string[] {
    return [...this.rateLimited];
  }

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const host = new URL(url).host;
    const bucket = this.bucketFor(host).key;
    // Circuit breaker: a site that is still rate-limiting us after every retry won't recover in minutes,
    // and asking again (e.g. the next Workday tenant on the same edge) only burns time and its patience.
    if (this.rateLimited.has(bucket)) throw new HttpError(429, url, `skipped: ${bucket} rate-limited earlier in this run`);
    let attempt = 0;
    for (;;) {
      await this.waitForSlot(host);
      this.requestCount++;
      let res: Response;
      try {
        res = await this.opts.fetchImpl(url, {
          ...init,
          headers: { 'User-Agent': this.opts.userAgent, Accept: 'application/json', ...init.headers },
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      } catch (err) {
        // Network-level failure (Wi-Fi drop, DNS, reset, timeout): one blip used to fail every board in a run.
        // Retried with the same backoff as a 5xx; the last failure names its cause.
        // After one request has used up its retries, the network is likely down: later requests try once each,
        // so a dead connection can't stretch a run by minutes per board.
        if (attempt >= (this.offline ? 0 : this.opts.retries)) {
          this.offline = true;
          throw new Error(networkErrorText(err), { cause: err });
        }
        attempt++;
        await this.opts.sleep(Math.min(5000 * 2 ** attempt, 60_000));
        continue;
      }
      this.offline = false;
      const retryable = res.status === 429 || res.status >= 500;
      if (res.ok || !retryable || attempt >= this.opts.retries) {
        if (res.status === 429) this.rateLimited.add(bucket);
        if (!res.ok) throw new HttpError(res.status, url, await res.text().catch(() => ''));
        return res;
      }
      attempt++;
      const retryAfter = Number(res.headers.get('retry-after'));
      // 10s, 20s, 40s, 60s unless the server says otherwise.
      const backoff = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5000 * 2 ** attempt;
      await this.opts.sleep(Math.min(backoff, 60_000));
    }
  }

  async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const res = await this.request(url, init);
    return (await res.json()) as T;
  }

  async postJson<T>(url: string, body: unknown): Promise<T> {
    return this.json<T>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
}
