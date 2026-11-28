# ClaudeLab — design (short)

## Intent

A local Claude Code plugin, like claude-mem but simpler. It records what the user
wrote and what I answered, then uses that history only when the current request
is connected to it. It never dumps old sessions into context unasked.

## Goals

- Store each session's user messages and my answers under
  `~/.claude/plugins/claudelab/`.
- At the first request of a session, detect installed RAM and record it in the
  session's metadata. Do not preload anything from past sessions into RAM.
- When the user explicitly asks to remember something, or the current request is
  clearly about past work, use the disk-backed memory index without asking. RAM
  loading is only an optional speed recommendation, asked as: "Загрузить
  прошлые сессии в ОЗУ для более быстрого ответа?".
- On a yes, load a bounded working set into RAM (the plugin's own cache):
  - max 5 sessions in the set, always including the current session as the most
    active one;
  - the rest are the past sessions the user asked about;
  - if system memory usage is at or above 80%, evict everything except the
    current session and the one being discussed;
  - if the machine has less than 16 GB of RAM, do not page the full set into
    RAM at all: use the disk-backed memory model like claude-mem, reading only
    what the current answer needs.
- Never write anything about the user to an external service.

## Non-goals

- No background daemon; hooks run per event.
- No cloud sync.
- No automatic memory search on every prompt.
- No automatic RAM preloading of past context.

## Anti-goals

- Loading 100% of history into every session.
- Storing secrets, credentials, or files the user didn't ask to remember.
- Blocking a normal answer while waiting for memory permission.

## Constraints

- Runs as a Claude Code plugin with `SessionStart`, `UserPromptSubmit`, `Stop`
  hooks; data path `~/.claude/plugins/claudelab/`.
- Must work offline and be readable/editable as plain files.
- The host machine has ~6 GB RAM, so the >16 GB branch will be dormant here but
  must exist for other machines.

## Approaches considered

1. **Local file store + hook scripts** (chosen). Sessions as JSON lines under the
   plugin folder; a small Node script records prompts and answers, computes RAM,
   and exposes a memory query used by the model when it asks. Simple, transparent,
   no external service; chosen because it matches the "only on request" rule.
2. **File store + SQLite index.** Faster search over many sessions, but adds a
   dependency and migration work. Not justified for a first version; can be added
   later without changing the file layout.
3. **Local background daemon.** Keeps a hot index and cache, but complicates
   install, uses RAM continuously, and conflicts with the "do not load by default"
   rule. Rejected.

## Decisions

- Storage: `~/.claude/plugins/claudelab/sessions/<session-id>.jsonl` plus an
  `index.json`.
- Session identity: `session_id` from the hook payload; fallback to date-time.
- RAM check: `os.totalmem()` and current usage (`os.freemem()`) once per session,
  re-checked before every cache load; stored in session metadata.
- Cache limit: at most 5 sessions in RAM, current session always one of them.
- Pressure rule: at ≥80% memory usage, evict all cached sessions except the
  current one and the one the user is discussing.
- Disk fallback: with <16 GB RAM, no full-set RAM cache; reads go straight to
  the session files on demand (sampling the disk-memory system used by
  claude-mem, only when the answer needs it).
- Recording: `UserPromptSubmit` appends the prompt; `Stop` appends the last
  assistant answer.
- Memory policy is enforced in the instruction text loaded at `SessionStart`,
  not by injecting history. The model may read relevant disk-backed history when
  needed; it asks only before optional RAM acceleration.
- Loading: a `recall` helper script returns only the requested sessions; the
  model decides relevance and proposes up to 4 past sessions (5 total with the
  current one) when RAM is sufficient, otherwise reads them from disk on demand.
- Permission: a RAM refusal is remembered for the current session. Do not ask
  again unless the user explicitly requests RAM loading; continue using the
  disk-backed memory system after refusal.

## Left to the builder

- Exact JSON schema of session records.
- Whether to summarize long sessions when injecting them (recommended: yes, to
  the first ~2 KB per message).
- Install step: symlink or copy into
  `~/.claude/plugins/claudelab` and register in `installed_plugins.json`, or
  load from a local marketplace source.