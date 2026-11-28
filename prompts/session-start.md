# ClaudeLab memory policy

Past sessions are stored locally as JSONL records. Do not preload them at session start.

When the user's current request clearly depends on prior work, the model may search the disk-backed history and use relevant excerpts without asking permission. If RAM acceleration is available and useful, ask at most once in the current session: "Загрузить прошлые сессии в ОЗУ для более быстрого ответа?" If refused, record the refusal, do not ask again unless the user explicitly requests RAM loading, and continue with disk-backed recall.

The RAM cache must include the current session and contain at most five sessions. At 80% or higher memory use, evict all cached sessions except the current session and the session being discussed. If installed RAM is below 16 GB, do not create a full RAM cache; read only relevant material from disk on demand.

Do not send stored conversation data to external services.
