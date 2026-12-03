import { describe, expect, it } from 'vitest';
import { HttpError, PoliteHttp } from '../../src/discovery/http.ts';

/** A fake clock: sleep() advances time instead of waiting. */
function harness(responses: Array<() => Response>) {
  let clock = 0;
  const calls: Array<{ url: string; at: number; ua: string | null }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), at: clock, ua: new Headers(init?.headers).get('user-agent') });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return next();
  }) as typeof fetch;
  const http = new PoliteHttp({
    userAgent: 'test-bot/1.0',
    minIntervalMs: 1000,
    fetchImpl,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return { http, calls };
}

const ok = (body: unknown = {}) => () => new Response(JSON.stringify(body), { status: 200 });

describe('PoliteHttp', () => {
  it('stops asking a rate-limited group for the rest of the run once its retries are used up', async () => {
    const limited = () => new Response('slow down', { status: 429 });
    const { http, calls } = harness([limited, limited, limited, limited, limited, ok()]);
    await expect(http.json('https://capitalone.wd12.myworkdayjobs.com/a')).rejects.toThrow(/HTTP 429/);
    expect(calls).toHaveLength(5); // first try + 4 retries
    // Another tenant behind the same Workday edge: fails fast, no request sent.
    await expect(http.json('https://fmr.wd1.myworkdayjobs.com/b')).rejects.toThrow(/rate-limited earlier in this run/);
    expect(calls).toHaveLength(5);
    expect(http.rateLimitedGroups()).toEqual(['myworkdayjobs.com']);
    // Other hosts are unaffected.
    await http.json('https://boards-api.greenhouse.io/v1/boards/x/jobs');
    expect(calls).toHaveLength(6);
  });

  it('spaces requests to the same host and sends an honest User-Agent', async () => {
    const { http, calls } = harness([ok(), ok(), ok()]);
    await http.json('https://a.example/1');
    await http.json('https://a.example/2');
    await http.json('https://b.example/1');
    expect(calls.map((c) => c.at)).toEqual([0, 1000, 1000]);
    expect(calls[0]?.ua).toBe('test-bot/1.0');
  });

  it('rate-limits all Workday tenants as one host, 3s apart', async () => {
    const { http, calls } = harness([ok(), ok()]);
    await http.json('https://capitalone.wd12.myworkdayjobs.com/x');
    await http.json('https://fmr.wd1.myworkdayjobs.com/y');
    expect(calls[1]!.at - calls[0]!.at).toBe(3000);
    expect(http.bucketFor('toyota.wd503.myworkdayjobs.com')).toEqual({ key: 'myworkdayjobs.com', intervalMs: 3000 });
  });

  it('retries a 429, honoring Retry-After', async () => {
    const { http, calls } = harness([
      () => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } }),
      ok({ fine: true }),
    ]);
    await expect(http.json('https://a.example/x')).resolves.toEqual({ fine: true });
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(7000);
  });

  it('does not retry a 404 and drops HTML bodies from the error message', async () => {
    const { http, calls } = harness([() => new Response('<!DOCTYPE html><html>nope</html>', { status: 404 })]);
    const err = await http.json('https://a.example/missing').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(404);
    expect((err as HttpError).message).toBe('HTTP 404 for https://a.example/missing');
    expect(calls).toHaveLength(1);
  });

  it('never puts API keys from the URL into error messages', async () => {
    const { http } = harness([() => new Response('{"error":"Invalid API key"}', { status: 401 })]);
    const err = (await http.json('https://serpapi.com/search.json?q=QA&api_key=SECRET123&token=T0K').catch((e: unknown) => e)) as Error;
    expect(err.message).not.toMatch(/SECRET123|T0K/);
    expect(err.message).toContain('api_key=REDACTED');
    expect((err as HttpError).url).not.toContain('SECRET123');
  });

  it('gives up after the retry budget on repeated 503s', async () => {
    const fail = () => new Response('down', { status: 503 });
    const { http, calls } = harness([fail, fail, fail, fail, fail]);
    await expect(http.json('https://a.example/x')).rejects.toBeInstanceOf(HttpError);
    expect(calls).toHaveLength(5); // first try + 4 retries
  });

  it('retries a network failure (Wi-Fi blip) and then succeeds', async () => {
    const down = () => {
      throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    };
    const { http, calls } = harness([down, down, ok({ jobs: [] })]);
    await expect(http.json('https://boards-api.greenhouse.io/v1/boards/acme/jobs')).resolves.toEqual({ jobs: [] });
    expect(calls).toHaveLength(3);
  });

  it('names the cause when the network stays down, then fails fast for the rest of the outage', async () => {
    const down = () => {
      throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    };
    const { http, calls } = harness([down, down, down, down, down, down, ok()]);
    await expect(http.json('https://boards-api.greenhouse.io/v1/boards/a/jobs')).rejects.toThrow('fetch failed (ENOTFOUND)');
    expect(calls).toHaveLength(5);
    await expect(http.json('https://api.ashbyhq.com/b')).rejects.toThrow(/ENOTFOUND/);
    expect(calls).toHaveLength(6); // one try, no retries while offline
    await http.json('https://api.lever.co/c'); // back online
    expect(calls).toHaveLength(7);
  });
});
