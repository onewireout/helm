#!/usr/bin/env python3
"""Local LLM workbench server: static UI, llama-server proxy, agent loop, and presets."""
import json
import os
import ssl
import struct
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import agent
import memory
import presets
import sessions
import settings
import tools

PORT = int(os.environ.get("HELM_PORT", os.environ.get("CHAT_PORT", "8090")))
HOST = os.environ.get("HELM_HOST", os.environ.get("CHAT_HOST", "0.0.0.0"))
ROOT = os.path.dirname(os.path.abspath(__file__))
CERT = os.path.join(ROOT, "tls", "cert.pem")
KEY = os.path.join(ROOT, "tls", "key.pem")

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
}


def _engine_url():
    return settings.load().get("engine_url") or settings.DEFAULT_ENGINE


def _tts_url():
    return ((settings.load().get("tts") or {}).get("url") or settings.DEFAULT_TTS["url"]).rstrip("/")


def _stt_url():
    return ((settings.load().get("stt") or {}).get("url") or settings.DEFAULT_STT["url"]).rstrip("/")


def _proxy_get(url, timeout=5):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return r.read()


_GGUF_META_CACHE = {}
_GGUF_SCALAR_SIZES = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}


def _gguf_meta(path):
    """Read block_count / expert counts from a local GGUF header (cached by path+mtime)."""
    if not path or not os.path.isfile(path):
        return None
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return None
    cached = _GGUF_META_CACHE.get(path)
    if cached and cached[0] == mtime:
        return cached[1]
    info = {}
    try:
        with open(path, "rb") as f:
            if f.read(4) != b"GGUF":
                return None
            f.seek(4, 1)  # version
            _n_tensors, n_kv = struct.unpack("<QQ", f.read(16))

            def rstr():
                n = struct.unpack("<Q", f.read(8))[0]
                return f.read(n).decode("utf-8", "replace")

            def skip(t):
                if t == 8:
                    f.seek(struct.unpack("<Q", f.read(8))[0], 1)
                elif t == 9:
                    at, an = struct.unpack("<IQ", f.read(12))
                    if at in _GGUF_SCALAR_SIZES:
                        f.seek(_GGUF_SCALAR_SIZES[at] * an, 1)
                    else:
                        for _ in range(an):
                            skip(at)
                else:
                    f.seek(_GGUF_SCALAR_SIZES[t], 1)

            for _ in range(n_kv):
                k = rstr()
                t = struct.unpack("<I", f.read(4))[0]
                if k.endswith(".block_count") and t in (4, 5):
                    info["n_layers"] = struct.unpack("<I" if t == 4 else "<i", f.read(4))[0]
                elif k.endswith(".expert_count") and t in (4, 5):
                    info["n_experts"] = struct.unpack("<I" if t == 4 else "<i", f.read(4))[0]
                elif k.endswith(".expert_used_count") and t in (4, 5):
                    info["n_experts_used"] = struct.unpack("<I" if t == 4 else "<i", f.read(4))[0]
                else:
                    skip(t)
                if "n_layers" in info and ("n_experts" in info or len(info) >= 3):
                    pass
    except Exception:
        return None
    _GGUF_META_CACHE[path] = (mtime, info or None)
    return info or None


def _enrich_models(raw_bytes):
    """Attach local GGUF layer/expert counts to /v1/models JSON when available."""
    try:
        data = json.loads(raw_bytes)
        for m in data.get("data") or []:
            args = ((m.get("status") or {}).get("args")) or []
            mpath = None
            for flag in ("--model", "-m"):
                if flag in args:
                    idx = args.index(flag)
                    if idx + 1 < len(args):
                        mpath = args[idx + 1]
                        break
            gmeta = _gguf_meta(mpath)
            if gmeta:
                meta = m.setdefault("meta", {})
                meta.update(gmeta)
        return json.dumps(data).encode()
    except Exception:
        return raw_bytes


COMPACT_SYSTEM = (
    "You are producing a forward-looking execution brief to replace older conversation turns, "
    "NOT a narrative summary of past steps. Do not recount completed work or pleasantries; "
    "select only what is needed for future execution and user steering.\n\n"
    "Structure the brief with these exact sections:\n"
    "1. **Task & User Steering**: Near-verbatim copy of the user's core task(s), "
    "preferences, constraints, and any steering feedback.\n"
    "2. **Current Focus & Next Steps**: What is currently in progress, active intentions, "
    "planned next steps, and any ruled-out approaches.\n"
    "3. **Plan, Done Criteria & Pointers**: Remaining decomposed plan, requirements for "
    "considering the task complete, and exact pointers/facts needed next (file paths, "
    "symbol names, endpoints, commands, values, open errors). Omit already-completed details "
    "unless directly required for upcoming steps."
)


VOICE_TOOLS_HINT = (
    "[VOICE MODE] The user spoke their latest message via speech-to-text "
    "(be forgiving of minor transcription typos). They are working hands-free: "
    "use the `speak` tool to briefly narrate key actions/findings and give your "
    "answer aloud in 1-3 natural, conversational sentences (no markdown, code, "
    "or file paths in spoken text). Put any detailed code or output in your written reply."
)
VOICE_PLAIN_HINT = (
    "[VOICE MODE] The user spoke their latest message via speech-to-text "
    "(be forgiving of minor transcription typos). Your reply will be read aloud, "
    "so keep it concise and conversational."
)


def _inject_system_note(payload, note):
    if not note:
        return
    msgs = list(payload.get("messages") or [])
    if msgs and msgs[0].get("role") == "system":
        base = (msgs[0].get("content") or "").rstrip()
        msgs[0] = {**msgs[0], "content": f"{base}\n\n{note}" if base else note}
    else:
        msgs.insert(0, {"role": "system", "content": note})
    payload["messages"] = msgs


def _inject_memories(payload):
    block = memory.build_prompt_block()
    if not block:
        return
    _inject_system_note(payload, block)


def _compact_messages(engine, model, messages):
    """Distill older conversation messages into a forward-looking execution brief."""
    parts = []
    for m in messages:
        role = (m.get("role") or "user").upper()
        content = (m.get("content") or "").strip()
        tool_calls = m.get("tool_calls") or []
        tc_lines = []
        for tc in tool_calls:
            fn = tc.get("function") or {}
            name = fn.get("name") or "tool"
            args = fn.get("arguments") or ""
            tc_lines.append(f"[tool_call: {name}({args})]")
        combined = "\n".join(p for p in [content, "\n".join(tc_lines)] if p)
        if combined:
            parts.append(f"{role}:\n{combined}")
    transcript = "\n\n---\n\n".join(parts)
    if len(transcript) > 100000:
        transcript = (
            transcript[:20000]
            + "\n\n... [middle of trace omitted to fit compaction window] ...\n\n"
            + transcript[-80000:]
        )
    is_glimmer = "glimmer" in (model or "").lower()
    body = {
        "model": model,
        "stream": False,
        "temperature": 0.2,
        "max_tokens": 1536,
        "chat_template_kwargs": (
            {"reasoning_effort": "low"} if is_glimmer else {"enable_thinking": False}
        ),
        "messages": [
            {"role": "system", "content": COMPACT_SYSTEM},
            {"role": "user", "content": f"Produce the execution brief from this trace:\n\n{transcript}"},
        ],
    }
    if is_glimmer:
        body["reasoning_budget_tokens"] = 256
        body["reasoning_budget_message"] = "Stop thinking now and write the execution brief."
    req = urllib.request.Request(
        engine.rstrip("/") + "/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=180) as r:
        resp = json.loads(r.read().decode("utf-8", errors="replace"))
    choice = (resp.get("choices") or [{}])[0]
    summary = ((choice.get("message") or {}).get("content") or "").strip()
    if not summary:
        raise RuntimeError("engine returned empty summary")
    return {"summary": summary, "usage": resp.get("usage") or {}}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, obj):
        self._send(code, json.dumps(obj).encode(), "application/json")

    def _read_json(self):
        length = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(length))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/cert":
            if os.path.isfile(CERT):
                with open(CERT, "rb") as f:
                    self._send(200, f.read(), "application/x-x509-ca-cert")
            else:
                self._send(404, b"cert not found", "text/plain")
            return

        if path == "/api/memories":
            self._json(200, memory.list_memories())
            return

        if path.startswith("/api/memories/"):
            mname = urllib.parse.unquote(path[len("/api/memories/"):])
            try:
                item = memory.read_memory(mname)
            except ValueError as e:
                self._json(400, {"error": str(e)})
                return
            if not item:
                self._json(404, {"error": "memory not found"})
                return
            self._json(200, item)
            return

        if path == "/api/presets":
            try:
                self._json(200, presets.load(settings.active_node()))
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if path == "/api/models":
            try:
                raw = _proxy_get(_engine_url() + "/v1/models")
                self._send(200, _enrich_models(raw), "application/json")
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if path == "/api/props":
            try:
                self._send(200, _proxy_get(_engine_url() + "/props"), "application/json")
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if path == "/api/slots":
            try:
                self._send(200, _proxy_get(_engine_url() + "/slots"), "application/json")
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if path == "/api/test-engine":
            qs = urllib.parse.parse_qs(parsed.query)
            target = (qs.get("url") or [_engine_url()])[0].strip().rstrip("/")
            try:
                raw = _proxy_get(target + "/v1/models", timeout=4)
                data = json.loads(raw)
                count = len(data.get("data") or [])
                self._json(200, {"ok": True, "url": target, "models": count})
            except Exception as e:
                self._json(200, {"ok": False, "url": target, "error": str(e)})
            return

        if path == "/api/tts/health":
            qs = urllib.parse.parse_qs(parsed.query)
            target = (qs.get("url") or [_tts_url()])[0].strip().rstrip("/")
            try:
                raw = _proxy_get(target + "/health", timeout=4)
                body = raw.decode("utf-8", errors="replace").strip()
                loaded_mode = None
                try:
                    hdata = json.loads(body)
                    if isinstance(hdata, dict):
                        loaded_mode = hdata.get("loaded_mode")
                except Exception:
                    pass
                voices = []
                try:
                    vraw = _proxy_get(target + "/v1/audio/voices", timeout=4)
                    vdata = json.loads(vraw)
                    if isinstance(vdata, dict):
                        voices = vdata.get("voices") or vdata.get("data") or []
                    elif isinstance(vdata, list):
                        voices = vdata
                except Exception:
                    pass
                self._json(200, {
                    "ok": True,
                    "url": target,
                    "health": body,
                    "loaded_mode": loaded_mode,
                    "voices": voices,
                })
            except Exception as e:
                self._json(200, {"ok": False, "url": target, "error": str(e)})
            return

        if path == "/api/tts/voices":
            try:
                self._send(200, _proxy_get(_tts_url() + "/v1/audio/voices", timeout=5), "application/json")
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if path == "/api/stt/health":
            qs = urllib.parse.parse_qs(parsed.query)
            target = (qs.get("url") or [_stt_url()])[0].strip().rstrip("/")
            try:
                raw = _proxy_get(target + "/health", timeout=4)
                hdata = json.loads(raw.decode("utf-8", errors="replace"))
                self._json(200, {"ok": True, "url": target, **(hdata if isinstance(hdata, dict) else {})})
            except Exception as e:
                self._json(200, {"ok": False, "url": target, "error": str(e)})
            return

        if path == "/api/tools":
            self._json(200, tools.list_tools())
            return

        if path == "/api/model-files":
            self._json(200, presets.model_files(settings.active_node()))
            return

        if path == "/api/settings":
            try:
                self._json(200, settings.load())
            except Exception as e:
                self._json(500, {"error": str(e)})
            return

        if path == "/api/tuning-presets":
            self._json(200, settings.load_tuning_presets())
            return

        if path == "/api/sessions":
            self._json(200, sessions.list_sessions())
            return

        if path.startswith("/api/sessions/"):
            sid = path[len("/api/sessions/"):]
            try:
                data = sessions.load(sid)
            except ValueError as e:
                self._json(400, {"error": str(e)})
                return
            if data is None:
                self._json(404, {"error": "session not found"})
            else:
                self._json(200, data)
            return

        if path == "/":
            path = "/index.html"
        full = os.path.normpath(os.path.join(ROOT, path.lstrip("/")))
        if not full.startswith(ROOT) or not os.path.isfile(full):
            self._send(404, b"not found", "text/plain")
            return
        ext = os.path.splitext(full)[1]
        with open(full, "rb") as f:
            self._send(200, f.read(), MIME.get(ext, "application/octet-stream"))

    def do_POST(self):
        if self.path == "/api/presets":
            data = self._read_json()
            try:
                node = settings.active_node()
                self._json(200, presets.apply(data, node.get("url") or _engine_url(), node=node))
            except Exception as e:
                self._json(500, {"ok": False, "detail": str(e)})
            return

        if self.path == "/api/settings":
            data = self._read_json()
            try:
                self._json(200, settings.save(data))
            except Exception as e:
                self._json(500, {"error": str(e)})
            return

        if self.path == "/api/tuning-presets":
            data = self._read_json()
            try:
                self._json(200, settings.save_tuning_presets(data))
            except Exception as e:
                self._json(500, {"error": str(e)})
            return

        if self.path.startswith("/api/tools/"):
            tname = urllib.parse.unquote(self.path[len("/api/tools/"):])
            data = self._read_json()
            try:
                self._json(200, tools.save_tool_override(tname, data))
            except ValueError as e:
                self._json(404, {"error": str(e)})
            except Exception as e:
                self._json(400, {"error": str(e)})
            return

        if self.path == "/api/tool-approval":
            data = self._read_json()
            ok = agent.resolve_approval(
                data.get("run_id", ""),
                data.get("id", ""),
                data.get("approved", False),
                data.get("reason", ""),
            )
            self._json(200 if ok else 404, {"ok": ok})
            return

        if self.path == "/api/memories":
            data = self._read_json()
            try:
                self._json(200, memory.save_memory(
                    data.get("name"),
                    data.get("description"),
                    data.get("content"),
                    pinned=bool(data.get("pinned", False)),
                ))
            except ValueError as e:
                self._json(400, {"error": str(e)})
            except Exception as e:
                self._json(500, {"error": str(e)})
            return

        if self.path.startswith("/api/sessions/"):
            sid = self.path[len("/api/sessions/"):]
            data = self._read_json()
            try:
                self._json(200, sessions.save(sid, data))
            except Exception as e:
                self._json(400, {"error": str(e)})
            return

        if self.path == "/api/compact":
            data = self._read_json()
            model = str(data.get("model") or "").strip()
            messages = data.get("messages") or []
            if not model or not isinstance(messages, list) or not messages:
                self._json(400, {"error": "model and non-empty messages required"})
                return
            try:
                self._json(200, _compact_messages(_engine_url(), model, messages))
            except urllib.error.HTTPError as e:
                body = e.read().decode("utf-8", errors="replace")
                self._json(502, {"error": f"engine HTTP {e.code}: {body or e.reason}"})
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if self.path == "/api/tts/unload":
            data = self._read_json() if int(self.headers.get("Content-Length", 0)) else {}
            target = str(data.get("url") or _tts_url()).strip().rstrip("/")
            req = urllib.request.Request(target + "/unload", data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=15) as r:
                    self._send(200, r.read(), "application/json")
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if self.path == "/api/stt/unload":
            data = self._read_json() if int(self.headers.get("Content-Length", 0)) else {}
            target = str(data.get("url") or _stt_url()).strip().rstrip("/")
            req = urllib.request.Request(target + "/unload", data=b"{}", headers={"Content-Type": "application/json"}, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=15) as r:
                    self._send(200, r.read(), "application/json")
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if self.path.startswith("/api/stt/transcribe"):
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            stt_cfg = settings.load().get("stt") or settings.DEFAULT_STT
            target = (qs.get("url") or [stt_cfg.get("url") or settings.DEFAULT_STT["url"]])[0].strip().rstrip("/")
            lang = (qs.get("language") or [stt_cfg.get("language") or "en"])[0].strip()
            length = int(self.headers.get("Content-Length", 0))
            if length <= 0:
                self._json(400, {"error": "empty audio payload"})
                return
            audio_bytes = self.rfile.read(length)
            dest = target + "/transcribe?language=" + urllib.parse.quote(lang)
            req = urllib.request.Request(
                dest,
                data=audio_bytes,
                headers={"Content-Type": self.headers.get("Content-Type") or "audio/wav"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=120) as r:
                    self._send(200, r.read(), "application/json")
            except urllib.error.HTTPError as e:
                err_body = e.read().decode("utf-8", errors="replace")
                self._json(502, {"error": f"stt HTTP {e.code}: {err_body or e.reason}"})
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if self.path == "/api/tts/custom-voices":
            data = self._read_json()
            target = str(data.pop("url", "") or _tts_url()).strip().rstrip("/")
            req = urllib.request.Request(
                target + "/v1/audio/custom-voices",
                data=json.dumps(data).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    self._send(200, r.read(), "application/json")
            except urllib.error.HTTPError as e:
                err_body = e.read().decode("utf-8", errors="replace")
                self._json(e.code, {"error": err_body or e.reason})
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if self.path == "/api/tts/speech":
            data = self._read_json()
            text = str(data.get("input") or "").strip()
            if not text:
                self._json(400, {"error": "input text required"})
                return
            tts_cfg = settings.load().get("tts") or settings.DEFAULT_TTS
            target = str(data.pop("url", "") or tts_cfg.get("url") or settings.DEFAULT_TTS["url"]).strip().rstrip("/")
            mode = str(data.get("mode") or "").strip().lower()
            body = {
                "input": text,
                "response_format": str(data.get("response_format") or "wav"),
            }
            if mode:
                body["mode"] = mode
            if mode != "voicedesign":
                body["voice"] = str(data.get("voice") or tts_cfg.get("voice") or "vivian")
            lang = data.get("language") if "language" in data else tts_cfg.get("language")
            if isinstance(lang, str) and lang.strip() and lang.strip().lower() != "auto":
                body["language"] = lang.strip()
            instr = data.get("instructions") if "instructions" in data else tts_cfg.get("instructions")
            if isinstance(instr, str) and instr.strip():
                body["instructions"] = instr.strip()
            for k in ("temperature", "top_k", "top_p", "repetition_penalty", "seed", "max_new_tokens"):
                val = data.get(k) if k in data else tts_cfg.get(k)
                if val is not None and val != "":
                    body[k] = val
            req = urllib.request.Request(
                target + "/v1/audio/speech",
                data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            try:
                with urllib.request.urlopen(req, timeout=180) as r:
                    ctype = r.headers.get("Content-Type") or ("audio/pcm" if body["response_format"] == "pcm" else "audio/wav")
                    if body["response_format"] == "pcm":
                        self.send_response(200)
                        self.send_header("Content-Type", ctype)
                        self.send_header("Cache-Control", "no-store")
                        self.send_header("Connection", "close")
                        self.end_headers()
                        try:
                            while True:
                                chunk = r.read(4096)
                                if not chunk:
                                    break
                                self.wfile.write(chunk)
                                self.wfile.flush()
                        except (BrokenPipeError, ConnectionResetError):
                            pass
                        self.close_connection = True
                        return
                    audio = r.read()
                self._send(200, audio, ctype)
            except urllib.error.HTTPError as e:
                err_body = e.read().decode("utf-8", errors="replace")
                self._json(502, {"error": f"tts HTTP {e.code}: {err_body or e.reason}"})
            except Exception as e:
                self._json(502, {"error": str(e)})
            return

        if self.path != "/api/chat":
            self._json(404, {"error": "unknown endpoint"})
            return

        payload = self._read_json()
        use_tools = bool(payload.pop("enable_tools", False))
        enabled_tools = payload.pop("enabled_tools", None)
        workspace = payload.pop("workspace", None) or settings.load().get("workspace")
        via_voice = bool(payload.pop("via_voice", False))
        payload["stream"] = True
        engine = _engine_url()

        if via_voice:
            _inject_system_note(payload, VOICE_TOOLS_HINT if use_tools else VOICE_PLAIN_HINT)

        if use_tools:
            _inject_memories(payload)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                def emit(chunk):
                    self.wfile.write(chunk)
                    self.wfile.flush()
                agent.stream_chat(
                    engine,
                    payload,
                    emit,
                    enabled_tools=enabled_tools,
                    workspace=workspace,
                    compact_fn=_compact_messages,
                )
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as e:
                try:
                    self.wfile.write(f"data: {json.dumps({'error': str(e)})}\n\ndata: [DONE]\n\n".encode())
                    self.wfile.flush()
                except Exception:
                    pass
            self.close_connection = True
            return

        req = urllib.request.Request(
            engine.rstrip("/") + "/v1/chat/completions",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        try:
            upstream = urllib.request.urlopen(req, timeout=600)
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", errors="replace")
            self._json(502, {"error": f"engine HTTP {e.code}: {body or e.reason}"})
            return
        except Exception as e:
            self._json(502, {"error": str(e)})
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(f"data: {json.dumps({'request_payload': payload})}\n\n".encode())
            self.wfile.flush()
            for line in upstream:
                self.wfile.write(line)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            upstream.close()
        self.close_connection = True

    def do_DELETE(self):
        if self.path.startswith("/api/tts/custom-voices/"):
            vname = urllib.parse.quote(urllib.parse.unquote(self.path[len("/api/tts/custom-voices/"):]), safe="")
            req = urllib.request.Request(_tts_url() + "/v1/audio/custom-voices/" + vname, method="DELETE")
            try:
                with urllib.request.urlopen(req, timeout=15) as r:
                    self._send(200, r.read(), "application/json")
            except urllib.error.HTTPError as e:
                err_body = e.read().decode("utf-8", errors="replace")
                self._json(e.code, {"error": err_body or e.reason})
            except Exception as e:
                self._json(502, {"error": str(e)})
            return
        if self.path.startswith("/api/memories/"):
            mname = urllib.parse.unquote(self.path[len("/api/memories/"):])
            try:
                ok = memory.delete_memory(mname)
                self._json(200 if ok else 404, {"ok": ok})
            except ValueError as e:
                self._json(400, {"error": str(e)})
            return
        if self.path.startswith("/api/tools/"):
            tname = urllib.parse.unquote(self.path[len("/api/tools/"):])
            try:
                self._json(200, tools.reset_tool_override(tname))
            except ValueError as e:
                self._json(404, {"error": str(e)})
            return
        if self.path.startswith("/api/sessions/"):
            sid = self.path[len("/api/sessions/"):]
            try:
                ok = sessions.delete(sid)
                self._json(200 if ok else 404, {"ok": ok})
            except ValueError as e:
                self._json(400, {"error": str(e)})
            return
        self._json(404, {"error": "unknown endpoint"})


if __name__ == "__main__":
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    scheme = "http"
    if "--no-tls" not in sys.argv and os.path.isfile(CERT) and os.path.isfile(KEY):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(CERT, KEY)
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
        scheme = "https"
    print(f"helm workbench on {scheme}://{HOST}:{PORT} -> engine {_engine_url()}", flush=True)
    httpd.serve_forever()
