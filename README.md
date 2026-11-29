# CEREBRO — Local Digital Clone & Behavioural Intelligence

A local-first digital clone inspired by Marvel Cerebro, supporting **Arch Linux (Hyprland/Wayland & X11)** and **Windows**. It captures raw system telemetry, synthesizes cross-app behavioural episodes with actual time spent, consolidates long-term memories across a 6-stage pipeline, predicts next user actions on window switches, and answers personal questions accurately through a streamlined 5-page web dashboard.

---

## Architecture & Three-Database Model

CEREBRO stores data across three separate local **SQLite** databases (zero external database setup required):

1. **`activity_tracker.db`** — Raw telemetry:
   - `activity_events`: Immutable timeline of `window_focus`, `input_batch`, `screenshot`, `file_created`/`modified`/`deleted`, `clipboard_changed`, `idle_started`/`ended`, and filtered external `network_activity`.
   - `window_sessions`: Completed and active foreground window intervals (`started_at`, `ended_at`, `duration_ms`, normalized `app_name`, `window_title`).
2. **`behavioural_tracker.db`** — Semantic Behavioural Episodes:
   - `behaviour_logs`: Cohesive cross-app episodes (e.g., switching between `vscode` and `chatgpt` to debug code, or watching a YouTube tutorial while practicing in `vscode`) with per-app time breakdowns, `category`, `activity_summary`, `detailed_description`, `intent_or_task`, `focus_level`, `tags`, and `evidence`.
   - `analysis_state`: Tracks the last analyzed timestamp checkpoint.
3. **`cerebro_memory.db`** — Long-Term Memory Graph & Behavioural Predictions:
   - **6-Stage Memory Pipeline**: `extracted_activities` → `memory_patterns` → `memory_preferences` → `experience_memories` → `memory_relationships` → retrieval (`memory_state` checkpoints).
   - **Prediction & ML Dataset**: `behaviour_predictions` stores window-open context, retrieved memories, LLM/heuristic predictions, evaluated actual behaviour, accuracy/error metrics, user feedback, and labelled `.jsonl` / `.json` training exports.

---

## Project File Guide (What Each File Does)

### Core Entry, Config & Server
| File | Purpose |
| --- | --- |
| `src/index.js` | Application entry point. Opens and migrates all three SQLite databases, initializes trackers, behavioural analyzer, memory consolidator, retriever, recall service, and prediction engine, starts the HTTP server, and handles graceful shutdown. |
| `src/config.js` | Loads `.env` configuration (`PORT`, `POLL_INTERVAL_MS`, `WATCH_PATHS`, `CLIPBOARD_CAPTURE`, `EXCLUDED_PROCESS_NAMES`, DB paths, intervals, `GEMINI_API_KEY`, `GEMINI_MODEL`, prediction cooldown/eval windows). |
| `src/server.js` | Built-in Node HTTP server serving the static UI (`src/public/`) and JSON/JSONL REST endpoints (`/api/health`, `/api/dashboard`, `/api/events`, `/api/sessions`, `/api/behaviours*`, `/api/memory/*`, `/api/brain`, `/api/recall`, `/api/predictions*`, `/api/ask`). |
| `src/agent.js` | Memory-first CEREBRO Q&A engine (`askAgent`). Uses exact personal recall first, then accumulated long-term memories, and falls back to Gemini SQL + screenshot inspection only when needed. |

### Database Layer (`src/db/`)
| File | Purpose |
| --- | --- |
| `src/db/database.js` | Parameterized `better-sqlite3` wrapper with WAL mode, schema migration execution, and `execute`/`query`/`close` helpers. |
| `src/db/schema.sql` | SQLite schema and indexes for `activity_tracker.db` (`activity_events`, `window_sessions`). |
| `src/db/repository.js` | Data access for `activity_tracker.db`: UTC `sqlDate` formatting, event/session recording, dashboard aggregation, and `getActivityWindow` / `getEarliestActivityTime`. |
| `src/db/behaviour-schema.sql` | SQLite schema and indexes for `behavioural_tracker.db` (`behaviour_logs`, `analysis_state`). |
| `src/db/behaviour-repository.js` | Data access for `behavioural_tracker.db`: inserting behavioural episodes, filtering/searching logs, summary aggregations, and checkpoint state. |
| `src/db/memory-schema.sql` | SQLite schema and indexes for `cerebro_memory.db` (`extracted_activities`, `memory_patterns`, `memory_preferences`, `experience_memories`, `memory_relationships`, `memory_state`, `behaviour_predictions`). |
| `src/db/memory-repository.js` | Data access for `cerebro_memory.db`'s 6-stage memory graph: CRUD/upserts for activities, patterns, preferences, experiences, relationship edges, stats, and consolidation state. |
| `src/db/prediction-repository.js` | Data access for `behaviour_predictions`: storing predictions, listing pending evaluations, saving actual outcome evaluations, recording user feedback, stats, and exporting `.jsonl`/`.json` ML datasets. |

### Telemetry Trackers (`src/tracker/`)
| File | Purpose |
| --- | --- |
| `src/tracker/app-normalizer.js` | Normalizes reverse-DNS desktop IDs and executable names (e.g., `com.microsoft.VSCode` → `vscode`, `org.mozilla.firefox` → `firefox`, `Code.exe` → `vscode`) across capture, analysis, retrieval, and UI. |
| `src/tracker/activity-tracker.js` | Polls foreground window/idle/clipboard/network state, opens/closes `window_sessions`, enforces privacy exclusions, filters idle/loopback network noise, and fires `onWindowChange` for live predictions. |
| `src/tracker/system-sampler.js` | OS-specific sampler for Linux (Hyprland, Sway, X11, `/proc`, `wl-paste`/`xclip`, `ss`, Wayland idle monitor) and Windows (`scripts/system-snapshot.ps1`). |
| `src/tracker/input-tracker.js` | Captures keyboard/mouse input batches via `/dev/input/event*` (with Hyprland cursor fallback on Wayland) or `uiohook-napi` on X11/Windows. |
| `src/tracker/screenshot-tracker.js` | Captures deduplicated PNG screenshots to `screenshots/` (`grim`/`gnome-screenshot`/`spectacle` on Wayland, `screenshot-desktop` on X11/Windows), skipping idle or excluded privacy windows. |
| `src/tracker/file-tracker.js` | Watches configured `WATCH_PATHS` via `chokidar` for file creations, modifications, and deletions while ignoring `node_modules`, `screenshots`, `.git`, and SQLite DB files. |

### Behavioural, Memory & Prediction Engines
| File | Purpose |
| --- | --- |
| `src/behaviour/behaviour-analyzer.js` | Segments raw activity into cohesive cross-app behavioural episodes (detecting AI-assisted coding, tutorial follow-alongs, docs+coding, and exact per-app time spent), analyzing via Gemini Vision when configured or rich heuristic synthesis offline. |
| `src/memory/memory-pipeline.js` | Runs Stages 1–5 sequentially (`MemoryConsolidator`): `extractImportantActivities`, `detectPatterns`, `extractPreferences`, `buildExperienceMemories`, and `mapMemoryRelationships`. |
| `src/memory/memory-retriever.js` | Stage 6 (`createMemoryRetriever`): retrieves relevant task experience branches with cross-timeline connections, patterns, and preferences for queries or the active window situation. |
| `src/memory/personal-recall.js` | Builds the CEREBRO Brain Map (`getBrainMap`) across all 3 databases and performs exact, low-noise personal Q&A retrieval (`recall`) for targeted queries (e.g., *"what last task did I do in kitty?"*). |
| `src/prediction/behaviour-predictor.js` | Event-driven `BehaviourPredictor`: retrieves relevant memories on window open, predicts likely objectives/next actions via LLM (or memory-grounded fallback), evaluates actual subsequent behaviour, logs errors, and builds a labelled ML dataset. |

### Web Dashboard (`src/public/`)
| File | Purpose |
| --- | --- |
| `src/public/index.html` | Streamlined 5-tab CEREBRO SPA: **Dashboard**, **Behavioural Log**, **Memory & Brain** (Brain Map + Branch Tree), **Predictions**, and **Ask CEREBRO**. |
| `src/public/app.js` | Client-side logic for live dashboard polling, tab-aware refreshes, interactive SVG Brain Map & Lobe Inspector, Branch Tree visualization, prediction feedback controls, and unified Ask CEREBRO chat with source citations. |
| `src/public/styles.css` | Dark glassmorphic styling, SVG branch-tree connectors, cerebral hemisphere brain-map layout, prediction comparison cards, and responsive layouts. |

### Scripts & Tests (`scripts/`, `test/`)
| File | Purpose |
| --- | --- |
| `scripts/wayland-idle.c` | Native C Wayland helper compiled on demand using `ext-idle-notify-v1` for accurate Wayland idle detection. |
| `scripts/system-snapshot.ps1` | PowerShell helper capturing foreground window, idle time, clipboard, and TCP connections on Windows. |
| `scripts/cleanup-data.js` | One-off maintenance utility to normalize legacy app names and prune loopback `network_activity` rows in existing local SQLite databases. |
| `test/activity-tracker.test.js` | Unit tests for window session tracking, clipboard redaction, excluded apps, `ss` endpoint parsing, and Wayland clipboard MIME selection. |
| `test/behavioural-tracker.test.js` | Tests for the separate `behavioural_tracker.db`, heuristic & Gemini Vision analysis, privacy redaction, checkpointing, and `/api/behaviours*` routes. |
| `test/memory-pipeline.test.js` | Tests for all 6 memory stages, cross-timeline relationship mapping, Gemini experience enrichment, `/api/memory/*` endpoints, and memory-first `askAgent`. |
| `test/behaviour-predictor.test.js` | Tests for window-open prediction triggers, excluded-app skips, accurate/inaccurate evaluation, feedback saving, and `.jsonl` ML dataset export. |
| `test/personal-recall-and-episodes.test.js` | Tests for cross-app episode grouping (VS Code + ChatGPT, YouTube + VS Code), Brain Map API, and exact personal recall (`"what last task did I do in kitty?"`). |
| `test/cleanup-and-normalization.test.js` | Tests for app-name normalization, UTC `sqlDate` preservation, and idle/loopback network filtering. |

---

## Quick Start

1. **System dependencies (Arch Linux / Hyprland)**:
   ```bash
   sudo pacman -S wl-clipboard grim iproute2 wayland wayland-protocols gcc
   ```
   Optional for full Wayland keystroke/click capture:
   ```bash
   sudo usermod -aG input "$USER"
   ```

2. **Install & configure**:
   ```bash
   cp .env.example .env
   npm install
   ```
   Add `GEMINI_API_KEY=your_key_here` to `.env` to enable Gemini Vision analysis, LLM predictions, and Gemini-powered Q&A (without a key, CEREBRO runs using its built-in deterministic heuristic engines).

3. **Run & verify**:
   ```bash
   npm start
   ```
   Open [http://127.0.0.1:3210](http://127.0.0.1:3210).

   Run tests:
   ```bash
   npm test
   ```
