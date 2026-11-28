#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RAM_CACHE_LIMIT = 5;
const PRESSURE_RATIO = 0.8;
const LARGE_MEMORY_GB = 16;
const DISK_RECALL_LIMIT = 4;
const MAX_TEXT_CHARS = 2000;

function defaultRoot() {
  return process.env.CLAUDELAB_HOME || path.join(os.homedir(), '.claude', 'plugins', 'claudelab');
}

function safeSessionId(value) {
  if (typeof value !== 'string') return 'unknown';
  const cleaned = value
    .trim()
    .replace(/[\\/]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^[._]+/, '')
    .replace(/[._]+$/, '');
  return cleaned || 'unknown';
}

function readHookInput(stdin) {
  if (typeof stdin !== 'string' || stdin.trim() === '') return {};
  try {
    const parsed = JSON.parse(stdin);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function sessionsDir(root) {
  return path.join(root, 'sessions');
}

function sessionPath(root, sessionId) {
  return path.join(sessionsDir(root), `${safeSessionId(sessionId)}.jsonl`);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function appendRecord(root, sessionId, record) {
  ensureDir(sessionsDir(root));
  const line = `${JSON.stringify(record)}\n`;
  fs.appendFileSync(sessionPath(root, sessionId), line, 'utf8');
}

function readRecords(root, sessionId) {
  const file = sessionPath(root, sessionId);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const records = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      // A torn line from a crash is skipped rather than failing the whole session.
    }
  }
  return records;
}

function listSessionIds(root) {
  try {
    return fs
      .readdirSync(sessionsDir(root))
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => name.slice(0, -'.jsonl'.length));
  } catch {
    return [];
  }
}

function getMemorySnapshot(osModule = os) {
  const totalBytes = osModule.totalmem();
  const freeBytes = osModule.freemem();
  const usedRatio = totalBytes > 0 ? (totalBytes - freeBytes) / totalBytes : 0;
  return {
    totalBytes,
    freeBytes,
    usedRatio,
    totalGb: Math.round((totalBytes / 1024 ** 3) * 10) / 10,
  };
}

function truncate(text) {
  if (typeof text !== 'string') return '';
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;
}

function lastAnswerText(records) {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i].type === 'answer') return records[i].text;
  }
  return undefined;
}

function writeMetaOnce(root, sessionId, snapshot, now) {
  const existing = readRecords(root, sessionId);
  if (existing.some((r) => r.type === 'meta')) return;
  appendRecord(root, sessionId, {
    type: 'meta',
    at: now,
    totalGb: snapshot.totalGb,
    usedRatio: snapshot.usedRatio,
    ramPolicy: snapshot.totalGb < LARGE_MEMORY_GB ? 'disk' : 'ram-optional',
  });
}

// Claude Code records the conversation in a JSONL transcript. The Stop hook
// payload does not reliably carry the assistant's text, so read the last
// non-empty assistant message from the transcript instead.
function readTranscriptAnswer(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') return '';
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return '';
  }
  let answer = '';
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || entry.type !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (typeof content === 'string') {
      if (content.trim()) answer = content;
      continue;
    }
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text) answer = text;
  }
  return answer;
}

function handleEvent(eventName, payload, deps = {}) {
  const root = deps.root || defaultRoot();
  const osModule = deps.osModule || os;
  const now = deps.now === undefined ? Date.now() : deps.now;
  const input = payload && typeof payload === 'object' ? payload : {};
  const sessionId = safeSessionId(input.session_id || input.sessionId);

  if (eventName === 'user-prompt') {
    writeMetaOnce(root, sessionId, getMemorySnapshot(osModule), now);
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    appendRecord(root, sessionId, { type: 'prompt', at: now, text: truncate(prompt) });
    return { sessionId, recorded: 'prompt' };
  }

  if (eventName === 'stop') {
    writeMetaOnce(root, sessionId, getMemorySnapshot(osModule), now);
    const explicit = typeof input.last_assistant_message === 'string'
      ? input.last_assistant_message
      : typeof input.lastAssistantMessage === 'string'
        ? input.lastAssistantMessage
        : '';
    const answer = explicit || readTranscriptAnswer(deps.transcriptPath || input.transcript_path);
    const existing = readRecords(root, sessionId);
    if (!answer || lastAnswerText(existing) === truncate(answer)) {
      return { sessionId, recorded: 'none' };
    }
    appendRecord(root, sessionId, { type: 'answer', at: now, text: truncate(answer) });
    return { sessionId, recorded: 'answer' };
  }

  if (eventName === 'session-start') {
    const snap = getMemorySnapshot(osModule);
    writeMetaOnce(root, sessionId, snap, now);
    return { sessionId, snapshot: snap };
  }

  return { sessionId, recorded: 'ignored' };
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token.length > 1);
}

function recall(root, query, limit = DISK_RECALL_LIMIT) {
  const terms = new Set(tokenize(query));
  if (terms.size === 0) return [];
  const scored = [];
  for (const id of listSessionIds(root)) {
    const records = readRecords(root, id);
    let score = 0;
    let lastAt = 0;
    for (const record of records) {
      if (record.type !== 'prompt' && record.type !== 'answer') continue;
      lastAt = Math.max(lastAt, record.at || 0);
      const words = new Set(tokenize(record.text));
      for (const term of terms) {
        if (words.has(term)) score += 1;
      }
    }
    if (score > 0) scored.push({ id, score, lastAt, records });
  }
  scored.sort((a, b) => b.score - a.score || b.lastAt - a.lastAt);
  return scored.slice(0, limit).map(({ id, score, lastAt, records }) => ({
    id,
    score,
    lastAt,
    records: records.filter((r) => r.type === 'prompt' || r.type === 'answer'),
  }));
}

function planCacheLoad(snapshot, currentSessionId, discussedSessionId, candidates = []) {
  const current = safeSessionId(currentSessionId);
  const discussed = discussedSessionId ? safeSessionId(discussedSessionId) : undefined;

  if (!snapshot || snapshot.totalGb < LARGE_MEMORY_GB) {
    return { mode: 'disk', keep: [], evict: [], reason: 'installed RAM below 16 GB' };
  }

  const safeCandidates = candidates.map(safeSessionId).filter((id) => id && id !== current);
  const keep = [current];
  if (discussed && discussed !== current) keep.push(discussed);
  const slots = Math.max(0, RAM_CACHE_LIMIT - keep.length);

  if (snapshot.usedRatio >= PRESSURE_RATIO) {
    const evict = safeCandidates.filter((id) => !keep.includes(id));
    return { mode: 'pressure', keep, evict, reason: 'memory usage at or above 80%' };
  }

  for (const id of safeCandidates) {
    if (keep.length >= RAM_CACHE_LIMIT) break;
    if (!keep.includes(id)) keep.push(id);
  }
  const evict = safeCandidates.filter((id) => !keep.includes(id));
  return { mode: 'ram', keep, evict, reason: `capped at ${RAM_CACHE_LIMIT} sessions including current` };
}

function loadCache(root, sessionIds, snapshot, currentSessionId, discussedSessionId) {
  const plan = planCacheLoad(snapshot, currentSessionId, discussedSessionId, sessionIds);
  if (plan.mode === 'disk') {
    return { mode: plan.mode, reason: plan.reason, sessions: [] };
  }
  const sessions = plan.keep.map((id) => ({
    id,
    records: readRecords(root, id).filter((r) => r.type === 'prompt' || r.type === 'answer'),
  }));
  return { mode: plan.mode, reason: plan.reason, evict: plan.evict, sessions };
}

function permissionPath(root, sessionId) {
  return path.join(root, 'state', `${safeSessionId(sessionId)}.json`);
}

function getRamPermission(root, sessionId) {
  try {
    const raw = JSON.parse(fs.readFileSync(permissionPath(root, sessionId), 'utf8'));
    return raw.ramPermission === 'allowed' || raw.ramPermission === 'refused'
      ? raw.ramPermission
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

function setRamPermission(root, sessionId, value) {
  if (value !== 'allowed' && value !== 'refused') {
    throw new Error(`invalid RAM permission value: ${value}`);
  }
  const file = permissionPath(root, sessionId);
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify({ ramPermission: value })}\n`, 'utf8');
}

function sessionStartInstructions(snapshot) {
  const totalGb = snapshot && snapshot.totalGb ? snapshot.totalGb : 0;
  const used = snapshot && typeof snapshot.usedRatio === 'number'
    ? Math.round(snapshot.usedRatio * 100)
    : 0;
  const ramMode = totalGb >= LARGE_MEMORY_GB ? 'optional RAM acceleration available' : 'disk-only memory';

  return [
    '# ClaudeLab memory policy',
    '',
    `Installed RAM: ${totalGb} GB (${used}% used). Mode: ${ramMode}.`,
    '',
    '- You MAY read relevant past sessions from disk whenever the current request needs them. This needs no permission.',
    '- Do not preload past sessions into RAM at session start.',
    `- RAM acceleration is optional. Ask at most once per session: "Загрузить прошлые сессии в ОЗУ для более быстрого ответа?"`,
    '- If the user refuses, remember the refusal for this session, do not ask again, and keep using disk recall.',
    `- A RAM cache holds at most ${RAM_CACHE_LIMIT} sessions including the current one.`,
    `- At ${PRESSURE_RATIO * 100}% memory usage or above, evict every cached session except the current one and the one being discussed.`,
    `- Below ${LARGE_MEMORY_GB} GB of installed RAM, never build a full RAM cache; read from disk on demand.`,
    '- Use `node src/claudelab.js recall "<query>"` to search history, and `permission` to read or set the RAM choice.',
  ].join('\n');
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main(argv, deps = {}) {
  const command = argv[2] || '';
  const root = deps.root || defaultRoot();
  const stdin = deps.stdin === undefined ? readStdin() : deps.stdin;

  if (command === 'session-start') {
    const payload = readHookInput(stdin);
    const result = handleEvent('session-start', payload, { root, osModule: deps.osModule || os });
    return {
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: sessionStartInstructions(result.snapshot),
      },
    };
  }

  if (command === 'user-prompt' || command === 'stop') {
    const payload = readHookInput(stdin);
    return handleEvent(command, payload, {
      root,
      transcriptPath: payload.transcript_path,
      osModule: deps.osModule || os,
    });
  }

  if (command === 'recall') {
    const query = argv.slice(3).join(' ');
    return { results: recall(root, query) };
  }

  if (command === 'permission') {
    const payload = readHookInput(stdin);
    const sessionId = safeSessionId(payload.session_id || payload.sessionId || argv[3]);
    if (argv[4] === 'allowed' || argv[4] === 'refused') {
      setRamPermission(root, sessionId, argv[4]);
    }
    return { sessionId, ramPermission: getRamPermission(root, sessionId) };
  }

  throw new Error(`unknown command: ${command}`);
}

module.exports = {
  RAM_CACHE_LIMIT,
  PRESSURE_RATIO,
  LARGE_MEMORY_GB,
  defaultRoot,
  safeSessionId,
  readHookInput,
  appendRecord,
  readRecords,
  listSessionIds,
  getMemorySnapshot,
  handleEvent,
  readTranscriptAnswer,
  recall,
  planCacheLoad,
  loadCache,
  getRamPermission,
  setRamPermission,
  sessionStartInstructions,
  main,
};

if (require.main === module) {
  try {
    const result = main(process.argv);
    if (result) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
