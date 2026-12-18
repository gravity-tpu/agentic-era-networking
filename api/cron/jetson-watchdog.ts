/**
 * api/cron/jetson-watchdog.ts
 * Vercel Serverless Function — Out-of-Band Jetson Liveness Watchdog Endpoint
 *
 * Allows any external 15-minute HTTP scheduler (or operator health check) to run the
 * exact same Neon -> ntfy dead-man's-switch check on Vercel Serverless without sharing
 * fate with home lab power or workstation sleep.
 *
 * Invariants Enforced:
 * - Fail-Closed Auth (Invariant 3): Requires `Authorization: Bearer <CRON_SECRET>`.
 * - Secret Hygiene (Invariant 6): Never echoes ntfy topic URLs in responses or logs.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  parseJetsonWatchdogConfig,
  queryLatestSnapshotObservation,
  resolveWatchdogNtfyConfig,
  runJetsonWatchdogCheck,
} from '../../src/sdn/jetson-cloud-watchdog.js';
import { redactedTarget, sendNtfy } from '../../src/sdn/ntfy.js';

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader('Content-Type', 'application/json');

  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    res.statusCode = 405;
    res.end(
      JSON.stringify({
        error: `Method Not Allowed: ${req.method ?? 'UNKNOWN'}. Invariant: Fail-Closed Default Drop.`,
      })
    );
    return;
  }

  const cronSecret = process.env['CRON_SECRET'];
  const authHeader = req.headers['authorization'];
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    res.statusCode = 401;
    res.end(
      JSON.stringify({
        error: 'Unauthorized: Missing or invalid Bearer CRON_SECRET token. Invariant: Fail-Closed Default Drop.',
      })
    );
    return;
  }

  try {
    const cfg = parseJetsonWatchdogConfig(process.env);
    const nc = resolveWatchdogNtfyConfig(process.env);
    const targetHost = redactedTarget(nc);

    const decision = await runJetsonWatchdogCheck({
      cfg,
      nowMs: Date.now(),
      dryRun: false,
      queryLatest: () => queryLatestSnapshotObservation(process.env),
      send: (m) => sendNtfy(nc, m),
      log: (line) => console.log(`[api/cron/jetson-watchdog] ${line} (target=${targetHost})`),
    });

    res.statusCode = 200;
    res.end(
      JSON.stringify({
        status: decision.status,
        reason: decision.reason,
        ageMs: decision.ageMs,
        lastSeenIso: decision.lastSeenIso,
        notified: decision.shouldNotify,
        ntfyHost: targetHost,
        checkedAt: new Date().toISOString(),
      })
    );
  } catch (err: unknown) {
    res.statusCode = 500;
    res.end(
      JSON.stringify({
        error: `Jetson watchdog check failed: ${err instanceof Error ? err.message : String(err)}`,
      })
    );
  }
}
