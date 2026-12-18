/**
 * scripts/jetson-cloud-watchdog.ts
 * Out-of-Band Cloud CLI Runner for Jetson Liveness Watchdog
 *
 * Usage:
 *   node --experimental-strip-types scripts/jetson-cloud-watchdog.ts           # probe Neon; push urgent ntfy alert ONLY if Jetson is DOWN
 *   node --experimental-strip-types scripts/jetson-cloud-watchdog.ts --once    # dry-run probe; print redacted JSON status without sending
 *   node --experimental-strip-types scripts/jetson-cloud-watchdog.ts --test    # send one test notification to ntfy and exit
 *
 * Secret hygiene (Invariant 6 / src/sdn/ntfy.ts):
 * The ntfy URL contains the secret topic path and is NEVER echoed to stdout, stderr, or CI logs;
 * only `redactedTarget` (the host name, e.g. `ntfy.sh`) is ever logged.
 */

import {
  disconnectWatchdogDb,
  parseJetsonWatchdogConfig,
  queryLatestSnapshotObservation,
  resolveWatchdogNtfyConfig,
  runJetsonWatchdogCheck,
} from '../dist/sdn/jetson-cloud-watchdog.js';
import { redactedTarget, sendNtfy } from '../dist/sdn/ntfy.js';

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const isDryRun = args.has('--once') || args.has('--dry-run');
  const isTestPush = args.has('--test');
  const cfg = parseJetsonWatchdogConfig(process.env);
  const log = (line: string): void => {
    process.stdout.write(`${new Date().toISOString()} ${line}\n`);
  };

  try {
    if (isTestPush) {
      const nc = resolveWatchdogNtfyConfig(process.env);
      await sendNtfy(nc, {
        id: 0,
        kind: 'started',
        title: 'Zodiac cloud Jetson watchdog: test',
        body: 'Out-of-band cloud watchdog is connected to your ntfy topic. It probes Neon every 15 min and yells only when jetson-orin stops reporting.',
        priority: 'default',
        tags: ['satellite', 'white_check_mark'],
      });
      log(`jetson-watchdog: test notification sent to ${redactedTarget(nc)}`);
      return;
    }

    if (isDryRun) {
      const decision = await runJetsonWatchdogCheck({
        cfg,
        nowMs: Date.now(),
        dryRun: true,
        queryLatest: () => queryLatestSnapshotObservation(process.env),
        send: async () => undefined,
        log,
      });
      process.stdout.write(
        JSON.stringify({
          status: decision.status,
          reason: decision.reason,
          ageMs: decision.ageMs,
          lastSeenIso: decision.lastSeenIso,
          wouldNotify: decision.shouldNotify,
        }) + '\n'
      );
      return;
    }

    const nc = resolveWatchdogNtfyConfig(process.env);
    await runJetsonWatchdogCheck({
      cfg,
      nowMs: Date.now(),
      dryRun: false,
      queryLatest: () => queryLatestSnapshotObservation(process.env),
      send: (m) => sendNtfy(nc, m),
      log: (s) => log(`${s} (target=${redactedTarget(nc)})`),
    });
  } finally {
    await disconnectWatchdogDb();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(
    `[jetson-watchdog] FATAL: ${err instanceof Error ? err.message : String(err)}\n`
  );
  process.exit(1);
});
