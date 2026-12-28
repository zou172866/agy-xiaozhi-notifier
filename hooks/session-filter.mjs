/**
 * @fileoverview Shared session/turn filtering for Xiaozhi Task Notifier hooks.
 *
 * Pure Node.js standard library (+ node:sqlite in detached worker only).
 * Independently evaluates:
 *   1. CLI surface / CLI DB records (`ignoreCliSessions`, default true)
 *   2. Subagents / workflow workers / swarm workers (`ignoreSubagents`, default true)
 *   3. Non-user system auto-turns (`ttl_keepalive`, `server_restart`)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AGY_LEARN_SILENT_MARKER = '[agy-learn:silent]';
const FINISHED_STEP_STATUSES = new Set(['', 'DONE', 'COMPLETED', 'FINISHED']);
const MESSAGE_SENDER_RE =
  /\[Message\]\s+timestamp=\S+(?:[ \t]+(?!content=|sender=)[\w-]+=\S+)*[ \t]+sender=([^\s\]]+)/i;
const DIRECT_SWARM_WORKER_RE = /<swarm_worker\b|\[Swarm Worker\]/i;
const CLI_PATH_SEGMENT_RE = /(?:^|\/)\.gemini\/antigravity-cli(?:\/|$)/i;
const SERVER_RESTART_NOTICE_RE = /All your background tasks have been stopped due to server restart/i;
const LEGACY_KEEPALIVE_SYS_RE = /TTL保活|仅回复\s*OK|保活/i;
const PING_KEEPALIVE_SYS_RE = /Keepalive\s+ping\b|reply\s+with\s+a\s+single\s+dot/i;
const LEGACY_KEEPALIVE_REPLY_RE = /^(?:OK|好的)[.。!！]?$/i;
const PING_KEEPALIVE_REPLY_RE = /^(?:\.|OK|好的)[.。!！]?$/i;

export function nonEmptyStr(val) {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : '';
}

export function parseStrictBoolEnv(val) {
  if (typeof val === 'boolean') return val;
  const s = nonEmptyStr(val).toLowerCase();
  return s === '1' || s === 'true';
}

export function normalizePathForMatch(raw) {
  let s = nonEmptyStr(raw);
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z](?:%3A|:)/i.test(s)) {
      s = s.slice(1);
    }
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep raw on malformed percent-encoding
    }
  }
  return s.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function normalizeHookPayload(payload = {}) {
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const meta = p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata) ? p.metadata : {};
  return {
    raw: p,
    meta,
    conversationId:
      nonEmptyStr(p.conversationId) ||
      nonEmptyStr(p.conversation_id) ||
      nonEmptyStr(p.sessionId) ||
      nonEmptyStr(p.session_id) ||
      nonEmptyStr(meta.conversationId) ||
      nonEmptyStr(meta.conversation_id),
    transcriptPath:
      nonEmptyStr(p.transcriptPath) ||
      nonEmptyStr(p.transcript_path) ||
      nonEmptyStr(meta.transcriptPath) ||
      nonEmptyStr(meta.transcript_path),
    artifactDirectoryPath:
      nonEmptyStr(p.artifactDirectoryPath) ||
      nonEmptyStr(p.artifact_directory_path) ||
      nonEmptyStr(meta.artifactDirectoryPath) ||
      nonEmptyStr(meta.artifact_directory_path),
    lastUserInput:
      typeof p.lastUserInput === 'string'
        ? p.lastUserInput
        : typeof p.last_user_input === 'string'
          ? p.last_user_input
          : '',
    hostSurface:
      nonEmptyStr(p.hostSurface) ||
      nonEmptyStr(p.host_surface) ||
      nonEmptyStr(p.surface) ||
      nonEmptyStr(meta.hostSurface) ||
      nonEmptyStr(meta.host_surface) ||
      nonEmptyStr(meta.surface),
  };
}

export function extractMessageSender(content) {
  if (typeof content !== 'string' || !content) return '';
  const m = content.match(MESSAGE_SENDER_RE);
  return m?.[1] ? m[1].toLowerCase() : '';
}

function isDirectSwarmWorkerStep(content, sender) {
  if (typeof content !== 'string' || !content) return false;
  // Never match agent-to-parent `[Message] ... sender=<worker>` report bodies.
  if (sender && sender !== 'system') return false;
  return DIRECT_SWARM_WORKER_RE.test(content);
}

export function isCliSurfacePayload(payload = {}) {
  const norm = normalizeHookPayload(payload);
  if (norm.hostSurface.toLowerCase() === 'cli') {
    return { isCli: true, reason: 'host_surface=cli' };
  }
  for (const rawPath of [norm.transcriptPath, norm.artifactDirectoryPath]) {
    const normalized = normalizePathForMatch(rawPath);
    if (normalized && CLI_PATH_SEGMENT_RE.test(normalized)) {
      return { isCli: true, reason: 'path=antigravity-cli' };
    }
  }
  return { isCli: false, reason: '' };
}

export function isSubagentPayload(payload = {}, env = process.env) {
  const e = env && typeof env === 'object' ? env : {};
  const norm = normalizeHookPayload(payload);
  const convId = norm.conversationId;

  const envParent = nonEmptyStr(e.ANTIGRAVITY_PARENT_CONVERSATION_ID);
  if (envParent && envParent !== convId) {
    return { isSubagent: true, reason: 'env_parent_id' };
  }
  if (parseStrictBoolEnv(e.ANTIGRAVITY_SUBAGENT)) {
    return { isSubagent: true, reason: 'env_subagent' };
  }
  if (parseStrictBoolEnv(e.ANTIGRAVITY_SWARM_WORKER)) {
    return { isSubagent: true, reason: 'env_swarm_worker' };
  }

  for (const obj of [norm.raw, norm.meta]) {
    if (
      obj.subagent === true ||
      obj.isSubagent === true ||
      obj.is_subagent === true ||
      obj.swarmWorker === true ||
      obj.swarm_worker === true
    ) {
      return { isSubagent: true, reason: 'payload_subagent_flag' };
    }
    if (nonEmptyStr(obj.subagentId) || nonEmptyStr(obj.subagent_id)) {
      return { isSubagent: true, reason: 'payload_subagent_id' };
    }
    for (const key of ['parentConversationId', 'parent_conversation_id', 'parentSessionId', 'parent_session_id']) {
      const parentId = nonEmptyStr(obj[key]);
      if (parentId && parentId !== convId) {
        return { isSubagent: true, reason: `payload_${key}` };
      }
    }
    const rootId = nonEmptyStr(obj.rootConversationId) || nonEmptyStr(obj.root_conversation_id);
    if (rootId && convId && rootId !== convId) {
      return { isSubagent: true, reason: 'payload_root_mismatch' };
    }
  }

  return { isSubagent: false, reason: '' };
}

export function readFileSliceSafe(
  filePath,
  { fromEnd = false, maxBytes = 64 * 1024, maxEndOffset = null } = {}
) {
  if (!filePath || typeof filePath !== 'string') {
    return { ok: false, text: '', lines: [], fileSize: 0, startPos: 0, truncated: false };
  }
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0) {
      return { ok: true, text: '', lines: [], fileSize: 0, startPos: 0, truncated: false };
    }
    const limit = Math.max(1024, Number(maxBytes) || 64 * 1024);
    const effectiveSize =
      typeof maxEndOffset === 'number' && Number.isFinite(maxEndOffset) && maxEndOffset >= 0
        ? Math.min(st.size, Math.floor(maxEndOffset))
        : st.size;
    if (effectiveSize <= 0) {
      return { ok: true, text: '', lines: [], fileSize: 0, startPos: 0, truncated: false };
    }

    let startPos = 0;
    let readPos = 0;
    let toRead = Math.min(effectiveSize, limit);
    let truncated = effectiveSize > limit;

    if (fromEnd) {
      startPos = truncated ? effectiveSize - limit : 0;
      readPos = truncated ? startPos - 1 : 0;
      toRead = truncated ? limit + 1 : effectiveSize;
    }

    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, readPos);
    if (bytesRead <= 0) {
      return { ok: true, text: '', lines: [], fileSize: effectiveSize, startPos, truncated };
    }
    let slice = buf.subarray(0, bytesRead);
    let startsOnBoundary = true;
    if (fromEnd && truncated) {
      startsOnBoundary = slice[0] === 0x0a || slice[0] === 0x0d;
      slice = slice.subarray(1);
    }

    let text = slice.toString('utf8');
    if (startPos === 0 && text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
    const lines = text.split(/\r?\n/);
    if (fromEnd && truncated && !startsOnBoundary && lines.length > 1) {
      lines.shift();
    }
    if (!fromEnd && truncated && lines.length > 0 && !/\r?\n$/.test(text)) {
      // Drop potentially truncated final line at head window boundary
      lines.pop();
    }
    return { ok: true, text, lines, fileSize: effectiveSize, startPos, truncated };
  } catch {
    return { ok: false, text: '', lines: [], fileSize: 0, startPos: 0, truncated: false };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function inspectTranscriptForSubagent(
  transcriptPath,
  {
    maxHeadBytes = 64 * 1024,
    maxTailBytes = 256 * 1024,
    scanTail = true,
    maxEndOffset = null,
    silentMarker = '',
  } = {}
) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return { status: 'unknown', isSubagent: false, reason: 'no_path', hasSilentMarker: false };
  }
  const head = readFileSliceSafe(transcriptPath, { fromEnd: false, maxBytes: maxHeadBytes, maxEndOffset });
  if (!head.ok || head.fileSize === 0) {
    return { status: 'unknown', isSubagent: false, reason: 'empty_or_unreadable', hasSilentMarker: false };
  }
  const hasSilentMarker = Boolean(silentMarker && head.text.includes(silentMarker));

  let sawUserInput = false;
  let parsedSteps = 0;
  let hadParseError = false;

  for (const rawLine of head.lines) {
    if (!rawLine || !rawLine.trim()) continue;
    let step = null;
    try {
      step = JSON.parse(rawLine);
    } catch {
      hadParseError = true;
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    parsedSteps += 1;

    const sType = String(step.type || '').toUpperCase();
    if (sType === 'USER_INPUT') {
      sawUserInput = true;
      continue;
    }
    if (sType === 'SYSTEM_MESSAGE') {
      const content = typeof step.content === 'string' ? step.content : '';
      const sender = extractMessageSender(content);
      if (isDirectSwarmWorkerStep(content, sender)) {
        return {
          status: 'subagent',
          isSubagent: true,
          reason: sawUserInput ? 'transcript_swarm_worker_fork' : 'transcript_swarm_worker_head',
          hasSilentMarker,
        };
      }
      if (!sawUserInput && parsedSteps <= 24 && sender && sender !== 'system') {
        return {
          status: 'subagent',
          isSubagent: true,
          reason: 'transcript_parent_dispatch',
          hasSilentMarker,
        };
      }
    }
  }

  // If file exceeded head window, scan tail for forked swarm worker `<swarm_worker>` system injection
  if (scanTail && head.truncated) {
    const tail = readFileSliceSafe(transcriptPath, { fromEnd: true, maxBytes: maxTailBytes, maxEndOffset });
    if (tail.ok) {
      for (const rawLine of tail.lines) {
        if (!rawLine || !rawLine.trim()) continue;
        try {
          const step = JSON.parse(rawLine);
          if (!step || typeof step !== 'object') continue;
          if (String(step.type || '').toUpperCase() !== 'SYSTEM_MESSAGE') continue;
          const content = typeof step.content === 'string' ? step.content : '';
          const sender = extractMessageSender(content);
          if (isDirectSwarmWorkerStep(content, sender)) {
            return {
              status: 'subagent',
              isSubagent: true,
              reason: 'transcript_swarm_worker_tail',
              hasSilentMarker,
            };
          }
        } catch {
          // ignore partial tail line
        }
      }
    }
  }

  if (sawUserInput) {
    return { status: 'main', isSubagent: false, reason: 'transcript_user_input', hasSilentMarker };
  }
  return {
    status: 'unknown',
    isSubagent: false,
    reason: hadParseError || head.truncated ? 'transcript_truncated' : 'transcript_unknown',
    hasSilentMarker,
  };
}

export function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  let s = nonEmptyStr(raw);
  if (!s) return 0;
  s = s.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/, '$1T$2');
  s = s.replace(/\.(\d{3})\d+/, '.$1');
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : 0;
}

function isTerminalPlannerStep(st) {
  const sType = String(st?.type || '').toUpperCase();
  const sStatus = String(st?.status || '').toUpperCase();
  const hasTools = Array.isArray(st?.tool_calls) && st.tool_calls.length > 0;
  return sType === 'PLANNER_RESPONSE' && !hasTools && FINISHED_STEP_STATUSES.has(sStatus);
}

function isNewTurnTriggerAfterFinal(st) {
  const sType = String(st?.type || '').toUpperCase();
  if (sType === 'USER_INPUT' || sType === 'ERROR_MESSAGE') return true;
  if (sType === 'PLANNER_RESPONSE') return true;
  if (sType === 'SYSTEM_MESSAGE') {
    const content = typeof st.content === 'string' ? st.content : '';
    const sender = extractMessageSender(content);
    if (sender && sender !== 'system') return true;
    if (SERVER_RESTART_NOTICE_RE.test(content) || LEGACY_KEEPALIVE_SYS_RE.test(content) || PING_KEEPALIVE_SYS_RE.test(content)) {
      return true;
    }
  }
  return false;
}

export function parseTranscriptTurnSnapshot(
  transcriptPath,
  {
    stopTsMs = Date.now(),
    maxBytes = 256 * 1024,
    maxEndOffset = null,
    assistantReplyOverride = '',
    fallbackUserInputTime = '',
  } = {}
) {
  const fallbackStartMs = parseTimestampMs(fallbackUserInputTime);
  const emptySnapshot = () => {
    let durationSec = null;
    if (fallbackStartMs > 0 && stopTsMs >= fallbackStartMs) {
      durationSec = (stopTsMs - fallbackStartMs) / 1000;
    }
    return {
      durationSec,
      rawReply: nonEmptyStr(assistantReplyOverride),
      replyStepIndex: -1,
      turnBoundaryComplete: false,
      hasUserInput: false,
      hasNonSystemMessage: false,
      isKeepaliveTurn: false,
      isServerRestartTurn: false,
      autoTurnReason: '',
    };
  };

  const tail = readFileSliceSafe(transcriptPath, { fromEnd: true, maxBytes, maxEndOffset });
  if (!tail.ok || tail.fileSize === 0) {
    return emptySnapshot();
  }

  const steps = [];
  for (const ln of tail.lines) {
    if (!ln || !ln.trim()) continue;
    try {
      const obj = JSON.parse(ln);
      if (obj && typeof obj === 'object') steps.push(obj);
    } catch {
      // ignore partial/malformed jsonl line
    }
  }
  if (!steps.length) {
    return emptySnapshot();
  }

  let tailFinalIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (isTerminalPlannerStep(st) && typeof st.content === 'string' && st.content.trim()) {
      tailFinalIdx = i;
      break;
    }
  }

  // If new turn activity (e.g. USER_INPUT, ERROR_MESSAGE, server restart) occurred AFTER tailFinalIdx,
  // then tailFinalIdx belongs to the PREVIOUS turn — do NOT reuse its reply for the current turn.
  const hasNewTurnAfterTailFinal =
    tailFinalIdx >= 0 && steps.slice(tailFinalIdx + 1).some((st) => isNewTurnTriggerAfterFinal(st));

  let prevFinalIdx = -1;
  let rawReply = '';
  let replyStepIndex = -1;

  if (hasNewTurnAfterTailFinal) {
    prevFinalIdx = tailFinalIdx;
  } else {
    if (tailFinalIdx >= 0) {
      rawReply = String(steps[tailFinalIdx].content || '').trim();
      const rawIdx = Number(steps[tailFinalIdx].step_index);
      replyStepIndex = Number.isFinite(rawIdx) ? rawIdx : tailFinalIdx;
    }
    const searchFrom = tailFinalIdx >= 0 ? tailFinalIdx - 1 : steps.length - 1;
    for (let i = searchFrom; i >= 0; i -= 1) {
      if (isTerminalPlannerStep(steps[i])) {
        prevFinalIdx = i;
        break;
      }
    }
  }

  const turnBoundaryComplete = prevFinalIdx >= 0 || !tail.truncated;
  const turnSteps = prevFinalIdx >= 0 ? steps.slice(prevFinalIdx + 1) : steps;

  let hasUserInput = false;
  let hasNonSystemMessage = false;
  const systemContents = [];

  for (const st of turnSteps) {
    const sType = String(st.type || '').toUpperCase();
    if (sType === 'USER_INPUT') {
      hasUserInput = true;
    } else if (sType === 'SYSTEM_MESSAGE') {
      const content = typeof st.content === 'string' ? st.content : '';
      const sender = extractMessageSender(content);
      if (sender && sender !== 'system') {
        hasNonSystemMessage = true;
      } else {
        systemContents.push(content);
      }
    }
  }

  const sysText = systemContents.join('\n');
  const effectiveReply = nonEmptyStr(assistantReplyOverride) || rawReply;

  let isKeepaliveTurn = false;
  let isServerRestartTurn = false;

  if (turnBoundaryComplete && !hasUserInput && !hasNonSystemMessage) {
    const legacyKeepalive =
      LEGACY_KEEPALIVE_SYS_RE.test(sysText) && LEGACY_KEEPALIVE_REPLY_RE.test(effectiveReply);
    const pingKeepalive =
      PING_KEEPALIVE_SYS_RE.test(sysText) && PING_KEEPALIVE_REPLY_RE.test(effectiveReply);
    isKeepaliveTurn = legacyKeepalive || pingKeepalive;
    isServerRestartTurn = !isKeepaliveTurn && SERVER_RESTART_NOTICE_RE.test(sysText);
  }

  let turnStartMs = 0;
  for (const st of turnSteps) {
    const ms = parseTimestampMs(st.created_at);
    if (ms > 0) {
      turnStartMs = ms;
      break;
    }
  }
  if (!turnStartMs && prevFinalIdx === -1 && fallbackStartMs > 0) {
    turnStartMs = fallbackStartMs;
  }

  let lastStepMs = 0;
  for (let i = turnSteps.length - 1; i >= 0; i -= 1) {
    const ms = parseTimestampMs(turnSteps[i].created_at);
    if (ms > 0) {
      lastStepMs = ms;
      break;
    }
  }

  let turnEndMs = lastStepMs || stopTsMs || Date.now();
  if (stopTsMs && lastStepMs && Math.abs(stopTsMs - lastStepMs) < 3600 * 1000) {
    turnEndMs = Math.max(lastStepMs, stopTsMs);
  }

  let durationSec = null;
  if (turnStartMs > 0 && turnEndMs >= turnStartMs) {
    durationSec = (turnEndMs - turnStartMs) / 1000;
  } else if (tail.truncated && prevFinalIdx === -1 && fallbackStartMs > 0 && turnEndMs >= fallbackStartMs) {
    durationSec = (turnEndMs - fallbackStartMs) / 1000;
  }

  return {
    durationSec,
    rawReply: effectiveReply,
    replyStepIndex,
    turnBoundaryComplete,
    hasUserInput,
    hasNonSystemMessage,
    isKeepaliveTurn,
    isServerRestartTurn,
    autoTurnReason: isKeepaliveTurn ? 'ttl_keepalive' : isServerRestartTurn ? 'server_restart' : '',
  };
}

export function resolveSummariesDbPath(payload = {}, config = {}) {
  if (config?.conversationSummariesDbPath) {
    return String(config.conversationSummariesDbPath);
  }
  const norm = normalizeHookPayload(payload);
  for (const rawPath of [norm.transcriptPath, norm.artifactDirectoryPath]) {
    const cleaned = normalizePathForMatch(rawPath);
    if (!cleaned) continue;
    const parts = cleaned.split('/');
    let brainIdx = -1;
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i].toLowerCase() === 'brain') {
        brainIdx = i;
        break;
      }
    }
    if (brainIdx > 0) {
      const agRoot = parts.slice(0, brainIdx).join(path.sep);
      const cand = path.join(agRoot, 'conversation_summaries.db');
      if (fs.existsSync(cand)) {
        return cand;
      }
    }
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function inspectConversationDb(
  convId,
  payload = {},
  config = {},
  { retryDelayMs = 120 } = {}
) {
  const cleanId = nonEmptyStr(convId);
  if (!cleanId) {
    return { found: false, isCli: false, cliReason: '', isSubagent: false, subagentReason: '', status: 'no_conv_id' };
  }

  const dbPath = resolveSummariesDbPath(payload, config);
  if (!fs.existsSync(dbPath)) {
    return { found: false, isCli: false, cliReason: '', isSubagent: false, subagentReason: '', status: 'db_missing' };
  }

  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return {
      found: false,
      isCli: false,
      cliReason: '',
      isSubagent: false,
      subagentReason: '',
      status: 'sqlite_unavailable',
    };
  }

  const SUMMARY_COLS = [
    'agent_name',
    'parent_conversation_id',
    'nesting_depth',
    'source',
    'project_id',
    'app_data_dir',
    'non_top_level',
    'spawner_conversation_id',
  ];

  const queryOnce = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 600 });
    try {
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('conversation_summaries', 'conversation_parents')")
        .all();
      const tables = new Set(tableRows.map((r) => String(r.name || '')));

      let summaryRow = null;
      if (tables.has('conversation_summaries')) {
        try {
          const existingCols = new Set(
            db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => String(c.name || ''))
          );
          const wanted = SUMMARY_COLS.filter((c) => existingCols.has(c));
          if (wanted.length > 0 && existingCols.has('conversation_id')) {
            summaryRow =
              db
                .prepare(`SELECT ${wanted.join(', ')} FROM conversation_summaries WHERE conversation_id = ?`)
                .get(cleanId) || null;
          }
        } catch (err) {
          if (/busy|locked/i.test(String(err?.message || ''))) throw err;
        }
      }

      let parentId = '';
      if (tables.has('conversation_parents')) {
        try {
          const pCols = new Set(
            db.prepare('PRAGMA table_info(conversation_parents)').all().map((c) => String(c.name || ''))
          );
          if (pCols.has('conversation_id') && pCols.has('parent_id')) {
            const pRow = db
              .prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ?')
              .get(cleanId);
            parentId = nonEmptyStr(pRow?.parent_id);
          }
        } catch (err) {
          if (/busy|locked/i.test(String(err?.message || ''))) throw err;
        }
      }

      return { summaryRow, parentId, found: Boolean(summaryRow || parentId) };
    } finally {
      db.close();
    }
  };

  let res = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      res = queryOnce();
      lastErr = null;
      if (res.found || retryDelayMs <= 0) break;
      if (attempt === 0) await sleepMs(retryDelayMs);
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && retryDelayMs > 0 && /busy|locked/i.test(String(err?.message || ''))) {
        await sleepMs(retryDelayMs);
        continue;
      }
      break;
    }
  }

  if (lastErr && !res) {
    return {
      found: false,
      isCli: false,
      cliReason: '',
      isSubagent: false,
      subagentReason: '',
      status: /busy|locked/i.test(String(lastErr?.message || '')) ? 'db_busy' : 'db_error',
    };
  }
  if (!res || !res.found) {
    return { found: false, isCli: false, cliReason: '', isSubagent: false, subagentReason: '', status: 'not_found' };
  }

  const row = res.summaryRow || {};
  const source = nonEmptyStr(row.source);
  const projectId = nonEmptyStr(row.project_id);
  const appDataDir = normalizePathForMatch(row.app_data_dir);

  let isCli = false;
  let cliReason = '';
  if (source.toUpperCase() === 'CORTEX_TRAJECTORY_SOURCE_CLI') {
    isCli = true;
    cliReason = 'db_source=cli';
  } else if (projectId.toLowerCase() === 'default-cli-project') {
    isCli = true;
    cliReason = 'db_project=default-cli-project';
  } else if (/(?:^|\/)antigravity-cli$/i.test(appDataDir)) {
    isCli = true;
    cliReason = 'db_app_data_dir=antigravity-cli';
  }

  const agentName = nonEmptyStr(row.agent_name);
  const parentConvId = nonEmptyStr(row.parent_conversation_id);
  const depth = Number(row.nesting_depth || 0);
  const nonTopLevel = Number(row.non_top_level || 0);
  const spawnerId = nonEmptyStr(row.spawner_conversation_id);
  const cpParentId = res.parentId;

  const validParent = parentConvId && parentConvId !== cleanId ? parentConvId : '';
  const validSpawner = spawnerId && spawnerId !== cleanId ? spawnerId : '';
  const validCpParent = cpParentId && cpParentId !== cleanId ? cpParentId : '';

  let isSubagent = false;
  let subagentReason = '';
  if (agentName || validParent || depth > 0 || nonTopLevel > 0 || validSpawner || validCpParent) {
    isSubagent = true;
    const parts = [];
    if (agentName) parts.push(`agent=${agentName}`);
    if (validParent || validCpParent) parts.push(`parent=${(validParent || validCpParent).slice(0, 8)}`);
    if (depth > 0) parts.push(`depth=${depth}`);
    if (nonTopLevel > 0) parts.push(`non_top_level=${nonTopLevel}`);
    if (validSpawner) parts.push(`spawner=${validSpawner.slice(0, 8)}`);
    subagentReason = parts.join(' ');
  }

  return {
    found: true,
    isCli,
    cliReason,
    isSubagent,
    subagentReason,
    status: isSubagent ? 'subagent' : 'main',
  };
}

export async function evaluateSessionFilter(
  payload = {},
  config = {},
  { env = process.env, retryDelayMs = 120, maxEndOffset = null } = {}
) {
  const norm = normalizeHookPayload(payload);
  const filterCli = config?.ignoreCliSessions !== false;
  const filterSub = config?.ignoreSubagents !== false;

  if (!filterCli && !filterSub) {
    return {
      shouldSkip: false,
      skipKind: '',
      reason: '',
      isCli: false,
      cliReason: '',
      isSubagent: false,
      subagentReason: '',
      dbStatus: 'disabled',
      transcriptStatus: 'disabled',
    };
  }

  const cliSurface = isCliSurfacePayload(payload);
  let isCli = cliSurface.isCli;
  let cliReason = cliSurface.reason;

  const subPayload = isSubagentPayload(payload, env);
  let isSubagent = subPayload.isSubagent;
  let subagentReason = subPayload.reason;

  let dbStatus = 'skipped';
  let transcriptStatus = 'skipped';

  // Fast exit before DB / file I/O if payload/env already decisively triggers an active filter
  if ((filterCli && isCli) || (filterSub && isSubagent)) {
    const skipCli = filterCli && isCli;
    return {
      shouldSkip: true,
      skipKind: skipCli ? 'cli_session' : 'subagent',
      reason: skipCli ? cliReason : subagentReason,
      isCli,
      cliReason,
      isSubagent,
      subagentReason,
      dbStatus,
      transcriptStatus,
    };
  }

  if (norm.conversationId) {
    const dbRes = await inspectConversationDb(norm.conversationId, payload, config, { retryDelayMs });
    dbStatus = dbRes.status;
    if (dbRes.isCli) {
      isCli = true;
      cliReason = cliReason || dbRes.cliReason;
    }
    if (dbRes.isSubagent) {
      isSubagent = true;
      subagentReason = subagentReason || dbRes.subagentReason;
    }
  } else {
    dbStatus = 'no_conv_id';
  }

  if (filterSub && !isSubagent && norm.transcriptPath) {
    const txRes = inspectTranscriptForSubagent(norm.transcriptPath, { maxEndOffset });
    transcriptStatus = txRes.status;
    if (txRes.isSubagent) {
      isSubagent = true;
      subagentReason = txRes.reason;
    }
  }

  const skipCli = filterCli && isCli;
  const skipSub = filterSub && isSubagent;
  return {
    shouldSkip: skipCli || skipSub,
    skipKind: skipCli ? 'cli_session' : skipSub ? 'subagent' : '',
    reason: skipCli ? cliReason : skipSub ? subagentReason : '',
    isCli,
    cliReason,
    isSubagent,
    subagentReason,
    dbStatus,
    transcriptStatus,
  };
}
