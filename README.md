# ClaudeLab

A free and local session-memory plugin for Claude Code. Records what you wrote and what Claude answered, then recalls relevant history from disk on demand — without sending anything to any external service.

## Features

- **Local storage** — all data stays in `~/.claude/plugins/claudelab/sessions/`
- **On-demand recall** — searches past sessions from disk when the current request needs them, no permission needed
- **Optional RAM cache** — if RAM is sufficient, you can load up to five sessions into memory for faster access
  - asks once per session: "Загрузить прошлые сессии в ОЗУ для более быстрого ответа?"
  - a refusal is remembered; disk recall still works after refusal
- **Memory-pressure safe** — at ≥80% RAM usage the cache keeps only the current session and the one you're discussing
- **Low-RAM friendly** — with less than 16 GB of installed RAM, never builds a full RAM cache; reads from disk on demand
- **No cloud, no daemon** — pure file storage, no external service required

## Install

```bash
# Add this repository as a local marketplace
claude plugin marketplace add https://github.com/nixlus/claudelab

# Install
claude plugin install claudelab@claudelab

# Reload plugins and open the plugin panel
/reload-plugins
/plugin
```

Or load for this session only (no install):

```bash
claude --plugin-dir "$HOME/.claude/plugins/claudelab"
```

## Memory Policy

- At session start, ClaudeLab reports your RAM status but never loads past sessions automatically.
- Relevant history may be read from disk without asking when the current request needs it.
- RAM acceleration is asked as: "Загрузить прошлые сессии в ОЗУ для более быстрого ответа?"
- After a refusal, the disk-backed memory system is still used — nothing stops.
- The RAM cache holds at most five sessions (current + up to four past). At 80%+ memory usage, all other sessions are evicted. Below 16 GB RAM, no full RAM cache is built.

## Commands

```bash
# Record a prompt (normally triggered by hook)
printf '%s' '{"session_id":"my-session","prompt":"your question"}' \
  | node src/claudelab.js user-prompt

# Record an assistant answer (normally triggered by hook)
printf '%s' '{"session_id":"my-session","last_assistant_message":"the answer"}' \
  | node src/claudelab.js stop

# Search past sessions
node src/claudelab.js recall "kubernetes deploy"
```

For isolated testing: `CLAUDELAB_HOME=/tmp/test-dir node src/claudelab.js ...`

## Data Location

All session data is stored locally under `~/.claude/plugins/claudelab/sessions/`.

## License

MIT
