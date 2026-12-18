/**
 * scripts/jetson-heartbeat-push.ts
 * Direct Jetson -> Neon PostgreSQL Heartbeat Pusher
 *
 * Runs every 2 minutes via user cron on `jetson-orin` (`deploy/jetson/install-heartbeat-cron.sh`).
 * Reads `http://127.0.0.1:3003/api/zodiac?summary=1` and upserts `ZodiacLatestSnapshot` (`id = 'latest'`)
 * directly into Neon PostgreSQL when (and only when) the local bridge reports `live_hardware` provenance.
 * This decouples out-of-band cloud liveness detection from Vercel HTTP relay availability.
 */

import {
  disconnectWatchdogDb,
  pushJetsonHeartbeatToNeon,
} from '../dist/sdn/jetson-cloud-watchdog.js';

const DEFAULT_LOCAL_BRIDGE_URL = 'http://127.0.0.1:3003';

async function main(): Promise<void> {
  const bridgeUrl = (process.env['JETSON_HEARTBEAT_BRIDGE_URL'] ?? DEFAULT_LOCAL_BRIDGE_URL).trim();
  try {
    const res = await pushJetsonHeartbeatToNeon({ bridgeUrl });
    if (!res.pushed) {
      process.stderr.write(
        `${new Date().toISOString()} [jetson-heartbeat] skipped (${res.reason})\n`
      );
      process.exitCode = 2;
      return;
    }
    process.stdout.write(
      `${new Date().toISOString()} [jetson-heartbeat] ok bytes=${res.bytes} ts=${res.timestampMs}\n`
    );
  } finally {
    await disconnectWatchdogDb();
  }
}

main().catch((err: unknown) => {
  process.stderr.write(
    `${new Date().toISOString()} [jetson-heartbeat] FATAL: ${err instanceof Error ? err.message : String(err)}\n`
  );
  process.exit(1);
});
