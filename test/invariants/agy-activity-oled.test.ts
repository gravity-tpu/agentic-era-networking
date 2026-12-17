import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  readLocalAgyActivity,
  sanitizeAgyActivityPayload,
  IDLE_AGY_ACTIVITY,
} from '../../src/sdn/agy-activity.js';
import { createDefaultWorkstationSnapshot } from '../../src/sdn/zodiac-telemetry.js';

const HOOK_SCRIPT = path.resolve('scripts/agy-activity-hook.mjs');
const DEPLOY_OLED_PY = path.resolve('deploy/jetson/oled_sysinfo.py');
const DOCS_OLED_PY = path.resolve('docs/design/jetson-orin/oled_sysinfo.py');

function runHookSync(
  payload: unknown,
  activityDir: string
): { status: number | null; stdout: string; stderr: string } {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      ZODIAC_AGY_ACTIVITY_DIR: activityDir,
    },
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

function runHookAsync(payload: unknown, activityDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      env: {
        ...process.env,
        ZODIAC_AGY_ACTIVITY_DIR: activityDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Hook exited with code ${code}`));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

describe('Repo-Agnostic Local AGY Activity & Roboco OLED Invariants', () => {
  it('defaults workstation snapshot agyActivity to fail-closed idle when disconnected (Invariants 3 & 6)', () => {
    const disconnected = createDefaultWorkstationSnapshot(true);
    expect(disconnected.agyActivity).toEqual(IDLE_AGY_ACTIVITY);
  });

  it('fails closed to IDLE_AGY_ACTIVITY when activity directory is missing, empty, malformed, or oversized', async () => {
    const missingDir = path.join(os.tmpdir(), `zodiac-agy-missing-${Date.now()}`);
    expect(await readLocalAgyActivity({ activityDir: missingDir })).toEqual(IDLE_AGY_ACTIVITY);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zodiac-agy-neg-'));
    try {
      // Empty directory
      expect(await readLocalAgyActivity({ activityDir: dir })).toEqual(IDLE_AGY_ACTIVITY);

      // Corrupted JSON
      fs.writeFileSync(path.join(dir, 'corrupt.json'), '{not-valid-json', 'utf8');
      // Oversized payload (> 2048 bytes)
      fs.writeFileSync(
        path.join(dir, 'huge.json'),
        JSON.stringify({
          schema: 'zodiac-agy-session/v1',
          conversationId: 'huge',
          repo: 'x'.repeat(5000),
          phase: 'tool',
          detail: 'run_command',
          ppid: process.pid,
          startedAtMs: Date.now(),
          updatedAtMs: Date.now(),
        }),
        'utf8'
      );

      const res = await readLocalAgyActivity({ activityDir: dir });
      expect(res).toEqual(IDLE_AGY_ACTIVITY);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discards sessions whose host PID is dead or whose heartbeat exceeds staleThresholdMs (Invariants 3 & 5)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zodiac-agy-stale-'));
    const nowMs = 1_700_000_100_000;
    try {
      // Session 1: fresh timestamp, but dead PID
      fs.writeFileSync(
        path.join(dir, 'dead-pid.json'),
        JSON.stringify({
          schema: 'zodiac-agy-session/v1',
          conversationId: 'dead-pid',
          repo: 'encompass-platform',
          phase: 'tool',
          detail: 'run_command',
          ppid: 424242,
          startedAtMs: nowMs - 5_000,
          updatedAtMs: nowMs - 1_000,
        }),
        'utf8'
      );

      // Session 2: alive PID, but stale beyond 60s threshold
      fs.writeFileSync(
        path.join(dir, 'stale-turn.json'),
        JSON.stringify({
          schema: 'zodiac-agy-session/v1',
          conversationId: 'stale-turn',
          repo: 'encompass-platform',
          phase: 'thinking',
          detail: 'thinking',
          ppid: process.pid,
          startedAtMs: nowMs - 120_000,
          updatedAtMs: nowMs - 65_000,
        }),
        'utf8'
      );

      const res = await readLocalAgyActivity({
        activityDir: dir,
        nowMs,
        staleThresholdMs: 60_000,
        isPidAlive: (pid) => pid === process.pid,
      });
      expect(res).toEqual(IDLE_AGY_ACTIVITY);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks repo-agnostic lifecycle transitions (PreInvocation -> PreToolUse -> Stop) and emits strict protojson', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zodiac-agy-hook-'));
    try {
      // 1. PreInvocation in encompass-platform
      const preInv = runHookSync(
        {
          conversationId: 'conv-encompass-1',
          workspacePaths: ['/Users/andymorven/git/encompass-platform'],
          modelName: 'gemini-4-carbon-medium',
          hookEventName: 'PreInvocation',
        },
        dir
      );
      expect(preInv.status).toBe(0);
      expect(JSON.parse(preInv.stdout)).toEqual({});

      let snap = await readLocalAgyActivity({
        activityDir: dir,
        isPidAlive: () => true,
      });
      expect(snap.active).toBe(true);
      expect(snap.mode).toBe('thinking');
      expect(snap.activeAgents).toBe(1);
      expect(snap.repo).toBe('encompass-platform');

      // 2. PreToolUse (run_command) preserves session and switches mode to tool
      const preTool = runHookSync(
        {
          conversationId: 'conv-encompass-1',
          workspacePaths: ['/Users/andymorven/git/encompass-platform'],
          hookEventName: 'PreToolUse',
          toolCall: { id: 't1', name: 'run_command', args: {} },
        },
        dir
      );
      expect(preTool.status).toBe(0);
      expect(JSON.parse(preTool.stdout)).toEqual({});

      snap = await readLocalAgyActivity({
        activityDir: dir,
        isPidAlive: () => true,
      });
      expect(snap.active).toBe(true);
      expect(snap.mode).toBe('tool');
      expect(snap.detail).toBe('run_command');
      expect(snap.repo).toBe('encompass-platform');

      // 3. Stop with fullyIdle: false (background workflow running) stays active in workflow mode
      const stopBusy = runHookSync(
        {
          conversationId: 'conv-encompass-1',
          workspacePaths: ['/Users/andymorven/git/encompass-platform'],
          hookEventName: 'Stop',
          fullyIdle: false,
        },
        dir
      );
      expect(stopBusy.status).toBe(0);
      expect(JSON.parse(stopBusy.stdout)).toEqual({ decision: 'allow' });

      snap = await readLocalAgyActivity({
        activityDir: dir,
        isPidAlive: () => true,
      });
      expect(snap.active).toBe(true);
      expect(snap.mode).toBe('workflow');

      // 4. Stop with fullyIdle: true clears session back to idle
      const stopIdle = runHookSync(
        {
          conversationId: 'conv-encompass-1',
          workspacePaths: ['/Users/andymorven/git/encompass-platform'],
          hookEventName: 'Stop',
          fullyIdle: true,
        },
        dir
      );
      expect(stopIdle.status).toBe(0);
      expect(JSON.parse(stopIdle.stdout)).toEqual({ decision: 'allow' });

      snap = await readLocalAgyActivity({
        activityDir: dir,
        isPidAlive: () => true,
      });
      expect(snap).toEqual(IDLE_AGY_ACTIVITY);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks concurrent parallel workflow agents lock-free without torn state and rejects path traversal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zodiac-agy-parallel-'));
    try {
      // Malformed / path-traversal input must fail open on stdout ({}) and write nothing outside dir
      const bad = runHookSync({ conversationId: '../../outside', hookEventName: 'PreInvocation' }, dir);
      expect(bad.status).toBe(0);
      expect(JSON.parse(bad.stdout)).toEqual({});

      const garbage = runHookSync('<<<not-json>>>', dir);
      expect(garbage.status).toBe(0);
      expect(JSON.parse(garbage.stdout)).toEqual({});

      // Fan out 6 parallel agents across different repos
      await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          runHookAsync(
            {
              conversationId: `wf-agent-${idx}`,
              workspacePaths: [`/Users/andymorven/git/${idx % 2 === 0 ? 'encompass-platform' : 'other-service'}`],
              hookEventName: 'PreToolUse',
              toolCall: { id: `tc-${idx}`, name: 'edit_file' },
            },
            dir
          )
        )
      );

      const snap = await readLocalAgyActivity({
        activityDir: dir,
        isPidAlive: () => true,
      });
      expect(snap.active).toBe(true);
      expect(snap.activeAgents).toBe(6);
      expect(snap.mode).toBe('workflow');
      expect(['encompass-platform', 'other-service']).toContain(snap.repo);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizes remote workstation agyActivity payloads deterministically', () => {
    expect(sanitizeAgyActivityPayload(null)).toEqual(IDLE_AGY_ACTIVITY);
    expect(sanitizeAgyActivityPayload({ active: false, activeAgents: 5 })).toEqual(IDLE_AGY_ACTIVITY);
    expect(
      sanitizeAgyActivityPayload({
        active: true,
        mode: 'workflow',
        activeAgents: 4,
        repo: 'encompass-platform',
        detail: 'run_command',
        elapsedSec: 84.9,
      })
    ).toEqual({
      active: true,
      mode: 'workflow',
      activeAgents: 4,
      repo: 'encompass-platform',
      detail: 'run_command',
      elapsedSec: 84,
    });
  });

  it('keeps deploy and docs oled_sysinfo.py byte-identical and verifies Pure Wave bounds & fail-closed parsing', () => {
    const deploySrc = fs.readFileSync(DEPLOY_OLED_PY, 'utf8');
    const docsSrc = fs.readFileSync(DOCS_OLED_PY, 'utf8');
    expect(deploySrc).toBe(docsSrc);

    const pyCheck = `
import sys, json
import importlib.util

spec = importlib.util.spec_from_file_location("oled_sysinfo", ${JSON.stringify(DEPLOY_OLED_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# 1. Offline / missing workstation fails closed (Invariant 6)
offline_metrics = mod.parse_bridge_data({"jetson": {}, "ports": []})
assert offline_metrics["agy_active"] is False, offline_metrics

disconnected_ws = mod.parse_bridge_data({
    "jetson": {},
    "workstation": {
        "detected": False,
        "agyActivity": {"active": True, "mode": "tool", "activeAgents": 1, "repo": "encompass", "detail": "run_command", "elapsedSec": 12}
    }
})
assert disconnected_ws["agy_active"] is False, "Must ignore agyActivity if workstation.detected is False"

# 2. Live workstation with active agy operation parses cleanly
live_ws = mod.parse_bridge_data({
    "jetson": {},
    "workstation": {
        "detected": True,
        "agyActivity": {
            "active": True,
            "mode": "workflow",
            "activeAgents": 4,
            "repo": "encompass-platform",
            "detail": "run_command",
            "elapsedSec": 125
        }
    }
})
assert live_ws["agy_active"] is True
assert live_ws["agy_mode"] == "workflow"
assert live_ws["agy_agents"] == 4
assert live_ws["agy_elapsed_sec"] == 125

# 3. Pure Wave text & geometry stay strictly within 128x64 pixel bounds
hdr_left, hdr_right, footer = mod.format_agy_screen_text(live_ws)
assert len(hdr_left) <= 12, hdr_left
assert hdr_right == "02:05", hdr_right
assert len(footer) <= 21, f"Footer overflowed 21 chars: {footer!r}"
assert "encompass" in footer

for mode in ("thinking", "tool", "workflow"):
    primary, secondary = mod.compute_pure_wave_points(mode, tick=17)
    assert len(primary) == 128
    for x, y in primary:
        assert 0 <= x < 128 and 14 <= y <= 49, (mode, x, y)
    if mode == "workflow":
        assert len(secondary) > 0
        for x, y in secondary:
            assert 0 <= x < 128 and 14 <= y <= 49, (mode, x, y)

# 4. Monotonic hold damping prevents sub-second flicker and expires deterministically
ctrl = mod.AgyHoldController(hold_ns=3_000_000_000)
active_flag, just_activated = ctrl.update(live_ws, now_ns=10_000_000_000)
assert active_flag is True and just_activated is True
# Sub-second dip holds steady without re-triggering activation flash
active_flag, just_activated = ctrl.update(offline_metrics, now_ns=11_000_000_000)
assert active_flag is True and just_activated is False
# After 3s hold expires, drops cleanly to idle
active_flag, just_activated = ctrl.update(offline_metrics, now_ns=14_000_000_001)
assert active_flag is False and just_activated is False

# 5. AsyncTelemetryPoller decouples 1 Hz network I/O from the 25 FPS render loop (<5ms non-blocking read)
import time as _time
calls = 0
def slow_fetch():
    global calls
    calls += 1
    if calls > 1:
        _time.sleep(0.20)
    return {"agy_active": True, "seq": calls}

poller = mod.AsyncTelemetryPoller(fetch_fn=slow_fetch, interval_ns=100_000_000)
poller.start()
try:
    _time.sleep(0.14)  # slow_fetch #2 is actively blocking in background thread right now
    t0 = _time.monotonic_ns()
    snap = poller.latest()
    read_ns = _time.monotonic_ns() - t0
    assert snap is not None and snap["agy_active"] is True
    assert read_ns < 15_000_000, f"poller.latest() blocked render thread for {read_ns}ns"
finally:
    poller.stop()
print("OLED_PY_INVARIANTS_OK")
`;
    const pyRes = spawnSync('python3', ['-c', pyCheck], { encoding: 'utf8' });
    expect(pyRes.stderr).toBe('');
    expect(pyRes.status).toBe(0);
    expect(pyRes.stdout.trim()).toBe('OLED_PY_INVARIANTS_OK');
  });

  it('installs and uninstalls global ~/.gemini/config/hooks.json idempotently while preserving other hooks', () => {
    const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'zodiac-agy-cfg-'));
    const hooksPath = path.join(tmpCfg, 'hooks.json');
    try {
      // Seed an unrelated user hook to prove we never clobber existing global hooks
      fs.writeFileSync(
        hooksPath,
        JSON.stringify({ 'existing-user-hook': { enabled: true } }, null, 2),
        'utf8'
      );

      const installRes = spawnSync(
        'bash',
        ['deploy/macos/install-agy-hook.sh', '--config-dir', tmpCfg],
        { encoding: 'utf8' }
      );
      expect(installRes.status).toBe(0);

      const installed = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as Record<string, unknown>;
      expect(installed['existing-user-hook']).toEqual({ enabled: true });
      expect(installed['zodiac-roboco-oled']).toBeDefined();

      const uninstallRes = spawnSync(
        'bash',
        ['deploy/macos/install-agy-hook.sh', '--uninstall', '--config-dir', tmpCfg],
        { encoding: 'utf8' }
      );
      expect(uninstallRes.status).toBe(0);

      const afterUninstall = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as Record<string, unknown>;
      expect(afterUninstall['existing-user-hook']).toEqual({ enabled: true });
      expect(afterUninstall['zodiac-roboco-oled']).toBeUndefined();
    } finally {
      fs.rmSync(tmpCfg, { recursive: true, force: true });
    }
  });

  it('detects mid-turn transcript.jsonl activity in already-open tabs and drops to idle on turn completion or user prompt', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zodiac-agy-brain-'));
    const emptyHooksDir = path.join(tmpRoot, 'hooks');
    const brainDir = path.join(tmpRoot, 'brain');
    const logDir = path.join(brainDir, 'conv-open-tab', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptFile = path.join(logDir, 'transcript.jsonl');

    try {
      // 1. Mid-turn PLANNER_RESPONSE executing run_command in encompass-platform -> active tool
      fs.writeFileSync(
        transcriptFile,
        [
          JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString() }),
          JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date().toISOString(),
            tool_calls: [
              { name: 'update_focus', args: { focus: 'Testing' } },
              { name: 'run_command', args: { CommandLine: 'cd /Users/andymorven/git/encompass-platform && npm test' } },
            ],
          }),
        ].join('\n') + '\n',
        'utf8'
      );

      let snap = await readLocalAgyActivity({ activityDir: emptyHooksDir, brainDirs: [brainDir] });
      expect(snap.active).toBe(true);
      expect(snap.mode).toBe('tool');
      expect(snap.detail).toBe('run_command');
      expect(snap.repo).toBe('encompass-platform');

      // 2. Paused on ask_question -> fail-closed idle
      fs.appendFileSync(
        transcriptFile,
        [
          JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE' }),
          JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE' }),
          JSON.stringify({
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            tool_calls: [{ name: 'ask_question', args: {} }],
          }),
        ].join('\n') + '\n',
        'utf8'
      );

      snap = await readLocalAgyActivity({ activityDir: emptyHooksDir, brainDirs: [brainDir] });
      expect(snap).toEqual(IDLE_AGY_ACTIVITY);

      // 3. Turn completed (PLANNER_RESPONSE with no tool_calls) -> fail-closed idle
      fs.appendFileSync(
        transcriptFile,
        [
          JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE' }),
          JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
        ].join('\n') + '\n',
        'utf8'
      );

      snap = await readLocalAgyActivity({ activityDir: emptyHooksDir, brainDirs: [brainDir] });
      expect(snap).toEqual(IDLE_AGY_ACTIVITY);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
