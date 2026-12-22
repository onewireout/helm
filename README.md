# Helm

A minimal, self-contained local LLM agent harness and web workbench built with **zero third-party dependencies** — just Python's standard library on the backend and vanilla HTML/CSS/JS on the frontend.

> **Note:** This repo is shared **as-is for reference**, so other builders can browse how a complete local harness is wired together. It is not actively maintained and isn't packaged as a turnkey, one-click install.
>
> Some hooks in the code (remote SSH `llama-server` preset management, plus optional TTS/STT endpoints) reflect capabilities built for my own multi-machine setup. Those external services aren't included here—the code is left in place to show how they integrate.

## Features

- **Streaming agent loop** with OpenAI-compatible tool calling and interactive approve/deny prompts for mutating or shell commands
- **Built-in local tools** with large-output offloading to `scratch/`, diff previews, and optional syntax checks
- **Persistent topic memory** stored as plain Markdown files under `memory/`
- **Session persistence** stored as JSON under `sessions/`
- **Per-model profiles & sampling controls** via `settings.json`
- **Multi-node & preset editor** for `llama-server` `presets.ini` (local or over SSH, with backup and pre-flight validation)
- **Inspector** for token logprobs and generation metadata
- **Voice hooks (optional)** for external TTS and STT servers (including a `speak` tool for voice mode)

## Repository Map

### Backend (Python stdlib)
| File | What it does |
| --- | --- |
| `server.py` | HTTP/HTTPS server (`HELM_HOST`, `HELM_PORT`, default `0.0.0.0:8090`). Serves static UI files and proxies requests to `llama-server`, TTS/STT endpoints, and internal APIs. |
| `agent.py` | Streaming SSE tool-calling loop (`MAX_ROUNDS = 20`) with a thread-safe approval gate that blocks destructive/command tool calls until approved or denied in the UI. |
| `tools.py` | Modular tool registry and implementations: file reading/outlining (`read_file`, `outline_file`, `list_directory`, `glob_files`, `search_files`, `get_file_info`), edits (`write_file`, `edit_file`, `multi_edit`, `replace_lines`, `delete_file`, `move_file`, `make_directory`), `run_command`, `sub_call`, memory CRUD/search (`memory_save`, `memory_read`, `memory_delete`, `memory_search`), and `speak`. |
| `memory.py` | Reads/writes/searches topic memories as Markdown files under `memory/`. |
| `sessions.py` | Saves, loads, lists, and deletes chat sessions as JSON files under `sessions/`. |
| `settings.py` | Manages `settings.json` (engine URL, nodes, workspace root, TTS/STT config, default and per-model prompts/tools/sampling params) and named tuning presets. |
| `presets.py` | Parses, serializes, backs up, pre-flight checks, and applies `llama-server` `presets.ini` files (local `systemctl` or remote SSH). |

### Frontend (Vanilla JS / HTML / CSS)
| File | What it does |
| --- | --- |
| `index.html` / `style.css` | Main UI shell and styling. |
| `app.js` | Chat UI, SSE stream handling, tool approval cards, and context compaction trigger. |
| `views.js` | View switching between main UI panels. |
| `markdown.js` | Lightweight client-side Markdown renderer. |
| `inspector.js` | Token logprobs and alternative-token inspector. |
| `memory.js` | UI panel for browsing and managing saved memories. |
| `sessions.js` | UI panel for saving, switching, and deleting chat sessions. |
| `settings.js` | Settings editor for engine URL, nodes, workspace, tools, system prompts, and sampling parameters. |
| `presets.js` | UI editor for `llama-server` presets. |
| `voice.js` | Optional client integration for an external TTS server. |
| `stt.js` | Optional client integration for microphone capture and an external STT server. |

## What You'd Need to Run It

1. **Python 3** (no `pip install` required).
2. **An OpenAI-compatible local inference server** (built around `llama.cpp`'s `llama-server`).
3. **Config:** copy `settings.example.json` to `settings.json` and update `engine_url`, `nodes`, and `workspace` to match your machine.
4. **Start the server:**
   ```bash
   python3 server.py
   ```
   By default it listens on `http://0.0.0.0:8090` (override with `HELM_HOST` / `HELM_PORT`).
5. **Optional:**
   - **HTTPS (for browser microphone access):** place `cert.pem` and `key.pem` inside `tls/`.
   - **Presets editor:** expects a `llama-server` binary and a `presets.ini` path (configured in `presets.py` or per-node in `settings.json`).
   - **Voice (TTS/STT):** expects separate HTTP servers compatible with the endpoints proxied in `server.py`. These are optional and not included in this repo.

## License

[MIT](LICENSE)
