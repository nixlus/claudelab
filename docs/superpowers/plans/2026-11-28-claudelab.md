# ClaudeLab Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a local Claude Code plugin that records session exchanges, uses relevant disk-backed history on demand, and optionally caches at most five sessions in RAM with memory-pressure safeguards.

**Architecture:** ClaudeLab uses hook commands for `SessionStart`, `UserPromptSubmit`, and `Stop`. A small dependency-free Node.js core stores JSONL sessions and an index under `~/.claude/plugins/claudelab`, computes RAM pressure, and exposes recall/cache commands. Session-start instructions tell Claude when disk recall is allowed and when to ask only about optional RAM acceleration.

**Tech Stack:** Claude Code plugin manifest and hooks, Node.js built-ins (`fs`, `os`, `path`, `readline`), JSONL, Node's built-in test runner.

**Spec:** `docs/superpowers/specs/2026-11-28/claudelab-design.md`

## Global Constraints

- Store all data locally under `~/.claude/plugins/claudelab/`.
- Do not preload past sessions into RAM at session start.
- Disk-backed recall is allowed when past context is needed; it does not require permission.
- Ask only before optional RAM acceleration: `Загрузить прошлые сессии в ОЗУ для более быстрого ответа?`
- After a RAM refusal, do not ask again in that session unless the user explicitly requests RAM loading.
- RAM cache contains at most 5 sessions including the current session.
- At memory usage >=80%, evict all cached sessions except current and the discussed session.
- With installed RAM <16 GB, use disk-backed reads on demand instead of a full-set RAM cache.
- No external service, cloud sync, or background daemon.

## Review Focus

- Malformed or partial hook JSON must not corrupt the index or crash a hook; test in Task 1.
- Session IDs containing path separators or traversal characters must remain confined to `sessions/`; test in Task 1.
- Repeated `Stop` events must not duplicate the same assistant answer; test in Task 2.
- Memory usage exactly at 80% must trigger eviction, not the low-pressure path; test in Task 3.
- A RAM refusal must suppress repeated recommendations while disk recall still works; test in Task 4.

---

### Task 1: Plugin Skeleton and Safe Session Storage

**Files:**
- Create: `.claude-plugin/plugin.json`
- Create: `hooks/hooks.json`
- Create: `src/claudelab.js`
- Create: `test/claudelab.test.js`
- Create: `README.md`

**Interfaces:**
- Produces `safeSessionId(value: string) -> string`.
- Produces `readHookInput(stdin: string) -> object`.
- Produces `appendRecord(root: string, sessionId: string, record: object) -> void`.
- Produces `readRecords(root: string, sessionId: string) -> object[]`.

- [ ] **Step 1: Write failing unit tests** for safe IDs, malformed input fallback, append/read JSONL round trip, and confinement of `../outside` IDs.
- [ ] **Step 2: Run `node --test test/claudelab.test.js` and verify the new tests fail because the core module is absent.**
- [ ] **Step 3: Implement the plugin manifest and hook registrations.** Register `SessionStart` for `startup|clear|compact`, `UserPromptSubmit`, and `Stop`, each invoking `node "${CLAUDE_PLUGIN_ROOT}/src/claudelab.js" <event>`.
- [ ] **Step 4: Implement the storage functions in `src/claudelab.js`.** Use an explicit root argument for tests and `~/.claude/plugins/claudelab` in production; create directories with recursive `mkdir`; append one JSON object per line; never interpolate an unsanitized session ID into a path.
- [ ] **Step 5: Add README installation and event behavior documentation.**
- [ ] **Step 6: Run `node --test test/claudelab.test.js` and verify all Task 1 tests pass.**

### Task 2: Hook Recording and Session Metadata

**Files:**
- Modify: `src/claudelab.js`
- Modify: `test/claudelab.test.js`

**Interfaces:**
- Produces `getMemorySnapshot(osModule = os) -> { totalBytes, freeBytes, usedRatio, totalGb }`.
- Produces `handleEvent(eventName: string, payload: object, deps?: object) -> object`.

- [ ] **Step 1: Write failing tests** for first-request metadata recording with `totalGb`, prompt recording on `UserPromptSubmit`, assistant response recording on `Stop`, and missing session ID fallback.
- [ ] **Step 2: Run the focused tests and verify they fail.**
- [ ] **Step 3: Implement `getMemorySnapshot` using `os.totalmem()` and `os.freemem()`, and record the snapshot once in session metadata.**
- [ ] **Step 4: Implement `handleEvent`.** Read `session_id`, prompt, transcript/last assistant text from the payload; append typed records; maintain a per-session event marker so duplicate `Stop` payloads do not duplicate an answer.
- [ ] **Step 5: Run the focused tests and the complete test file; verify all pass.**

### Task 3: Disk Recall and RAM Cache Policy

**Files:**
- Modify: `src/claudelab.js`
- Modify: `test/claudelab.test.js`

**Interfaces:**
- Produces `recall(root: string, query: string, limit = 4) -> object[]`.
- Produces `planCacheLoad(snapshot, currentSessionId, discussedSessionId) -> { mode, keep, evict, reason }`.
- Produces `loadCache(root: string, sessionIds: string[], snapshot, currentSessionId, discussedSessionId) -> object`.

- [ ] **Step 1: Write failing tests** for disk recall returning relevant records without RAM cache, maximum five sessions including current, less-than-16-GB disk mode, and exact-80%-usage eviction retaining only current and discussed sessions.
- [ ] **Step 2: Run the focused tests and verify they fail.**
- [ ] **Step 3: Implement `recall` by scanning the index/session JSONL files on demand, scoring query token matches, and returning only the requested bounded results.** Do not load unrelated sessions into a long-lived cache.
- [ ] **Step 4: Implement `planCacheLoad` with the fixed policy: `<16 GB` => `disk`, `usedRatio >= 0.8` => `pressure`, otherwise `ram`; always include current, and under pressure keep only current plus discussed.
- [ ] **Step 5: Implement `loadCache` as a bounded in-process map and persist only cache metadata, never a second copy of full history.**
- [ ] **Step 6: Run the focused tests and complete suite; verify all pass.**

### Task 4: Permission State and Session-Start Instructions

**Files:**
- Modify: `src/claudelab.js`
- Modify: `test/claudelab.test.js`
- Create: `prompts/session-start.md`

**Interfaces:**
- Produces `getRamPermission(root: string, sessionId: string) -> "unknown" | "allowed" | "refused"`.
- Produces `setRamPermission(root: string, sessionId: string, value: "allowed" | "refused") -> void`.
- Produces `sessionStartInstructions(snapshot) -> string`.

- [ ] **Step 1: Write failing tests** proving refusal is stored per current session, refusal suppresses a second recommendation, explicit later user request can override it, and disk recall remains available after refusal.
- [ ] **Step 2: Run the focused tests and verify they fail.**
- [ ] **Step 3: Implement permission state in a session-local metadata file.** Never infer permission from the existence of cached data; only explicit user intent changes it.
- [ ] **Step 4: Implement `prompts/session-start.md` and dynamic instruction output.** State that disk recall may happen when relevant; ask only about RAM acceleration; include the exact Russian question; explain the five-session, 80%, and <16-GB policies.
- [ ] **Step 5: Wire `SessionStart` to emit the instructions plus RAM snapshot, without reading old session contents.**
- [ ] **Step 6: Run all tests and verify refusal and disk fallback behavior.**

### Task 5: End-to-End Hook Harness and Installation Verification

**Files:**
- Modify: `src/claudelab.js`
- Modify: `test/claudelab.test.js`
- Modify: `README.md`

**Interfaces:**
- CLI commands: `session-start`, `user-prompt`, `stop`, `recall`, `permission`.

- [ ] **Step 1: Write an integration test** that invokes the CLI in a temporary `CLAUDELAB_HOME`, sends a start event, prompt, stop, then recall, and asserts the persisted records and no old-session preload on start.
- [ ] **Step 2: Run the integration test and verify it fails before CLI dispatch is complete.**
- [ ] **Step 3: Implement argument dispatch and stdin/stdout JSON contracts with nonzero exit only for invalid command usage, while malformed hook payloads remain safe no-ops.
- [ ] **Step 4: Document local installation/loading and a manual smoke-test command sequence.**
- [ ] **Step 5: Run `node --test test/claudelab.test.js` and the documented smoke test; verify output and data paths.**
