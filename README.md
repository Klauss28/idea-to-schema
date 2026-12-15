# Idea-to-Architecture Pipeline (n8n)

Message your personal Telegram bot an idea → get back a structured concept dump + a Mermaid
architecture diagram → the whole thing is saved as an Obsidian-compatible markdown note.

**No AI key needed.** By default (LLM settings empty) the *template engine* builds the note
and the diagram from the idea's own words: summary, components, questions to decide, next
steps, and a flowchart. Set an OpenAI-compatible LLM in `.env` (a local Ollama needs no key)
and the same pipeline uses AI for richer concepts instead. Only the Telegram bot is required.

```
REFINE: <clear idea>    → sharpen and structure it (build-ready concept)
EXPLORE: <vague idea>   → expand into 3 directions, trade-offs, recommendation
anything else           → one-line usage hint
```

## Example

Message: `REFINE: self-hosted uptime monitor for my homelab with Telegram alerts and a status page`

The template engine (no AI) writes a summary, the components, questions to decide and next steps, plus this diagram:

```mermaid
flowchart TD
  user(("User"))
  core["Self-hosted uptime monitor for my homelab"]
  user --> core
  p1>"Telegram alerts"]
  core --> p1
  p1 -.-> user
  p2[/"Status page"/]
  user --> p2
  p2 --> core
```

Pipeline per message:

```mermaid
flowchart TD
  subgraph tg["Telegram"]
    user(("You"))
  end
  subgraph host["Docker host (n8n)"]
    poll["Schedule trigger (30s poll)"] --> fetch["getUpdates + offset ack"]
    fetch --> parse["Filter own chat id, parse REFINE:/EXPLORE:"]
    parse --> sw{"LLM configured?"}
    sw -->|"no (default)"| tpl["Template engine: concept + diagram, no AI"]
    sw -->|yes| llm["LLM: concept"]
    llm --> gem["LLM: Mermaid diagram (1 retry)"]
    tpl --> out["Compose markdown + chunked replies"]
    gem --> out
  end
  subgraph ext["Optional LLM"]
    llmapi["Ollama (local) / OpenRouter / Groq"]
  end
  user -.-> fetch
  llm --> llmapi
  gem --> llmapi
  out -->|"sendMessage (split at 4096)"| user
  out -->|"file write"| notes[("./ideas/*.md → Obsidian")]
```

---

## Repository layout

| Path | What |
|---|---|
| `docker-compose.yml` | n8n `2.28.7` (pinned), timezone Europe/Tirane, named volume + `./ideas` bind mount |
| `.env.example` | every variable documented — copy to `.env` |
| `workflows/idea_pipeline.json` | main workflow (generated — see "Editing the prompts") |
| `workflows/error_handler.json` | error workflow: any failure → Telegram message to you |
| `workflows/selftest.json` | credential-free smoke test (Code nodes, timezone, file write) |
| `prompts/*.md` | canonical system prompts (REFINE / EXPLORE / Mermaid) |
| `scripts/build_workflows.js` | regenerates the workflow JSON, embedding `prompts/*.md` |
| `tests/run_tests.js` | unit tests for the parsing/validation/chunking logic *inside* the shipped JSON |
| `tests/e2e/` | end-to-end test: the real workflows in a throwaway n8n against a mock Telegram + mock LLM |
| `ideas/` | output folder — point Obsidian sync at it |

## Prerequisites

Docker with Compose. This project was built on Windows with Docker CE inside a WSL2 distro
(`FedoraLinux-42`), not Docker Desktop, so the commands below run from a WSL shell:

```bash
wsl -d FedoraLinux-42
sudo -i          # or prefix docker commands with sudo
cd "/mnt/c/path/to/idea-to-schema"
```

If you install Docker Desktop later, the exact same `docker compose` commands work from
PowerShell in the project folder — nothing in the stack is WSL-specific. The Docker service in
the WSL distro is `enabled`, but WSL itself only runs while a WSL shell/VM is up — after a
reboot, open the distro (or run any `wsl -d FedoraLinux-42` command) to bring Docker back.

## Setup — exact steps

### 1. Configure and start

```bash
cp .env.example .env
# edit .env: generate N8N_ENCRYPTION_KEY (openssl rand -hex 24); the LLM settings can
# stay empty (no AI needed)
docker compose up -d
```

Open http://localhost:5678 and create the owner account (any email/password — it is local).

Import the three workflows into n8n:

```bash
docker compose exec n8n n8n import:workflow --input=/data/workflows/error_handler.json
docker compose exec n8n n8n import:workflow --input=/data/workflows/idea_pipeline.json
docker compose exec n8n n8n import:workflow --input=/data/workflows/selftest.json
```

### 2. Create the Telegram bot

1. In Telegram, message **@BotFather** → `/newbot` → pick a name and a username.
2. Copy the token (`1234567890:AA...`) into `TELEGRAM_BOT_TOKEN` in `.env`.
3. Optional but recommended: `/setjoingroups` → Disable (the bot never needs groups).

### 3. Get your chat id

1. Send any message (e.g. `hi`) to your new bot.
2. Open in a browser: `https://api.telegram.org/bot<YOUR_TOKEN>/getUpdates`
3. Read `result[0].message.chat.id` — a number like `123456789`.
4. Put it into `TELEGRAM_CHAT_ID` in `.env`. **The workflow silently ignores every other chat**,
   so this must be right or the bot answers nobody.

### 4. Optional: an AI engine

Skip this step to run without AI: leave `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL` empty and
every idea goes through the template engine (frontmatter `engine: template`). To use AI, set
one OpenAI-compatible endpoint; it writes both the concept and the diagram:

- **Ollama, local, no key**: `LLM_BASE_URL=http://host.docker.internal:11434/v1`,
  `LLM_MODEL=<model name from "ollama list">`, `LLM_API_KEY` empty.
  `host.docker.internal` points at the machine running Docker (here: the WSL distro; the
  compose file maps it via `extra_hosts`). So this URL works when Ollama runs **inside the
  WSL distro** (or on the Proxmox host) and listens on all interfaces (`OLLAMA_HOST=0.0.0.0`).
  If Ollama runs on **Windows** instead, the container can't reach it this way under WSL's
  default NAT networking: use the Windows IP seen from WSL (`ip route | grep default`, it can
  change after a reboot) with `OLLAMA_HOST=0.0.0.0` set on Windows, or switch WSL to mirrored
  networking. *Not tested yet: Ollama is not installed.*
- **OpenRouter**: key at https://openrouter.ai/keys, `LLM_BASE_URL=https://openrouter.ai/api/v1`,
  a `:free` model, e.g. `meta-llama/llama-3.3-70b-instruct:free`.
- **Groq**: key at https://console.groq.com, `LLM_BASE_URL=https://api.groq.com/openai/v1`,
  `LLM_MODEL=llama-3.3-70b-versatile`.

`IDEA_ENGINE=template` forces the template engine even when an LLM is set. A key containing
`placeholder` counts as not set.

There are **no n8n credential entries to create** — all secrets are read from `.env` via `$env`
expressions (see "Design decisions"). After editing `.env`:

```bash
docker compose up -d --force-recreate
```

### 5. Publish (activate) and send the first message

n8n 2.x replaced the old "Active" toggle with **Publish**.

1. In the n8n UI open **Error Handler (Telegram notify)** → click **Publish**. This is
   required: n8n 2.x refuses to run an unpublished error workflow (the log says
   `Workflow "ErrNotifyTelegrm" is not active and cannot be executed`) and failures go unreported.
2. Open **Idea Pipeline (Telegram -> concept + Mermaid -> Obsidian)** → click **Publish**.
   (Don't publish before the real token is in `.env` — the poller would just error every 30 s.)

CLI alternative for both:

```bash
docker compose exec n8n n8n publish:workflow --id=ErrNotifyTelegrm
docker compose exec n8n n8n publish:workflow --id=IdeaPipelineMain
docker compose restart n8n
```
3. Send your bot:

   ```
   REFINE: self-hosted uptime monitor for my homelab with Telegram alerts and a status page
   ```

4. Within ~30 s you get an "accepted" ack, then the concept, the Mermaid block and a new file
   in `ideas/` (seconds with the template engine, 1–3 min with an LLM).

## ⚠️ Polling behavior when the laptop is off

The trigger is **long-poll-free `getUpdates` every 30 s** — no webhook, no public IP, no tunnel.
Consequences you must know:

- Messages sent while the laptop/n8n is **off are held by Telegram for roughly 24 hours**.
  Within that window they are picked up on the next poll after startup (possibly as a burst).
  Messages older than Telegram's retention for un-fetched updates are **gone**.
- The pipeline **acknowledges a message to Telegram immediately after parsing it** (offset
  advance). If the run then fails mid-way (e.g. LLM quota), the message is **not retried** —
  you get an error notification on Telegram instead, and you re-send the idea. This is
  deliberate: it prevents duplicate LLM calls and infinite retry loops.
- Never run the bot token in two places at once (`getUpdates` conflicts).

## How the main workflow works

1. **Poll Telegram (30s)** → **Get Offset** (offset kept in workflow static data) → **Fetch
   Telegram Updates** (`getUpdates`, 15 s timeout, 3 tries).
2. **Parse Messages** — drops non-text updates and any chat but yours; parses
   `REFINE:`/`EXPLORE:` case-insensitively, tolerating missing/extra spaces and multiline ideas.
3. **Ack Updates** — immediately advances the server-side offset so a slow LLM run can't cause
   the next 30 s poll to process the same message twice (static data is only saved when an
   execution *finishes*, so without this a 2-minute run would guarantee duplicates).
4. Usage branch replies with a one-liner. Otherwise you get an ack message, then
   **Use LLM?** picks the engine. **Template Concept (no AI)** builds the concept and a
   flowchart from the idea text (core subject, then the parts after "with/and/,"; storage
   drawn as a cylinder, pages/dashboards reached by the user, alerts pointing back to the user)
   and goes straight to step 6. With an LLM, the mode-specific system prompt is sent to
   `$LLM_BASE_URL/chat/completions` (180 s timeout, 2 tries).
5. **LLM: Generate Diagram** is called on the same endpoint with the Mermaid contract prompt
   (90 s timeout). The response is defensively unfenced and must start with a known diagram
   type; on garbage it retries **once** with a corrective preamble. Both diagram nodes are
   `continueOnError`: if the diagram fails, you still get the full concept plus a
   "diagram generation failed" note.
6. **Compose Output** builds the markdown note (frontmatter: created/mode/idea + `####` headers
   + ` ```mermaid ` block) and writes it to `/data/ideas/` (= `./ideas/`), then the concept is
   sent in ≤3 900-char chunks and the Mermaid block as a separate message.

Every external HTTP node has an explicit timeout; any unhandled failure triggers the error
workflow, which Telegrams you the workflow name, failing node, error and execution id.

## Design decisions

- **Secrets via `$env`, not n8n credential entries.** The spec required that no workflow JSON
  ever needs editing to plug in keys. Reading `TELEGRAM_BOT_TOKEN`, `LLM_*` from
  `.env` (compose `env_file`) means the *only* place you ever touch is `.env`. It also keeps the
  LLM provider-agnostic: swapping OpenRouter→Groq→local Ollama is a two-line `.env` change. The
  trade-off (env vars are visible to everything in the container) is acceptable for a
  single-user, single-purpose instance; `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` is set explicitly.
- **Hand-rolled polling instead of n8n's Telegram Trigger** — the built-in trigger is
  webhook-only, which the constraints rule out.
- **n8n pinned to `2.28.7`** (current most-patched minor at build time). n8n minor releases
  regularly change node behavior; bump deliberately, not via `latest`.
- **`N8N_RESTRICT_FILE_ACCESS_TO=/data/ideas`** — n8n 2.x denies disk access by default; this
  allows exactly the one folder the pipeline writes, nothing else.
- **Telegram messages are sent as plain text** (no `parse_mode`) — LLM output with stray `_`/`*`
  would randomly fail Telegram's Markdown parser. The Mermaid message contains literal
  ``` fences, so it pastes straight into Obsidian.
- **Code nodes are task-runner-safe** (no `Buffer`, no `this.helpers`) because n8n 2.x executes
  Code nodes in an isolated runner. File content goes through the Convert-to-File node instead.
- **Workflow JSON is generated** by `scripts/build_workflows.js` — prompts stay canonical in
  `prompts/`, and unit tests read the functions back out of the shipped JSON so logic can't
  drift between docs and deployment.
- **Failed idea = notify + resend** rather than automatic replay (see polling section).

## Editing the prompts

`prompts/*.md` are the canonical copies. After editing, regenerate + re-import (workflow ids
are stable, so this updates in place — n8n keeps the activation state; verify in the UI):

```bash
docker run --rm --entrypoint node -v "$PWD:/proj" -w /proj n8nio/n8n:2.28.7 scripts/build_workflows.js
docker compose exec n8n n8n import:workflow --input=/data/workflows/idea_pipeline.json
docker compose restart n8n   # make the running instance reload the workflow
```

## Tests & selftest

```bash
# unit tests (keyword parsing, mermaid validation, 4096-chunking) — no stack needed:
docker run --rm --entrypoint node -v "$PWD:/proj" -w /proj n8nio/n8n:2.28.7 tests/run_tests.js

# end-to-end smoke test WITHOUT credentials (Code nodes, timezone, file write):
docker compose stop n8n
docker compose run --rm n8n execute --id SelfTestPipeline
docker compose up -d
cat ideas/.selftest.md   # should exist; safe to delete
```

(The one-off `run` avoids a task-broker port clash with the running server; `n8n execute` can
only start workflows that have an Execute Workflow trigger, which is why the selftest has one
and the main pipeline can't be CLI-executed.)

**Full end-to-end test, no tokens needed** (~6 min). Starts a throwaway n8n (own compose
project `idea-e2e`, own volume, notes go to `tests/e2e/out/`; the real stack is not touched),
imports and publishes the shipped workflows, and lets the 30 s schedule process messages
from `tests/e2e/mock_server.js`, which fakes the Telegram Bot API and an OpenAI-compatible
LLM. This works because the workflow reads `TELEGRAM_API_BASE` (unset in real use = the real
Telegram API). Phases: template engine (stranger ignored, usage hint, 2 ideas, no duplicates),
LLM engine (diagram retry, 4096 split), diagram failure fallback, and the error handler.

```bash
sudo sh tests/e2e/run_e2e.sh
```

## Gotchas / troubleshooting

- **Manual test runs in the editor don't persist the Telegram offset** (n8n static data only
  saves for *active* production executions). Manually executing the main workflow can therefore
  re-read old updates — harmless, but don't be surprised.
- **First activation may replay up to ~24 h of pending messages** you sent while inactive.
- A single Telegram message caps at 4 096 chars; the concept dump is chunked, but a Mermaid
  diagram bigger than one message (won't happen within the 25-node prompt contract) would fail
  that one send and notify you.
- If login misbehaves on plain HTTP from another LAN device, that's what
  `N8N_SECURE_COOKIE=false` is already set for.
- The startup log line "Failed to start Python task runner … Python 3 is missing" is harmless —
  the pipeline only uses JavaScript Code nodes, and the JS runner registers fine.
- Logs: `docker compose logs -f n8n`.

## Later: migrating to Proxmox

All state lives in exactly three places: `.env`, the `n8n_data` volume, and `./ideas/`.

1. On the laptop: `docker compose down`, then
   `docker run --rm -v ideatoschemaproj_n8n_data:/from -v "$PWD:/to" alpine tar czf /to/n8n_data.tgz -C /from .`
   (check the volume name with `docker volume ls`).
2. Copy the project folder (including `.env` and `n8n_data.tgz`) into an LXC/VM with Docker.
3. Restore the volume: create it (`docker volume create <project>_n8n_data`) and untar into it
   with the reverse of the command above, then `docker compose up -d`.
4. Because `N8N_ENCRYPTION_KEY` travels in `.env`, the instance comes up with its database,
   accounts and workflows intact. Point Obsidian sync at the new `ideas/` location.
5. Same rule as always: make sure the old instance is *stopped* before the new one polls
   Telegram.

## Verification status (built 2026-07-07)

Verified live on this machine, **without any credentials**:

- `docker compose up` → n8n 2.28.7 healthy, `/healthz` OK.
- All 3 workflow JSONs imported via `n8n import:workflow` with no node errors, and listed back.
- Selftest workflow executed end-to-end in the real container: task-runner Code node, timezone
  (Europe/Tirane offset in the frontmatter), Convert-to-File, and a physical write appearing in
  `./ideas/` on Windows.
- 29/29 unit tests passed (now 43/43 after the 2026-12-08 template engine) against the functions embedded in the shipped `idea_pipeline.json`.

**Not verifiable without credentials** (placeholder keys in `.env`): the live Telegram
poll/ack/reply loop, the LLM calls (request shapes follow the documented APIs), the
error-workflow Telegram notification, and Telegram-side behaviors like the ~24 h update
retention. First real run = follow "Setup" step 5.

### 2026-12-11: end-to-end test inside n8n

Ran the shipped workflows inside n8n 2.28.7 (published, driven by the 30 s schedule) against a
mock Telegram + mock LLM (`tests/e2e/`). Fixed on the way:

- n8n 2.x will not run an **unpublished error workflow**: setup step 5 now publishes it.
- `host.docker.internal` did not resolve (plain Linux Docker engine): added `extra_hosts`.
- README: "Active" toggle → "Publish"; Ollama URL caveats; LLM retry wait 10 s → 5 s (n8n's cap).

Also checked: every diagram the pipeline wrote, plus 20 template diagrams from awkward ideas
(quotes, brackets, colons, `#`, emoji, Albanian letters), parse with the real Mermaid 11 parser.

**Still not tested:** the real Telegram API and a real LLM (no bot token, Ollama not installed),
and rendering inside Obsidian itself.

### 2026-12-08: no-AI template engine

Gemini was removed (the optional LLM now writes the diagram too), the LLM became optional, and
the template engine was added. Checked: 43/43 unit tests (template output, OpenAI-shaped
diagram responses), the build script's expression guard, and the `Use LLM?` switch for empty,
placeholder, Ollama and forced-template settings. **Not yet checked inside a running n8n**:
re-import `workflows/idea_pipeline.json` (Setup step 1) and send one `REFINE:` message.
