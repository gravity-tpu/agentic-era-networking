#!/usr/bin/env node
/**
 * agy-activity-hook.mjs
 * Repo-Agnostic Antigravity (agy) Lifecycle Hook for Roboco OLED Display
 *
 * Configured globally in ~/.gemini/config/hooks.json so every local Antigravity
 * session (IDE, App, `agy` CLI, subagents, and `run_workflow` pipelines) across
 * ANY repository (e.g. encompass-platform, agentic-era-networking) records its
 * live state in lock-free per-conversation files under /tmp/zodiac-agy-activity/.
 *
 * Contract (Antigravity hooks.json protojson specification):
 * - Reads event payload JSON from stdin.
 * - Emits `{"decision":"allow"}` for `Stop` events and `{}` for all other events.
 * - Never blocks or fails a user tool execution.
 */

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_ACTIVITY_DIR = '/tmp/zodiac-agy-activity';
const DEFAULT_STALE_MS = 180_000;
const MAX_SESSIONS = 32;

function sanitizeId(val) {
  if (typeof val !== 'string') return '';
  // Reject any path separators or dot-traversal sequences rather than stripping them into a valid name.
  if (val.includes('/') || val.includes('\\') || val.includes('..')) return '';
  const cleaned = val.trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(cleaned) ? cleaned : '';
}

function sanitizeLabel(val, maxLen = 32) {
  if (typeof val !== 'string') return '';
  return val.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, maxLen);
}

function extractRepoBasename(payload) {
  const ws = Array.isArray(payload?.workspacePaths) && typeof payload.workspacePaths[0] === 'string'
    ? payload.workspacePaths[0]
    : (typeof payload?.cwd === 'string' ? payload.cwd : '');
  if (!ws) return 'local';
  const base = path.basename(ws.replace(/\/+$/, ''));
  return sanitizeLabel(base) || 'local';
}

function pruneStaleSessions(activityDir, nowMs, staleMs) {
  try {
    const files = fs.readdirSync(activityDir)
      .filter((f) => f.endsWith('.json') && !f.startsWith('.'));
    if (files.length <= MAX_SESSIONS) {
      for (const f of files) {
        const full = path.join(activityDir, f);
        try {
          const st = fs.statSync(full);
          if (nowMs - st.mtimeMs > staleMs) {
            fs.unlinkSync(full);
          }
        } catch (err) {
          if (err && err.code !== 'ENOENT') {
            process.stderr.write(`[agy-activity-hook] Prune stat/unlink warning (${f}): ${err.message}\n`);
          }
        }
      }
      return;
    }
    // Enforce MAX_SESSIONS cap by mtime ascending (oldest evicted first)
    const withMtime = files.map((f) => {
      const full = path.join(activityDir, f);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(full).mtimeMs;
      } catch (statErr) {
        if (statErr && statErr.code !== 'ENOENT') {
          process.stderr.write(`[agy-activity-hook] Cap stat warning (${f}): ${statErr.message}\n`);
        }
        mtimeMs = 0;
      }
      return { full, mtimeMs };
    }).sort((a, b) => a.mtimeMs - b.mtimeMs);

    const excess = withMtime.length - MAX_SESSIONS;
    for (let i = 0; i < withMtime.length; i++) {
      const entry = withMtime[i];
      if (!entry) continue;
      if (i < excess || nowMs - entry.mtimeMs > staleMs) {
        try {
          fs.unlinkSync(entry.full);
        } catch (err) {
          if (err && err.code !== 'ENOENT') {
            process.stderr.write(`[agy-activity-hook] Cap eviction warning: ${err.message}\n`);
          }
        }
      }
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      process.stderr.write(`[agy-activity-hook] Directory prune warning: ${err.message}\n`);
    }
  }
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch (err) {
    if (err && err.code !== 'EOF' && err.code !== 'EAGAIN') {
      process.stderr.write(`[agy-activity-hook] Stdin read warning: ${err.message}\n`);
    }
    return '';
  }
}

function main() {
  const rawInput = readStdinSync();
  let payload = null;
  if (rawInput && rawInput.trim().length > 0) {
    try {
      payload = JSON.parse(rawInput);
    } catch (err) {
      process.stderr.write(
        `[agy-activity-hook] Malformed JSON on stdin: ${err instanceof Error ? err.message : String(err)}\n`
      );
      payload = null;
    }
  }

  const eventName = typeof payload?.hookEventName === 'string' ? payload.hookEventName : '';
  const emitReply = () => {
    if (eventName === 'Stop') {
      process.stdout.write('{"decision":"allow"}\n');
    } else {
      process.stdout.write('{}\n');
    }
  };

  if (!payload || typeof payload !== 'object') {
    emitReply();
    return;
  }

  const convId = sanitizeId(payload.conversationId);
  if (!convId) {
    emitReply();
    return;
  }

  const activityDir = (process.env.ZODIAC_AGY_ACTIVITY_DIR || DEFAULT_ACTIVITY_DIR).trim() || DEFAULT_ACTIVITY_DIR;
  const rawStale = Number.parseInt(process.env.ZODIAC_AGY_STALE_MS || '', 10);
  const staleMs = Number.isSafeInteger(rawStale) && rawStale >= 5_000 && rawStale <= 600_000
    ? rawStale
    : DEFAULT_STALE_MS;

  const sessionFile = path.join(activityDir, `${convId}.json`);
  const nowMs = Date.now();

  try {
    if (eventName === 'Stop' && payload.fullyIdle !== false) {
      try {
        fs.unlinkSync(sessionFile);
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          process.stderr.write(`[agy-activity-hook] Unlink warning: ${err.message}\n`);
        }
      }
      pruneStaleSessions(activityDir, nowMs, staleMs);
      emitReply();
      return;
    }

    fs.mkdirSync(activityDir, { recursive: true, mode: 0o700 });

    let existing = null;
    try {
      const prevRaw = fs.readFileSync(sessionFile, 'utf8');
      const parsedPrev = JSON.parse(prevRaw);
      if (parsedPrev && typeof parsedPrev === 'object' && parsedPrev.schema === 'zodiac-agy-session/v1') {
        existing = parsedPrev;
      }
    } catch (prevErr) {
      if (prevErr && prevErr.code !== 'ENOENT') {
        process.stderr.write(
          `[agy-activity-hook] Previous session parse/read warning: ${
            prevErr instanceof Error ? prevErr.message : String(prevErr)
          }\n`
        );
      }
      existing = null;
    }

    const prevFresh = existing &&
      typeof existing.updatedAtMs === 'number' &&
      (nowMs - existing.updatedAtMs) <= staleMs;

    const startedAtMs = prevFresh && typeof existing.startedAtMs === 'number' && existing.startedAtMs > 0
      ? Math.trunc(existing.startedAtMs)
      : nowMs;

    const toolName = sanitizeLabel(payload?.toolCall?.name);
    const isWorkflowTool = toolName === 'run_workflow' || toolName === 'invoke_subagent';
    const isBackgroundStop = eventName === 'Stop' && payload.fullyIdle === false;
    const isWorkflow = Boolean((prevFresh && existing.isWorkflow) || isWorkflowTool || isBackgroundStop);

    let phase = 'thinking';
    let detail = 'thinking';

    if (eventName === 'PreToolUse') {
      phase = isWorkflowTool ? 'workflow' : 'tool';
      detail = toolName || phase;
    } else if (isWorkflow) {
      phase = 'workflow';
      detail = 'workflow';
    } else {
      phase = 'thinking';
      detail = 'thinking';
    }

    const record = {
      schema: 'zodiac-agy-session/v1',
      conversationId: convId,
      repo: extractRepoBasename(payload),
      phase,
      detail,
      model: sanitizeLabel(payload.modelName),
      isWorkflow,
      ppid: process.ppid,
      startedAtMs,
      updatedAtMs: nowMs,
    };

    const tmpFile = path.join(activityDir, `.${convId}.${process.pid}.${nowMs}.tmp`);
    fs.writeFileSync(tmpFile, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, sessionFile);
    pruneStaleSessions(activityDir, nowMs, staleMs);
  } catch (err) {
    process.stderr.write(
      `[agy-activity-hook] Warning persisting activity state: ${err instanceof Error ? err.message : String(err)}\n`
    );
  }

  emitReply();
}

main();
