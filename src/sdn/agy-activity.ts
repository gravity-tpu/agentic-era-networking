/**
 * agy-activity.ts
 * Repo-Agnostic Local Antigravity (agy) Activity Verifier & Reader
 *
 * Combines two lock-free local ground-truth sources (deduplicated by conversationId):
 * 1. Global lifecycle hook files (/tmp/zodiac-agy-activity/<conversationId>.json) written by
 *    ~/.gemini/config/hooks.json across IDE, App, and `agy` CLI.
 * 2. Live Antigravity conversation transcript tails (~/.gemini/antigravity-{ide,cli}/brain/<id>/.system_generated/logs/transcript.jsonl),
 *    so already-open tabs and child workflow agents are detected immediately without restarting sessions.
 *
 * Invariants Enforced:
 * - Invariant 1 (No suppression of errors): Explicit error narrowing; non-ENOENT I/O errors logged.
 * - Invariant 2 (Integer accounting): Elapsed time, agent counts, and timestamps use pure integers.
 * - Invariant 3 (Fail closed): Completed turns (PLANNER_RESPONSE with empty tool_calls), user-prompt pauses
 *   (ask_question), missing/malformed files, stale transcripts, or dead-PID hook records evaluate to idle.
 * - Invariant 5 (Configurable, bounded limits): Bounded directory scan, bounded single-fd tail read (<=16 KiB),
 *   and configurable staleness windows.
 * - Invariant 6 (Provenance): Reports active only when backed by live local execution state.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgyOperationMode,
  WorkstationAgyActivityTelemetry,
} from './zodiac-telemetry.js';

export const DEFAULT_AGY_ACTIVITY_DIR = '/tmp/zodiac-agy-activity';
export const DEFAULT_AGY_STALE_THRESHOLD_MS = 180_000;
export const DEFAULT_TRANSCRIPT_STALE_THRESHOLD_MS = 90_000;
export const MIN_AGY_STALE_THRESHOLD_MS = 5_000;
export const MAX_AGY_STALE_THRESHOLD_MS = 600_000;
export const MAX_TRACKED_AGY_SESSIONS = 32;
export const MAX_AGY_SESSION_FILE_BYTES = 2_048;
export const MAX_TRANSCRIPT_TAIL_BYTES = 16_384;
export const MAX_AGY_LABEL_LENGTH = 32;

const META_ONLY_TOOLS = new Set(['update_focus', 'update_steps']);
const PAUSE_FOR_USER_TOOLS = new Set(['ask_question', 'ask_custom_permission']);

export const IDLE_AGY_ACTIVITY: WorkstationAgyActivityTelemetry = Object.freeze({
  active: false,
  mode: 'idle',
  activeAgents: 0,
  repo: '',
  detail: '',
  elapsedSec: 0,
});

interface RawSessionRecord {
  readonly conversationId: string;
  readonly repo: string;
  readonly phase: 'thinking' | 'tool' | 'workflow';
  readonly detail: string;
  readonly isWorkflow: boolean;
  readonly ppid: number;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
}

export interface ReadLocalAgyActivityOptions {
  readonly activityDir?: string | undefined;
  readonly brainDirs?: readonly string[] | undefined;
  readonly nowMs?: number | undefined;
  readonly staleThresholdMs?: number | undefined;
  readonly transcriptStaleThresholdMs?: number | undefined;
  readonly isPidAlive?: ((pid: number) => boolean) | undefined;
}

function getErrorCode(err: unknown): string | undefined {
  if (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code: unknown }).code === 'string'
  ) {
    return (err as { code: string }).code;
  }
  return undefined;
}

export function getAgyActivityDir(): string {
  const raw = process.env['ZODIAC_AGY_ACTIVITY_DIR'];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  return DEFAULT_AGY_ACTIVITY_DIR;
}

export function getDefaultBrainDirs(): string[] {
  const envOverride = process.env['ZODIAC_AGY_BRAIN_DIRS'];
  if (typeof envOverride === 'string') {
    if (envOverride.trim() === 'none') return [];
    return envOverride
      .split(':')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  const home = os.homedir();
  return [
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-ide', 'brain'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
  ];
}

export function getAgyStaleThresholdMs(): number {
  const raw = process.env['ZODIAC_AGY_STALE_MS'];
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (Number.isSafeInteger(parsed)) {
      return Math.min(
        MAX_AGY_STALE_THRESHOLD_MS,
        Math.max(MIN_AGY_STALE_THRESHOLD_MS, parsed)
      );
    }
  }
  return DEFAULT_AGY_STALE_THRESHOLD_MS;
}

export function sanitizeAsciiLabel(val: unknown, maxLen: number = MAX_AGY_LABEL_LENGTH): string {
  if (typeof val !== 'string') return '';
  return val.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, maxLen);
}

/**
 * Zero-spawn POSIX process liveness check via kill(pid, 0).
 */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code === 'EPERM') return true;
    return false;
  }
}

async function readSessionFileBounded(filePath: string): Promise<RawSessionRecord | null> {
  let fd: fs.promises.FileHandle | null = null;
  try {
    fd = await fs.promises.open(filePath, 'r');
    const buf = Buffer.alloc(MAX_AGY_SESSION_FILE_BYTES);
    const { bytesRead } = await fd.read(buf, 0, MAX_AGY_SESSION_FILE_BYTES, 0);
    if (bytesRead <= 0 || bytesRead >= MAX_AGY_SESSION_FILE_BYTES) {
      return null;
    }
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec['schema'] !== 'zodiac-agy-session/v1') return null;

    const conversationId = sanitizeAsciiLabel(rec['conversationId'], 64);
    if (!conversationId) return null;

    const rawPhase = rec['phase'];
    const phase: 'thinking' | 'tool' | 'workflow' =
      rawPhase === 'workflow' ? 'workflow' :
      rawPhase === 'tool' ? 'tool' : 'thinking';

    const ppid = typeof rec['ppid'] === 'number' && Number.isSafeInteger(rec['ppid'])
      ? rec['ppid']
      : 0;
    const startedAtMs = typeof rec['startedAtMs'] === 'number' && Number.isFinite(rec['startedAtMs'])
      ? Math.trunc(rec['startedAtMs'])
      : 0;
    const updatedAtMs = typeof rec['updatedAtMs'] === 'number' && Number.isFinite(rec['updatedAtMs'])
      ? Math.trunc(rec['updatedAtMs'])
      : 0;

    if (startedAtMs <= 0 || updatedAtMs <= 0) return null;

    return {
      conversationId,
      repo: sanitizeAsciiLabel(rec['repo']),
      phase,
      detail: sanitizeAsciiLabel(rec['detail']),
      isWorkflow: Boolean(rec['isWorkflow']),
      ppid,
      startedAtMs,
      updatedAtMs,
    };
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code !== 'ENOENT' && !(err instanceof SyntaxError)) {
      process.stderr.write(
        `[agy-activity] Cannot read session file ${filePath} (${code ?? 'unknown'}): ${
          err instanceof Error ? err.message : String(err)
        }\n`
      );
    }
    return null;
  } finally {
    if (fd) {
      await fd.close().catch((closeErr: unknown) => {
        process.stderr.write(
          `[agy-activity] Error closing fd for ${filePath}: ${
            closeErr instanceof Error ? closeErr.message : String(closeErr)
          }\n`
        );
      });
    }
  }
}

function inferRepoFromTailText(tailText: string): string {
  // Match common local workspace path patterns e.g. /Users/<user>/git/<repo> or /workspace/<repo>
  const match = tailText.match(/\/(?:git|repos|projects|workspace|src|code)\/([A-Za-z0-9._-]{2,32})(?![A-Za-z0-9._-])/);
  if (match && match[1]) {
    return sanitizeAsciiLabel(match[1]);
  }
  return '';
}

function selectPrimaryToolName(toolCalls: readonly Record<string, unknown>[]): string {
  const names: string[] = [];
  for (const tc of toolCalls) {
    const n = sanitizeAsciiLabel(tc['name']);
    if (n) names.push(n);
  }
  const nonMeta = names.find((n) => !META_ONLY_TOOLS.has(n));
  return nonMeta ?? names[0] ?? 'tool';
}

/**
 * Inspects the bounded 16 KiB tail of a recently-modified Antigravity transcript.jsonl
 * to determine if that conversation is actively mid-turn right now.
 */
async function inspectTranscriptTailBounded(
  conversationId: string,
  transcriptPath: string,
  mtimeMs: number
): Promise<RawSessionRecord | null> {
  let fd: fs.promises.FileHandle | null = null;
  try {
    fd = await fs.promises.open(transcriptPath, 'r');
    const st = await fd.stat();
    if (st.size <= 0) return null;

    const readLen = Math.min(MAX_TRANSCRIPT_TAIL_BYTES, st.size);
    const offset = Math.max(0, st.size - readLen);
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fd.read(buf, 0, readLen, offset);
    if (bytesRead <= 0) return null;

    const tailText = buf.subarray(0, bytesRead).toString('utf8');
    const rawLines = tailText.split('\n').filter((l) => l.trim().length > 0);
    // If we seeked into the middle of the file, drop the partial first line
    const lines = offset > 0 && rawLines.length > 1 ? rawLines.slice(1) : rawLines;

    const parsedSteps: Record<string, unknown>[] = [];
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]!;
      try {
        const obj = JSON.parse(line) as unknown;
        if (typeof obj === 'object' && obj !== null) {
          parsedSteps.push(obj as Record<string, unknown>);
        }
      } catch (parseErr: unknown) {
        // Only the final line of an actively-written JSONL file may be mid-flush; log interior corruption (Invariant 1).
        if (idx < lines.length - 1) {
          process.stderr.write(
            `[agy-activity] Malformed JSONL line in ${transcriptPath}: ${
              parseErr instanceof Error ? parseErr.message : String(parseErr)
            }\n`
          );
        }
      }
    }

    if (parsedSteps.length === 0) return null;
    const lastStep = parsedSteps[parsedSteps.length - 1]!;
    const lastType = typeof lastStep['type'] === 'string' ? lastStep['type'] : '';

    // Find start of current user turn in tail if visible
    let turnStartMs = Math.trunc(mtimeMs);
    for (let i = parsedSteps.length - 1; i >= 0; i--) {
      const s = parsedSteps[i]!;
      if (s['type'] === 'USER_INPUT' && typeof s['created_at'] === 'string') {
        const parsedTs = Date.parse(s['created_at']);
        if (Number.isFinite(parsedTs) && parsedTs > 0) {
          turnStartMs = Math.trunc(parsedTs);
        }
        break;
      }
    }

    let repo = inferRepoFromTailText(tailText);
    if (!repo && offset > 0) {
      const headLen = Math.min(4_096, offset);
      const headBuf = Buffer.alloc(headLen);
      const { bytesRead: headRead } = await fd.read(headBuf, 0, headLen, 0);
      if (headRead > 0) {
        repo = inferRepoFromTailText(headBuf.subarray(0, headRead).toString('utf8'));
      }
    }
    repo = repo || 'local';

    if (lastType === 'PLANNER_RESPONSE') {
      const rawTcs = lastStep['tool_calls'];
      if (!Array.isArray(rawTcs) || rawTcs.length === 0) {
        // Final assistant reply with no tool calls -> turn is complete (IDLE)
        return null;
      }
      const tcs = rawTcs.filter(
        (t): t is Record<string, unknown> => typeof t === 'object' && t !== null
      );
      if (tcs.length === 0) return null;
      // Waiting on user multiple-choice prompt -> paused (IDLE)
      if (tcs.some((t) => typeof t['name'] === 'string' && PAUSE_FOR_USER_TOOLS.has(t['name']))) {
        return null;
      }
      const toolName = selectPrimaryToolName(tcs);
      const isWf = toolName === 'run_workflow' || toolName === 'invoke_subagent';
      return {
        conversationId,
        repo,
        phase: isWf ? 'workflow' : 'tool',
        detail: toolName,
        isWorkflow: isWf,
        ppid: process.pid,
        startedAtMs: turnStartMs,
        updatedAtMs: Math.trunc(mtimeMs),
      };
    }

    if (lastType === 'USER_INPUT') {
      return {
        conversationId,
        repo,
        phase: 'thinking',
        detail: 'thinking',
        isWorkflow: false,
        ppid: process.pid,
        startedAtMs: turnStartMs,
        updatedAtMs: Math.trunc(mtimeMs),
      };
    }

    if (lastType === 'GENERIC' || lastType === 'SYSTEM_MESSAGE') {
      // Walk backward to the most recent PLANNER_RESPONSE to check if any tool calls in the batch remain in-flight
      let genericCountAfterPlanner = 0;
      for (let i = parsedSteps.length - 1; i >= 0; i--) {
        const s = parsedSteps[i]!;
        if (s['type'] === 'GENERIC') {
          genericCountAfterPlanner += 1;
        } else if (s['type'] === 'PLANNER_RESPONSE') {
          const rawTcs = Array.isArray(s['tool_calls'])
            ? s['tool_calls'].filter((t): t is Record<string, unknown> => typeof t === 'object' && t !== null)
            : [];
          if (rawTcs.length === 0) return null;
          if (rawTcs.some((t) => typeof t['name'] === 'string' && PAUSE_FOR_USER_TOOLS.has(t['name']))) {
            return null;
          }
          const isWf = rawTcs.some(
            (t) => t['name'] === 'run_workflow' || t['name'] === 'invoke_subagent'
          );
          if (genericCountAfterPlanner < rawTcs.length) {
            const pendingSlice = rawTcs.slice(genericCountAfterPlanner);
            const pendingTool = selectPrimaryToolName(pendingSlice);
            return {
              conversationId,
              repo,
              phase: isWf ? 'workflow' : 'tool',
              detail: pendingTool,
              isWorkflow: isWf,
              ppid: process.pid,
              startedAtMs: turnStartMs,
              updatedAtMs: Math.trunc(mtimeMs),
            };
          }
          // All tools in batch completed -> model is now thinking on the next invocation
          return {
            conversationId,
            repo,
            phase: isWf ? 'workflow' : 'thinking',
            detail: isWf ? 'workflow' : 'thinking',
            isWorkflow: isWf,
            ppid: process.pid,
            startedAtMs: turnStartMs,
            updatedAtMs: Math.trunc(mtimeMs),
          };
        }
      }
    }

    return null;
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code !== 'ENOENT' && code !== 'EPERM' && code !== 'EACCES') {
      process.stderr.write(
        `[agy-activity] Cannot inspect transcript ${transcriptPath} (${code ?? 'unknown'}): ${
          err instanceof Error ? err.message : String(err)
        }\n`
      );
    }
    return null;
  } finally {
    if (fd) {
      await fd.close().catch((closeErr: unknown) => {
        process.stderr.write(
          `[agy-activity] Error closing transcript fd ${transcriptPath}: ${
            closeErr instanceof Error ? closeErr.message : String(closeErr)
          }\n`
        );
      });
    }
  }
}

async function scanActiveBrainTranscripts(
  brainDirs: readonly string[],
  nowMs: number,
  staleMs: number
): Promise<RawSessionRecord[]> {
  const candidates: { convId: string; transcriptPath: string; mtimeMs: number }[] = [];

  for (const brainDir of brainDirs) {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(brainDir);
    } catch (err: unknown) {
      const code = getErrorCode(err);
      if (code !== 'ENOENT' && code !== 'EPERM' && code !== 'EACCES') {
        process.stderr.write(
          `[agy-activity] Cannot read brain directory ${brainDir} (${code ?? 'unknown'}): ${
            err instanceof Error ? err.message : String(err)
          }\n`
        );
      }
      continue;
    }

    for (const entry of entries) {
      const safeId = sanitizeAsciiLabel(entry, 64);
      if (!safeId || safeId.startsWith('.')) continue;
      const transcriptPath = path.join(brainDir, entry, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = await fs.promises.stat(transcriptPath);
        const ageMs = nowMs - st.mtimeMs;
        if (ageMs <= staleMs && ageMs >= -5_000) {
          candidates.push({ convId: safeId, transcriptPath, mtimeMs: st.mtimeMs });
        }
      } catch (err: unknown) {
        const code = getErrorCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EPERM' && code !== 'EACCES') {
          process.stderr.write(
            `[agy-activity] Cannot stat transcript ${transcriptPath} (${code ?? 'unknown'}): ${
              err instanceof Error ? err.message : String(err)
            }\n`
          );
        }
      }
    }
  }

  if (candidates.length === 0) return [];

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const bounded = candidates.slice(0, MAX_TRACKED_AGY_SESSIONS);
  const inspected = await Promise.all(
    bounded.map((c) => inspectTranscriptTailBounded(c.convId, c.transcriptPath, c.mtimeMs))
  );
  return inspected.filter((r): r is RawSessionRecord => r !== null);
}

/**
 * Reads live repo-agnostic local Antigravity activity from both global hook state files
 * and active Antigravity conversation transcripts.
 */
export async function readLocalAgyActivity(
  options?: ReadLocalAgyActivityOptions
): Promise<WorkstationAgyActivityTelemetry> {
  const activityDir = options?.activityDir ?? getAgyActivityDir();
  const brainDirs = options?.brainDirs ?? (options?.activityDir ? [] : getDefaultBrainDirs());
  // Cross-process IPC on the same local Mac host uses integer epoch ms (process.hrtime.bigint() origins
  // are per-process and cannot be subtracted across separate processes; Invariant 2 integer accounting).
  const nowMs = Math.trunc(options?.nowMs ?? Date.now());
  const staleThresholdMs = options?.staleThresholdMs ?? getAgyStaleThresholdMs();
  const transcriptStaleMs = options?.transcriptStaleThresholdMs ??
    Math.min(staleThresholdMs, DEFAULT_TRANSCRIPT_STALE_THRESHOLD_MS);
  const checkPid = options?.isPidAlive ?? defaultIsPidAlive;

  const byConversation = new Map<string, RawSessionRecord>();

  // 1. Hook session files (authoritative workspacePaths repo & OS ppid)
  try {
    const entries = await fs.promises.readdir(activityDir);
    const jsonFiles = entries
      .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
      .slice(0, MAX_TRACKED_AGY_SESSIONS);

    const records = await Promise.all(
      jsonFiles.map((name) => readSessionFileBounded(path.join(activityDir, name)))
    );

    for (const rec of records) {
      if (!rec) continue;
      const ageMs = nowMs - rec.updatedAtMs;
      if (ageMs > staleThresholdMs || ageMs < -5_000) continue;
      if (!checkPid(rec.ppid)) continue;
      byConversation.set(rec.conversationId, rec);
    }
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code !== 'ENOENT') {
      process.stderr.write(
        `[agy-activity] Cannot list ${activityDir} (${code ?? 'unknown'}): ${
          err instanceof Error ? err.message : String(err)
        }\n`
      );
    }
  }

  // 2. Live brain transcript tails (catches pre-existing open tabs & subagents/workflow agents)
  if (brainDirs.length > 0) {
    const transcriptRecords = await scanActiveBrainTranscripts(brainDirs, nowMs, transcriptStaleMs);
    for (const rec of transcriptRecords) {
      if (!byConversation.has(rec.conversationId)) {
        byConversation.set(rec.conversationId, rec);
      }
    }
  }

  const liveSessions = Array.from(byConversation.values());
  if (liveSessions.length === 0) {
    return IDLE_AGY_ACTIVITY;
  }

  liveSessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const primary = liveSessions[0]!;
  let earliestStartMs = primary.startedAtMs;
  let anyWorkflow = false;
  for (const s of liveSessions) {
    if (s.startedAtMs < earliestStartMs) earliestStartMs = s.startedAtMs;
    if (s.isWorkflow || s.phase === 'workflow') anyWorkflow = true;
  }

  const activeAgents = liveSessions.length;
  const mode: AgyOperationMode =
    activeAgents >= 2 || anyWorkflow ? 'workflow' : primary.phase;
  const elapsedSec = Math.max(0, Math.floor((nowMs - earliestStartMs) / 1000));

  return {
    active: true,
    mode,
    activeAgents,
    repo: primary.repo || 'local',
    detail: primary.detail || mode,
    elapsedSec,
  };
}

/**
 * Deserializes and validates agyActivity received over HTTP from workstation-agent.ts.
 * Fails closed to IDLE_AGY_ACTIVITY on missing, inactive, or malformed payloads.
 */
export function sanitizeAgyActivityPayload(raw: unknown): WorkstationAgyActivityTelemetry {
  if (typeof raw !== 'object' || raw === null) {
    return IDLE_AGY_ACTIVITY;
  }
  const obj = raw as Record<string, unknown>;
  if (obj['active'] !== true) {
    return IDLE_AGY_ACTIVITY;
  }

  const rawMode = obj['mode'];
  const mode: AgyOperationMode =
    rawMode === 'workflow' ? 'workflow' :
    rawMode === 'tool' ? 'tool' : 'thinking';

  const rawAgents = typeof obj['activeAgents'] === 'number' && Number.isFinite(obj['activeAgents'])
    ? Math.trunc(obj['activeAgents'])
    : 1;
  const activeAgents = Math.min(MAX_TRACKED_AGY_SESSIONS, Math.max(1, rawAgents));

  const rawElapsed = typeof obj['elapsedSec'] === 'number' && Number.isFinite(obj['elapsedSec'])
    ? Math.trunc(obj['elapsedSec'])
    : 0;
  const elapsedSec = Math.max(0, rawElapsed);

  return {
    active: true,
    mode,
    activeAgents,
    repo: sanitizeAsciiLabel(obj['repo']) || 'local',
    detail: sanitizeAsciiLabel(obj['detail']) || mode,
    elapsedSec,
  };
}
