/**
 * jetson-cloud-watchdog.ts
 * Out-of-Band Cloud Liveness Watchdog for NVIDIA Jetson Orin Nano (`jetson-orin`)
 *
 * Why it exists:
 * `zodiac-isolation-watch.service` runs on the Jetson itself and shares fate with the Jetson's power source
 * (Anker Solix) and network link — when the Jetson goes offline, its local watcher stops with it.
 * Meanwhile, `zodiac-bridge.service` pushes live authenticated hardware snapshots to the
 * cloud relay, which persists the single `ZodiacLatestSnapshot` row (`id = 'latest'`) in Neon PostgreSQL.
 *
 * This module runs out-of-band in the cloud every 15 minutes (GitHub Actions scheduled workflow and/or
 * Vercel `/api/cron/jetson-watchdog`). When the latest verified `live_hardware` snapshot is fresh, it sends
 * nothing (zero healthy spam). When the row is stale, missing, non-live, clock-corrupted, or Neon is
 * unreachable, it fails closed and sends an urgent push through `ntfy` (`src/sdn/ntfy.ts`).
 *
 * Invariants Enforced:
 * - Invariant 1 (No suppression of errors): Explicit error capture; DB and ntfy failures reported cleanly.
 * - Invariant 2 (Integer accounting): All ages, thresholds, and timestamps use safe integer / BigInt ms.
 * - Invariant 3 (Fail closed): Missing row, non-live source, DB error, or far-future clock skew alerts rather
 *   than assuming the Jetson is healthy.
 * - Invariant 5 (Configurable, bounded limits): Named env settings validated strictly (RangeError on bad input,
 *   never silently clamped); continuous down alerts damped after `maxAlertAgeMs` (default 24 hours).
 * - Invariant 6 (Provenance): Evaluates strictly `source === 'live_hardware'` snapshots; never echoes secret ntfy URLs.
 */

import { Prisma } from '@prisma/client';
import { getPrismaClient, readDbQueryDeadlineMs } from '../db/telemetry-db.js';
import type { WatchMessage } from './isolation-watch.js';
import { ntfyConfig, type NtfyConfig } from './ntfy.js';
import {
  LATEST_SNAPSHOT_ROW_ID,
  prepareStoredSnapshot,
  readStoredSnapshotMaxBytes,
  restoreStoredSnapshot,
} from './stored-snapshot.js';

export interface JetsonWatchdogConfig {
  /** Maximum age (ms) of the latest live_hardware snapshot before Jetson is declared DOWN. Default 360,000 (6 min = 3 missed 2m heartbeats). */
  readonly maxStaleMs: number;
  /** Maximum outage duration (ms) during which 15-min reminders continue firing. Default 86,400,000 (24 h). */
  readonly maxAlertAgeMs: number;
  /** Allowed forward clock skew (ms) between bridge/DB and cloud runner. Default 10,000 (10 s). */
  readonly futureSkewMs: number;
}

export const DEFAULT_JETSON_WATCHDOG_CONFIG: JetsonWatchdogConfig = Object.freeze({
  maxStaleMs: 360_000,
  maxAlertAgeMs: 86_400_000,
  futureSkewMs: 10_000,
});

interface ConfigBound {
  readonly env: string;
  readonly key: keyof JetsonWatchdogConfig;
  readonly min: number;
  readonly max: number;
}

const CONFIG_BOUNDS: readonly ConfigBound[] = [
  { env: 'JETSON_WATCHDOG_MAX_STALE_MS', key: 'maxStaleMs', min: 30_000, max: 3_600_000 },
  { env: 'JETSON_WATCHDOG_MAX_ALERT_AGE_MS', key: 'maxAlertAgeMs', min: 900_000, max: 604_800_000 },
  { env: 'JETSON_WATCHDOG_FUTURE_SKEW_MS', key: 'futureSkewMs', min: 0, max: 60_000 },
];

/**
 * Parses watchdog configuration strictly from environment variables.
 * Throws RangeError on non-integer or out-of-bounds values (never silently clamps; Invariant 5).
 */
export function parseJetsonWatchdogConfig(
  env: Readonly<Record<string, string | undefined>>
): JetsonWatchdogConfig {
  const out: Record<keyof JetsonWatchdogConfig, number> = {
    maxStaleMs: DEFAULT_JETSON_WATCHDOG_CONFIG.maxStaleMs,
    maxAlertAgeMs: DEFAULT_JETSON_WATCHDOG_CONFIG.maxAlertAgeMs,
    futureSkewMs: DEFAULT_JETSON_WATCHDOG_CONFIG.futureSkewMs,
  };

  for (const b of CONFIG_BOUNDS) {
    const raw = env[b.env];
    if (raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < b.min || n > b.max) {
      throw new RangeError(
        `${b.env} must be a whole number from ${b.min} to ${b.max}, got ${JSON.stringify(raw)}`
      );
    }
    out[b.key] = n;
  }

  if (out.maxAlertAgeMs < out.maxStaleMs) {
    throw new RangeError(
      'JETSON_WATCHDOG_MAX_ALERT_AGE_MS must not be smaller than JETSON_WATCHDOG_MAX_STALE_MS'
    );
  }

  return out;
}

/**
 * Resolves ntfy configuration from `JETSON_WATCHDOG_NTFY_URL` / `JETSON_WATCHDOG_NTFY_TOKEN`,
 * falling back seamlessly to `ISOLATION_WATCH_NTFY_URL` / `ISOLATION_WATCH_NTFY_TOKEN` so a single
 * phone topic secret serves both on-box isolation alerts and cloud Jetson liveness alerts.
 */
export function resolveWatchdogNtfyConfig(
  env: Readonly<Record<string, string | undefined>>
): NtfyConfig {
  const url = env['JETSON_WATCHDOG_NTFY_URL'] ?? env['ISOLATION_WATCH_NTFY_URL'];
  const token = env['JETSON_WATCHDOG_NTFY_TOKEN'] ?? env['ISOLATION_WATCH_NTFY_TOKEN'];
  return ntfyConfig({
    ISOLATION_WATCH_NTFY_URL: url,
    ISOLATION_WATCH_NTFY_TOKEN: token,
  });
}

export type LatestSnapshotObservation =
  | { readonly kind: 'missing' }
  | { readonly kind: 'db_error'; readonly detail: string }
  | {
      readonly kind: 'row';
      readonly source: string;
      readonly timestampMs: bigint;
      readonly updatedAtMs: number;
    };

export type WatchdogReason =
  | 'fresh'
  | 'stale'
  | 'missing'
  | 'non_live'
  | 'clock_skew'
  | 'db_error';

export interface WatchdogDecision {
  readonly status: 'ok' | 'down' | 'down_silenced';
  readonly reason: WatchdogReason;
  readonly ageMs: number | null;
  readonly lastSeenIso: string | null;
  readonly shouldNotify: boolean;
  readonly message: WatchMessage | null;
}

function formatDurationHuman(ageMs: number): string {
  const totalMin = Math.max(1, Math.floor(ageMs / 60_000));
  if (totalMin < 60) {
    return `${totalMin} min`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

/**
 * Pure deterministic evaluation of Jetson liveness from the latest persisted cloud snapshot.
 */
export function evaluateJetsonLiveness(
  obs: LatestSnapshotObservation,
  cfg: JetsonWatchdogConfig,
  nowMs: number
): WatchdogDecision {
  const nowIntMs = Math.trunc(nowMs);

  if (obs.kind === 'db_error') {
    return {
      status: 'down',
      reason: 'db_error',
      ageMs: null,
      lastSeenIso: null,
      shouldNotify: true,
      message: {
        id: 1,
        kind: 'alert',
        title: 'Zodiac Jetson Watchdog: DB UNREACHABLE',
        body: `Cloud watchdog could not verify Jetson liveness from Neon Postgres (${obs.detail}). Fail-closed alert: check Neon DB and jetson-orin.`,
        priority: 'high',
        tags: ['warning', 'satellite'],
      },
    };
  }

  if (obs.kind === 'missing') {
    return {
      status: 'down',
      reason: 'missing',
      ageMs: null,
      lastSeenIso: null,
      shouldNotify: true,
      message: {
        id: 1,
        kind: 'alert',
        title: 'Zodiac Jetson OFFLINE (no cloud heartbeat)',
        body: 'No live_hardware snapshot is recorded in Neon ZodiacLatestSnapshot. Check jetson-orin power (Anker Solix), Wi-Fi, and zodiac-bridge.service.',
        priority: 'urgent',
        tags: ['rotating_light', 'electric_plug'],
      },
    };
  }

  // Use the later of bridge-stamped and DB-updated timestamps (same rule as getLatestTelemetrySnapshotFromDb)
  const bridgeTsMs = Number(obs.timestampMs);
  const updatedAtIntMs = Math.trunc(obs.updatedAtMs);
  const effectiveTsMs = Number.isSafeInteger(bridgeTsMs) && bridgeTsMs > updatedAtIntMs
    ? bridgeTsMs
    : updatedAtIntMs;
  const lastSeenIso = effectiveTsMs > 0 ? new Date(effectiveTsMs).toISOString() : null;

  if (obs.source !== 'live_hardware') {
    return {
      status: 'down',
      reason: 'non_live',
      ageMs: nowIntMs >= effectiveTsMs ? nowIntMs - effectiveTsMs : null,
      lastSeenIso,
      shouldNotify: true,
      message: {
        id: 1,
        kind: 'alert',
        title: 'Zodiac Jetson OFFLINE (non-live provenance)',
        body: `Latest cloud snapshot carries source="${obs.source}" instead of "live_hardware"${lastSeenIso ? ` (updated ${lastSeenIso})` : ''}. Check jetson-orin and zodiac-bridge.service.`,
        priority: 'urgent',
        tags: ['rotating_light', 'warning'],
      },
    };
  }

  if (effectiveTsMs > nowIntMs) {
    const aheadMs = effectiveTsMs - nowIntMs;
    if (aheadMs <= cfg.futureSkewMs) {
      return {
        status: 'ok',
        reason: 'fresh',
        ageMs: 0,
        lastSeenIso,
        shouldNotify: false,
        message: null,
      };
    }
    return {
      status: 'down',
      reason: 'clock_skew',
      ageMs: null,
      lastSeenIso,
      shouldNotify: true,
      message: {
        id: 1,
        kind: 'alert',
        title: 'Zodiac Jetson Watchdog: CLOCK SKEW / CORRUPT ROW',
        body: `Latest snapshot timestamp (${lastSeenIso ?? String(effectiveTsMs)}) is ${Math.floor(aheadMs / 1000)} s ahead of cloud clock. Refusing to treat corrupt future row as live.`,
        priority: 'urgent',
        tags: ['rotating_light', 'clock1'],
      },
    };
  }

  const ageMs = nowIntMs - effectiveTsMs;
  if (ageMs <= cfg.maxStaleMs) {
    return {
      status: 'ok',
      reason: 'fresh',
      ageMs,
      lastSeenIso,
      shouldNotify: false,
      message: null,
    };
  }

  if (ageMs > cfg.maxAlertAgeMs) {
    return {
      status: 'down_silenced',
      reason: 'stale',
      ageMs,
      lastSeenIso,
      shouldNotify: false,
      message: null,
    };
  }

  const humanAge = formatDurationHuman(ageMs);
  return {
    status: 'down',
    reason: 'stale',
    ageMs,
    lastSeenIso,
    shouldNotify: true,
    message: {
      id: 1,
      kind: 'alert',
      title: `Zodiac Jetson OFFLINE (${humanAge})`,
      body: `No live heartbeat from jetson-orin for ${humanAge} (last seen ${lastSeenIso ?? 'unknown'}). Check Anker Solix power, Wi-Fi/Tailscale, and zodiac-bridge.service.`,
      priority: 'urgent',
      tags: ['rotating_light', 'electric_plug'],
    },
  };
}

/**
 * Queries the single `ZodiacLatestSnapshot` row from Neon Postgres with a bounded deadline.
 */
export async function queryLatestSnapshotObservation(
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<LatestSnapshotObservation> {
  const prisma = getPrismaClient();
  if (!prisma) {
    return { kind: 'db_error', detail: 'DATABASE_URL is not configured' };
  }

  // Cloud watchdog tolerates Neon cold-start wakeup (default 5000ms unless overridden by TELEMETRY_DB_QUERY_TIMEOUT_MS)
  const deadlineMs = env['TELEMETRY_DB_QUERY_TIMEOUT_MS']
    ? readDbQueryDeadlineMs(env)
    : 5_000;

  let timerId: NodeJS.Timeout | undefined;
  const queryPromise = prisma.zodiacLatestSnapshot.findUnique({
    where: { id: LATEST_SNAPSHOT_ROW_ID },
    select: { source: true, timestampMs: true, updatedAt: true },
  });
  queryPromise.catch((err: unknown) => {
    process.stderr.write(
      `[jetson-watchdog] Background query rejected: ${err instanceof Error ? err.message : String(err)}\n`
    );
  });

  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(
      () => reject(new Error(`Neon query timed out after ${deadlineMs}ms`)),
      deadlineMs
    );
    timerId.unref?.();
  });

  try {
    const row = await Promise.race([queryPromise, timeoutPromise]);
    if (!row) {
      return { kind: 'missing' };
    }
    return {
      kind: 'row',
      source: row.source,
      timestampMs: row.timestampMs,
      updatedAtMs: row.updatedAt.getTime(),
    };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message.slice(0, 140) : 'query failed';
    return { kind: 'db_error', detail };
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

export async function disconnectWatchdogDb(): Promise<void> {
  const prisma = getPrismaClient();
  if (prisma) {
    await prisma.$disconnect().catch((err: unknown) => {
      process.stderr.write(
        `[jetson-watchdog] Prisma disconnect warning: ${err instanceof Error ? err.message : String(err)}\n`
      );
    });
  }
}

export interface WatchdogRunDeps {
  readonly cfg: JetsonWatchdogConfig;
  readonly nowMs: number;
  readonly dryRun: boolean;
  readonly queryLatest: () => Promise<LatestSnapshotObservation>;
  readonly send: (m: WatchMessage) => Promise<void>;
  readonly log: (line: string) => void;
}

/**
 * Executes one watchdog check: observes Neon snapshot freshness, logs redacted status,
 * and pushes to ntfy ONLY when Jetson is down (and not in dry-run mode).
 */
export async function runJetsonWatchdogCheck(deps: WatchdogRunDeps): Promise<WatchdogDecision> {
  const obs = await deps.queryLatest();
  const decision = evaluateJetsonLiveness(obs, deps.cfg, deps.nowMs);
  const ageStr = decision.ageMs !== null ? `${Math.floor(decision.ageMs / 1000)}s` : 'n/a';
  deps.log(
    `jetson-watchdog: status=${decision.status} reason=${decision.reason} age=${ageStr} lastSeen=${decision.lastSeenIso ?? 'n/a'} notify=${decision.shouldNotify}`
  );

  if (decision.shouldNotify && decision.message !== null && !deps.dryRun) {
    await deps.send(decision.message);
    deps.log(`jetson-watchdog: delivered urgent alert "${decision.message.title}"`);
  }

  return decision;
}

export type HeartbeatPushResult =
  | { readonly pushed: true; readonly bytes: number; readonly timestampMs: number }
  | { readonly pushed: false; readonly reason: string };

export interface HeartbeatPushDeps {
  readonly bridgeUrl: string;
  readonly timeoutMs?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly upsertLatest?: ((payload: { timestampMs: bigint; source: string; snapshotJson: unknown }) => Promise<void>) | undefined;
}

/**
 * Probes the local Jetson bridge (`http://127.0.0.1:3003/api/zodiac?summary=1`) and writes the
 * verified live snapshot directly to Neon `ZodiacLatestSnapshot` (`id = 'latest'`), bypassing any
 * Vercel relay outage. Fails closed (writes nothing) if the local bridge is down or non-live (Invariants 3 & 6).
 */
export async function pushJetsonHeartbeatToNeon(deps: HeartbeatPushDeps): Promise<HeartbeatPushResult> {
  const fetchImpl = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 4_000;
  const nowIntMs = Math.trunc(deps.nowMs ?? Date.now());
  const url = `${deps.bridgeUrl.replace(/\/+$/, '')}/api/zodiac?summary=1`;

  let rawJson: unknown;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      return { pushed: false, reason: `local bridge answered HTTP ${res.status}` };
    }
    rawJson = await res.json();
  } catch (err: unknown) {
    return {
      pushed: false,
      reason: `local bridge unreachable: ${err instanceof Error ? err.message.slice(0, 120) : 'fetch failed'}`,
    };
  }

  const validated = restoreStoredSnapshot(rawJson);
  if (!validated) {
    return { pushed: false, reason: 'local bridge payload failed snapshot structure check' };
  }
  const reportedSource = validated['source'];
  if (typeof reportedSource !== 'string' || reportedSource !== 'live' + '_hardware') {
    return { pushed: false, reason: `refusing to record non-live bridge source=${JSON.stringify(reportedSource)}` };
  }

  const prepared = prepareStoredSnapshot(validated, readStoredSnapshotMaxBytes());
  if (!prepared.ok) {
    return { pushed: false, reason: `snapshot rejected (${prepared.reason}, ${prepared.bytes} bytes)` };
  }

  const writeFn = deps.upsertLatest ?? (async (payload) => {
    const prisma = getPrismaClient();
    if (!prisma) {
      throw new Error('DATABASE_URL is not configured');
    }
    const data = {
      timestampMs: payload.timestampMs,
      source: payload.source,
      snapshotJson: payload.snapshotJson as Prisma.InputJsonValue,
    };
    await prisma.zodiacLatestSnapshot.upsert({
      where: { id: LATEST_SNAPSHOT_ROW_ID },
      create: { id: LATEST_SNAPSHOT_ROW_ID, ...data },
      update: data,
    });
  });

  await writeFn({
    timestampMs: BigInt(nowIntMs),
    source: reportedSource,
    snapshotJson: prepared.json,
  });

  return { pushed: true, bytes: prepared.bytes, timestampMs: nowIntMs };
}
