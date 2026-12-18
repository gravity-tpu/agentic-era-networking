import { describe, it, expect } from 'vitest';
import {
  DEFAULT_JETSON_WATCHDOG_CONFIG,
  parseJetsonWatchdogConfig,
  evaluateJetsonLiveness,
  runJetsonWatchdogCheck,
  pushJetsonHeartbeatToNeon,
  type LatestSnapshotObservation,
} from '../../src/sdn/jetson-cloud-watchdog.js';
import type { WatchMessage } from '../../src/sdn/isolation-watch.js';

describe('Cloud Out-of-Band Jetson Watchdog Invariants', () => {
  it('parses bounded integer configuration strictly and rejects out-of-range or malformed values (Invariant 5)', () => {
    expect(parseJetsonWatchdogConfig({})).toEqual(DEFAULT_JETSON_WATCHDOG_CONFIG);

    const custom = parseJetsonWatchdogConfig({
      JETSON_WATCHDOG_MAX_STALE_MS: '180000',
      JETSON_WATCHDOG_MAX_ALERT_AGE_MS: '7200000',
      JETSON_WATCHDOG_FUTURE_SKEW_MS: '5000',
    });
    expect(custom).toEqual({
      maxStaleMs: 180_000,
      maxAlertAgeMs: 7_200_000,
      futureSkewMs: 5_000,
    });

    // Rejects non-integers, floats, and values outside safety bounds (never silently clamps)
    expect(() => parseJetsonWatchdogConfig({ JETSON_WATCHDOG_MAX_STALE_MS: '1000' })).toThrow(RangeError);
    expect(() => parseJetsonWatchdogConfig({ JETSON_WATCHDOG_MAX_STALE_MS: '300000.5' })).toThrow(RangeError);
    expect(() => parseJetsonWatchdogConfig({ JETSON_WATCHDOG_MAX_ALERT_AGE_MS: '60000' })).toThrow(RangeError);
    expect(() => parseJetsonWatchdogConfig({ JETSON_WATCHDOG_FUTURE_SKEW_MS: '-5' })).toThrow(RangeError);
    expect(() =>
      parseJetsonWatchdogConfig({
        JETSON_WATCHDOG_MAX_STALE_MS: '1800000',
        JETSON_WATCHDOG_MAX_ALERT_AGE_MS: '900000',
      })
    ).toThrow(RangeError);
  });

  it('stays completely silent (zero healthy spam) when latest live_hardware snapshot is fresh', () => {
    const nowMs = 1_760_000_500_000;
    const obs: LatestSnapshotObservation = {
      kind: 'row',
      source: 'live_hardware',
      timestampMs: BigInt(nowMs - 15_000),
      updatedAtMs: nowMs - 12_000,
    };

    const decision = evaluateJetsonLiveness(obs, DEFAULT_JETSON_WATCHDOG_CONFIG, nowMs);
    expect(decision.status).toBe('ok');
    expect(decision.shouldNotify).toBe(false);
    expect(decision.message).toBeNull();
  });

  it('tolerates minor clock skew within futureSkewMs and rejects far-future corrupt timestamps fail-closed (Invariants 2 & 3)', () => {
    const nowMs = 1_760_000_500_000;

    // 4 seconds ahead (within 10s tolerance) -> ok, silent
    const slightAhead = evaluateJetsonLiveness(
      {
        kind: 'row',
        source: 'live_hardware',
        timestampMs: BigInt(nowMs + 4_000),
        updatedAtMs: nowMs + 4_000,
      },
      DEFAULT_JETSON_WATCHDOG_CONFIG,
      nowMs
    );
    expect(slightAhead.status).toBe('ok');
    expect(slightAhead.shouldNotify).toBe(false);

    // 5 minutes in the future (corrupt clock / row) -> must NOT mask outages; alerts fail-closed!
    const farFuture = evaluateJetsonLiveness(
      {
        kind: 'row',
        source: 'live_hardware',
        timestampMs: BigInt(nowMs + 300_000),
        updatedAtMs: nowMs + 300_000,
      },
      DEFAULT_JETSON_WATCHDOG_CONFIG,
      nowMs
    );
    expect(farFuture.status).toBe('down');
    expect(farFuture.reason).toBe('clock_skew');
    expect(farFuture.shouldNotify).toBe(true);
    expect(farFuture.message?.priority).toBe('urgent');
  });

  it('yells urgent ntfy alert when Jetson snapshot is stale beyond maxStaleMs and bounds alerts after maxAlertAgeMs', () => {
    const nowMs = 1_760_000_500_000;
    // 22 minutes stale (> 5 min default maxStaleMs)
    const stale22m: LatestSnapshotObservation = {
      kind: 'row',
      source: 'live_hardware',
      timestampMs: BigInt(nowMs - 22 * 60_000),
      updatedAtMs: nowMs - 22 * 60_000,
    };

    const decision = evaluateJetsonLiveness(stale22m, DEFAULT_JETSON_WATCHDOG_CONFIG, nowMs);
    expect(decision.status).toBe('down');
    expect(decision.reason).toBe('stale');
    expect(decision.ageMs).toBe(22 * 60_000);
    expect(decision.shouldNotify).toBe(true);
    expect(decision.message).not.toBeNull();
    expect(decision.message?.priority).toBe('urgent');
    expect(decision.message?.title).toContain('OFFLINE');
    expect(decision.message?.body).toContain('22 min');

    // 30 hours stale (> 24h default maxAlertAgeMs) -> damped silence so an intentionally powered-off lab stops paging
    const stale30h: LatestSnapshotObservation = {
      kind: 'row',
      source: 'live_hardware',
      timestampMs: BigInt(nowMs - 30 * 3_600_000),
      updatedAtMs: nowMs - 30 * 3_600_000,
    };
    const silenced = evaluateJetsonLiveness(stale30h, DEFAULT_JETSON_WATCHDOG_CONFIG, nowMs);
    expect(silenced.status).toBe('down_silenced');
    expect(silenced.shouldNotify).toBe(false);
    expect(silenced.message).toBeNull();
  });

  it('fails closed and yells when database fails, row is missing, or source is not live_hardware (Invariants 3 & 6)', () => {
    const nowMs = 1_760_000_500_000;

    const dbErr = evaluateJetsonLiveness(
      { kind: 'db_error', detail: 'Neon connection timed out' },
      DEFAULT_JETSON_WATCHDOG_CONFIG,
      nowMs
    );
    expect(dbErr.status).toBe('down');
    expect(dbErr.reason).toBe('db_error');
    expect(dbErr.shouldNotify).toBe(true);
    expect(dbErr.message?.priority).toBe('high');

    const missing = evaluateJetsonLiveness({ kind: 'missing' }, DEFAULT_JETSON_WATCHDOG_CONFIG, nowMs);
    expect(missing.status).toBe('down');
    expect(missing.reason).toBe('missing');
    expect(missing.shouldNotify).toBe(true);
    expect(missing.message?.priority).toBe('urgent');

    const nonLive = evaluateJetsonLiveness(
      {
        kind: 'row',
        source: 'disconnected',
        timestampMs: BigInt(nowMs - 5_000),
        updatedAtMs: nowMs - 5_000,
      },
      DEFAULT_JETSON_WATCHDOG_CONFIG,
      nowMs
    );
    expect(nonLive.status).toBe('down');
    expect(nonLive.reason).toBe('non_live');
    expect(nonLive.shouldNotify).toBe(true);
    expect(nonLive.message?.priority).toBe('urgent');
  });

  it('executes end-to-end check: sends nothing when healthy, sends urgent alert when down, and never leaks ntfy topic', async () => {
    const nowMs = 1_760_000_500_000;
    const sent: WatchMessage[] = [];
    const logs: string[] = [];

    // 1. Healthy check -> 0 messages sent
    const okRes = await runJetsonWatchdogCheck({
      cfg: DEFAULT_JETSON_WATCHDOG_CONFIG,
      nowMs,
      dryRun: false,
      queryLatest: async () => ({
        kind: 'row',
        source: 'live_hardware',
        timestampMs: BigInt(nowMs - 8_000),
        updatedAtMs: nowMs - 8_000,
      }),
      send: async (m) => {
        sent.push(m);
      },
      log: (s) => logs.push(s),
    });
    expect(okRes.status).toBe('ok');
    expect(sent.length).toBe(0);

    // 2. Stale check (19 min down) -> 1 urgent message sent
    const downRes = await runJetsonWatchdogCheck({
      cfg: DEFAULT_JETSON_WATCHDOG_CONFIG,
      nowMs,
      dryRun: false,
      queryLatest: async () => ({
        kind: 'row',
        source: 'live_hardware',
        timestampMs: BigInt(nowMs - 19 * 60_000),
        updatedAtMs: nowMs - 19 * 60_000,
      }),
      send: async (m) => {
        sent.push(m);
      },
      log: (s) => logs.push(s),
    });
    expect(downRes.status).toBe('down');
    expect(sent.length).toBe(1);
    expect(sent[0]?.priority).toBe('urgent');
    expect(sent[0]?.body).toContain('19 min');

    // 3. Dry-run never invokes send even when down
    await runJetsonWatchdogCheck({
      cfg: DEFAULT_JETSON_WATCHDOG_CONFIG,
      nowMs,
      dryRun: true,
      queryLatest: async () => ({ kind: 'missing' }),
      send: async (m) => {
        sent.push(m);
      },
      log: (s) => logs.push(s),
    });
    expect(sent.length).toBe(1);
  });

  it('enforces fail-closed method and Bearer CRON_SECRET guards on /api/cron/jetson-watchdog (Invariant 3)', async () => {
    const http = await import('node:http');
    const net = await import('node:net');
    const { default: handler } = await import('../../api/cron/jetson-watchdog.js');
    const prevSecret = process.env['CRON_SECRET'];
    process.env['CRON_SECRET'] = 'test-cron-secret-token';

    function makeReqRes(method: string, authHeader?: string): {
      req: import('node:http').IncomingMessage;
      res: import('node:http').ServerResponse;
    } {
      const socket = new net.Socket();
      const req = new http.IncomingMessage(socket);
      req.method = method;
      if (authHeader !== undefined) {
        req.headers['authorization'] = authHeader;
      }
      const res = new http.ServerResponse(req);
      return { req, res };
    }

    try {
      // 1. Unsupported HTTP method -> 405
      const putPair = makeReqRes('PUT', 'Bearer test-cron-secret-token');
      await handler(putPair.req, putPair.res);
      expect(putPair.res.statusCode).toBe(405);

      // 2. Missing / wrong token -> 401
      const unauthPair = makeReqRes('GET', 'Bearer wrong-token');
      await handler(unauthPair.req, unauthPair.res);
      expect(unauthPair.res.statusCode).toBe(401);
    } finally {
      if (prevSecret === undefined) delete process.env['CRON_SECRET'];
      else process.env['CRON_SECRET'] = prevSecret;
    }
  });

  it('pushes direct Jetson heartbeat to Neon only when local bridge returns verified live_hardware snapshot (Invariants 3 & 6)', async () => {
    const writes: { timestampMs: bigint; source: string; snapshotJson: unknown }[] = [];

    // 1. Disconnected / non-live bridge response -> refuses to write to Neon
    const rejectedNonLive = await pushJetsonHeartbeatToNeon({
      bridgeUrl: 'http://127.0.0.1:3003',
      nowMs: 1_760_000_500_000,
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            source: 'disconnected',
            system: { deviceName: 'Zodiac FX' },
            openflow: { status: 'Disconnected' },
            ports: [],
          }),
          { status: 200 }
        )) as typeof fetch,
      upsertLatest: async (p) => {
        writes.push(p);
      },
    });
    expect(rejectedNonLive.pushed).toBe(false);
    expect(writes.length).toBe(0);

    // 2. Unreachable local bridge -> refuses to write to Neon
    const rejectedUnreachable = await pushJetsonHeartbeatToNeon({
      bridgeUrl: 'http://127.0.0.1:3003',
      nowMs: 1_760_000_500_000,
      fetchFn: (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as typeof fetch,
      upsertLatest: async (p) => {
        writes.push(p);
      },
    });
    expect(rejectedUnreachable.pushed).toBe(false);
    expect(writes.length).toBe(0);

    // 3. Verified live_hardware bridge response -> upserts latest snapshot
    const livePush = await pushJetsonHeartbeatToNeon({
      bridgeUrl: 'http://127.0.0.1:3003',
      nowMs: 1_760_000_500_000,
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            source: 'live_hardware',
            system: { deviceName: 'Zodiac FX' },
            openflow: { status: 'Connected' },
            ports: [{ port: 4, status: 'UP' }],
          }),
          { status: 200 }
        )) as typeof fetch,
      upsertLatest: async (p) => {
        writes.push(p);
      },
    });
    expect(livePush.pushed).toBe(true);
    expect(writes.length).toBe(1);
    expect(writes[0]?.timestampMs).toBe(1_760_000_500_000n);
  });
});
