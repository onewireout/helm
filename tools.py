"""Modular local tool registry, adapted from reso/tools.py for OpenAI tool-calling."""
import ast
import difflib
import fnmatch
import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

import memory
import settings

DEFAULT_WORKSPACE = Path(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OVERRIDES_PATH = Path(os.path.dirname(os.path.abspath(__file__))) / "tool_overrides.json"
SCRATCH_DIR = Path(os.path.dirname(os.path.abspath(__file__))) / "scratch"
LARGE_FILE_LINES = 500
INLINE_TOOL_OUTPUT = 6000
MAX_TOOL_OUTPUT = 24000
SUB_CALL_MAX_INPUT = 24000
IGNORE_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "sessions", "memory", "scratch"}

REGISTRY = {}
_RUNTIME = threading.local()


def _load_overrides():
    if not OVERRIDES_PATH.exists():
        return {}
    try:
        data = json.loads(OVERRIDES_PATH.read_text())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_overrides(data):
    tmp = OVERRIDES_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    os.replace(tmp, OVERRIDES_PATH)


def _effective(t, overrides):
    ov = overrides.get(t["name"]) or {}
    summary = ov["summary"] if isinstance(ov.get("summary"), str) else t["summary"]
    destructive = ov["destructive"] if isinstance(ov.get("destructive"), bool) else t["destructive"]
    params = ov["parameters"] if isinstance(ov.get("parameters"), dict) else t["schema"]["function"]["parameters"]
    return {
        "name": t["name"],
        "category": t["category"],
        "destructive": destructive,
        "summary": summary,
        "parameters": params,
        "overridden": bool(ov),
    }


def save_tool_override(name, data):
    if name not in REGISTRY:
        raise ValueError(f"unknown tool: {name}")
    ov = {}
    if isinstance(data.get("summary"), str):
        ov["summary"] = data["summary"]
    if isinstance(data.get("destructive"), bool):
        ov["destructive"] = data["destructive"]
    if isinstance(data.get("parameters"), dict):
        ov["parameters"] = data["parameters"]
    overrides = _load_overrides()
    overrides[name] = ov
    _save_overrides(overrides)
    return _effective(REGISTRY[name], overrides)


def reset_tool_override(name):
    if name not in REGISTRY:
        raise ValueError(f"unknown tool: {name}")
    overrides = _load_overrides()
    overrides.pop(name, None)
    _save_overrides(overrides)
    return _effective(REGISTRY[name], overrides)


def register_tool(name, category, destructive, summary, parameters, preview=None):
    """Decorator to register a tool schema, metadata, and handler in one place."""
    def deco(fn):
        REGISTRY[name] = {
            "name": name,
            "category": category,
            "destructive": destructive,
            "summary": summary,
            "schema": {
                "type": "function",
                "function": {
                    "name": name,
                    "description": summary,
                    "parameters": parameters,
                },
            },
            "handler": fn,
            "preview": preview,
        }
        return fn
    return deco


def list_tools():
    """Metadata and effective schemas for UI tool-toggle and editor."""
    overrides = _load_overrides()
    return [_effective(t, overrides) for t in REGISTRY.values()]


def get_schemas(enabled_names=None):
    """Return OpenAI tool schemas filtered by enabled_names (None = all)."""
    overrides = _load_overrides()
    allowed = set(enabled_names) if enabled_names is not None else None
    out = []
    for name, t in REGISTRY.items():
        if allowed is not None and name not in allowed:
            continue
        eff = _effective(t, overrides)
        out.append({
            "type": "function",
            "function": {
                "name": eff["name"],
                "description": eff["summary"],
                "parameters": eff["parameters"],
            },
        })
    return out


def is_destructive(name):
    t = REGISTRY.get(name)
    if not t:
        return False
    overrides = _load_overrides()
    return _effective(t, overrides)["destructive"]


def _resolve(raw_path, workspace=None):
    root = Path(workspace).expanduser() if workspace else DEFAULT_WORKSPACE
    p = Path(raw_path or ".").expanduser()
    return p if p.is_absolute() else (root / p).resolve()


def _offload_output(text, label="output"):
    """Write oversized tool output to a scratch file so the model can inspect it on demand."""
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(label or "output")).strip("._")[:40] or "output"
    fname = f"{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}_{safe}.txt"
    fp = SCRATCH_DIR / fname
    fp.write_text(text, encoding="utf-8", errors="replace")
    return fp


def _cap(text, label="output", inline_limit=None):
    limit = inline_limit or INLINE_TOOL_OUTPUT
    if len(text) <= limit:
        return text
    half = limit // 2 - 120
    line_count = text.count("\n") + 1
    try:
        fp = _offload_output(text, label=label)
        note = (
            f"\n\n... [offloaded {len(text)} chars ({line_count} lines) to {fp}"
            f" — use read_file or search_files to inspect] ...\n\n"
        )
    except Exception:
        note = f"\n\n... [truncated {len(text) - limit} chars] ...\n\n"
    return f"{text[:half]}{note}{text[-half:]}"


def _run_syntax_cmd(cmd, timeout=5):
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except Exception:
        return ""
    if res.returncode == 0:
        return ""
    err = (res.stderr or res.stdout or "").strip().splitlines()
    detail = " | ".join(err[:3]) if err else f"exit code {res.returncode}"
    return f" — syntax error: {detail[:240]}"


def _syntax_note(path):
    """Run a fast post-edit syntax check based on file extension."""
    p = Path(path)
    ext = p.suffix.lower()
    if ext == ".py":
        try:
            ast.parse(p.read_text(errors="replace"))
        except SyntaxError as e:
            return f" — syntax error at line {e.lineno}: {e.msg}"
        except Exception:
            return ""
        return ""
    if ext == ".json":
        try:
            json.loads(p.read_text(errors="replace"))
        except json.JSONDecodeError as e:
            return f" — JSON syntax error at line {e.lineno}, col {e.colno}: {e.msg}"
        except Exception:
            return ""
        return ""
    if ext in (".js", ".mjs", ".cjs") and shutil.which("node"):
        return _run_syntax_cmd(["node", "--check", str(p)])
    if ext in (".sh", ".bash") and shutil.which("bash"):
        return _run_syntax_cmd(["bash", "-n", str(p)])
    return ""


def _parse_args(arguments):
    if isinstance(arguments, str):
        return json.loads(arguments) if arguments.strip() else {}
    return arguments or {}


def preview_tool(name, arguments, workspace=None):
    """Build a concise human-readable preview for approval cards."""
    t = REGISTRY.get(name)
    if not t:
        return f"Unknown tool: {name}"
    try:
        args = _parse_args(arguments)
    except Exception as e:
        return f"Invalid arguments JSON: {e}\n{arguments}"
    if t["preview"]:
        try:
            return t["preview"](args, workspace)
        except Exception as e:
            return f"(preview error: {e})\n{json.dumps(args, indent=2)}"
    return json.dumps(args, indent=2)


def call_tool(name, arguments, workspace=None, context=None):
    t = REGISTRY.get(name)
    if not t:
        return f"error: unknown tool '{name}'"
    prev = getattr(_RUNTIME, "context", None)
    _RUNTIME.context = context or {}
    try:
        args = _parse_args(arguments)
        return t["handler"](args, workspace)
    except Exception as e:
        return f"error running {name}: {e}"
    finally:
        _RUNTIME.context = prev


# --- Read-only tools (auto-executed) ---

@register_tool(
    name="outline_file",
    category="read",
    destructive=False,
    summary="List classes and functions in a source file with their starting line numbers.",
    parameters={
        "type": "object",
        "properties": {"path": {"type": "string", "description": "Path to the source file."}},
        "required": ["path"],
    },
)
def outline_file(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    if not p.is_file():
        return f"error: not a file: {p}"
    text = p.read_text(errors="replace")
    lines = text.splitlines()
    out = []
    if p.suffix == ".py":
        try:
            tree = ast.parse(text)
            for node in ast.walk(tree):
                if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
                    kind = "class" if isinstance(node, ast.ClassDef) else "def"
                    out.append((node.lineno, f"L{node.lineno}: {kind} {node.name}"))
            out.sort()
            return "\n".join(line for _, line in out) or f"(no definitions in {len(lines)} lines)"
        except SyntaxError:
            pass
    pat = re.compile(r"^\s*(?:export\s+)?(?:async\s+)?(?:function|class|def|fn|struct|impl)\s+\w+")
    for idx, line in enumerate(lines, 1):
        if pat.match(line):
            out.append(f"L{idx}: {line.strip()}")
    return _cap("\n".join(out) or f"(no outline matches in {len(lines)} lines)")


@register_tool(
    name="read_file",
    category="read",
    destructive=False,
    summary=(
        f"Read a text file from disk, optionally limited to a line range. Files over {LARGE_FILE_LINES} "
        "lines without a range return an outline instead; pass start_line/end_line to read ranges."
    ),
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "File path (relative to workspace or absolute)."},
            "start_line": {"type": "integer", "description": "First line to read (1-indexed)."},
            "end_line": {"type": "integer", "description": "Last line to read (inclusive)."},
            "line_numbers": {"type": "boolean", "description": "Prefix lines with 1-indexed numbers (default true)."},
        },
        "required": ["path"],
    },
)
def read_file(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    if not p.is_file():
        return f"error: not a file: {p}"
    lines = p.read_text(errors="replace").splitlines()
    start_line = args.get("start_line")
    end_line = args.get("end_line")
    line_numbers = args.get("line_numbers", True)
    if start_line is None and end_line is None and len(lines) > LARGE_FILE_LINES:
        return f"{p} has {len(lines)} lines (> {LARGE_FILE_LINES}). Outline:\n" + outline_file({"path": str(p)}, workspace)
    s = max(1, int(start_line or 1))
    e = min(len(lines), int(end_line or len(lines)))
    if line_numbers:
        chunk = [f"{i}\t{lines[i - 1]}" for i in range(s, e + 1)]
    else:
        chunk = lines[s - 1:e]
    is_scratch = p.resolve().parent == SCRATCH_DIR.resolve()
    limit = MAX_TOOL_OUTPUT if (is_scratch or start_line is not None or end_line is not None) else INLINE_TOOL_OUTPUT
    return _cap("\n".join(chunk), label=p.name, inline_limit=limit)


@register_tool(
    name="list_directory",
    category="read",
    destructive=False,
    summary="List files and subdirectories directly inside a directory (non-recursive).",
    parameters={
        "type": "object",
        "properties": {"path": {"type": "string", "description": "Directory path (default: workspace)."}},
        "required": [],
    },
)
def list_directory(args, workspace=None):
    p = _resolve(args.get("path", "."), workspace)
    if not p.is_dir():
        return f"error: not a directory: {p}"
    entries = []
    for item in sorted(p.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower())):
        if item.name in IGNORE_DIRS:
            continue
        entries.append(item.name + ("/" if item.is_dir() else ""))
    return _cap("\n".join(entries) or "(empty)")


@register_tool(
    name="glob_files",
    category="read",
    destructive=False,
    summary="Find files matching a glob pattern (e.g. '**/*.py').",
    parameters={
        "type": "object",
        "properties": {
            "pattern": {"type": "string", "description": "Glob pattern."},
            "path": {"type": "string", "description": "Directory to search under."},
        },
        "required": ["pattern"],
    },
)
def glob_files(args, workspace=None):
    root = _resolve(args.get("path", "."), workspace)
    if not root.is_dir():
        return f"error: not a directory: {root}"
    pattern = args.get("pattern", "*") or "*"
    norm_pat = pattern[3:] if pattern.startswith("**/") else pattern
    hits = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in IGNORE_DIRS)
        rel_dir = Path(dirpath).relative_to(root)
        for fn in sorted(filenames):
            rel = fn if str(rel_dir) == "." else str(rel_dir / fn)
            if fnmatch.fnmatch(rel, pattern) or fnmatch.fnmatch(fn, norm_pat):
                hits.append(rel)
                if len(hits) >= 200:
                    hits.append("... (limit 200 reached)")
                    return _cap("\n".join(hits), label="glob")
    return _cap("\n".join(hits) or "(no matches)", label="glob")


@register_tool(
    name="search_files",
    category="read",
    destructive=False,
    summary="Search for a regex or text pattern across files under a directory.",
    parameters={
        "type": "object",
        "properties": {
            "pattern": {"type": "string", "description": "Regex or text pattern."},
            "path": {"type": "string", "description": "Directory or file to search (default: workspace)."},
            "context": {"type": "integer", "description": "Context lines around each match (0-10, default 2)."},
        },
        "required": ["pattern"],
    },
)
def search_files(args, workspace=None):
    root = _resolve(args.get("path", "."), workspace)
    pattern = args.get("pattern", "")
    if not pattern:
        return "error: pattern is required"
    ctx = max(0, min(10, int(args.get("context") if args.get("context") is not None else 2)))

    if shutil.which("rg"):
        cmd = [
            "rg", "--no-heading", "--line-number", "--color=never",
            "--max-filesize=512K", "--max-count=60",
        ]
        if ctx > 0:
            cmd.extend(["-C", str(ctx)])
        for d in sorted(IGNORE_DIRS):
            cmd.extend(["--glob", f"!{d}/**"])
        cmd.extend(["--", pattern, str(root)])
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        except subprocess.TimeoutExpired:
            return "error: search timed out after 15s (try a narrower path)"
        if res.returncode == 1:
            return "(no matches)"
        if res.returncode == 2:
            return f"error: invalid regex or search error: {(res.stderr or '').strip()}"
        lines = (res.stdout or "").splitlines()
        if len(lines) > 300:
            lines = lines[:300] + ["... (output capped at 300 lines; narrow your path or pattern)"]
        # Make paths relative to root when searching a directory
        out = "\n".join(lines)
        if root.is_dir():
            prefix = str(root).rstrip("/") + "/"
            out = out.replace(prefix, "")
        else:
            out = out.replace(str(root), root.name)
        return _cap(out or "(no matches)", label="search")

    try:
        rx = re.compile(pattern)
    except re.error as e:
        return f"error: invalid regex: {e}"
    results = []
    if root.is_file():
        walk_iter = [(root.parent, [], [root.name])]
    elif root.is_dir():
        walk_iter = os.walk(root)
    else:
        return f"error: path not found: {root}"

    for dirpath, dirnames, filenames in walk_iter:
        dirnames[:] = sorted(d for d in dirnames if d not in IGNORE_DIRS)
        for fn in sorted(filenames):
            fp = Path(dirpath) / fn
            try:
                if fp.stat().st_size > 512_000:
                    continue
                lines = fp.read_text(errors="strict").splitlines()
            except (OSError, UnicodeDecodeError):
                continue
            for idx, line in enumerate(lines):
                if rx.search(line):
                    lo = max(0, idx - ctx)
                    hi = min(len(lines), idx + ctx + 1)
                    rel = fp.name if root.is_file() else fp.relative_to(root)
                    block = [f"{rel}:{j + 1}: {lines[j]}" for j in range(lo, hi)]
                    results.append("\n".join(block))
                    if len(results) >= 60:
                        results.append("... (limit 60 matches reached)")
                        return _cap("\n---\n".join(results), label="search")
    return _cap("\n---\n".join(results) or "(no matches)", label="search")


@register_tool(
    name="get_file_info",
    category="read",
    destructive=False,
    summary="Get metadata about a file: size in bytes, last-modified time, and line count.",
    parameters={
        "type": "object",
        "properties": {"path": {"type": "string", "description": "Path to the file."}},
        "required": ["path"],
    },
)
def get_file_info(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    try:
        st = p.stat()
    except Exception as e:
        return f"error getting info for {p}: {e}"
    try:
        line_count = sum(1 for _ in open(p, errors="replace"))
    except Exception:
        line_count = "unknown"
    mtime = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(st.st_mtime))
    return f"path: {p}\nsize: {st.st_size} bytes\nmodified: {mtime}\nlines: {line_count}"


@register_tool(
    name="sub_call",
    category="read",
    destructive=False,
    summary="Run an isolated LLM sub-call over a file slice or text block without polluting main context.",
    parameters={
        "type": "object",
        "properties": {
            "prompt": {"type": "string", "description": "Focused question or extraction instruction."},
            "path": {"type": "string", "description": "Optional file path (or scratch file) to pass as context."},
            "start_line": {"type": "integer", "description": "Optional 1-indexed start line when reading path."},
            "end_line": {"type": "integer", "description": "Optional 1-indexed end line when reading path."},
            "text": {"type": "string", "description": "Optional inline text context if path is not provided."},
        },
        "required": ["prompt"],
    },
)
def sub_call(args, workspace=None):
    ctx = getattr(_RUNTIME, "context", None) or {}
    engine_url = (ctx.get("engine_url") or "").rstrip("/")
    model = ctx.get("model") or ""
    if not engine_url or not model:
        return "error: sub_call requires an active engine_url and model"

    prompt = (args.get("prompt") or "").strip()
    if not prompt:
        return "error: prompt is required"

    parts = []
    if args.get("path"):
        p = _resolve(args["path"], workspace)
        if not p.is_file():
            return f"error: not a file: {p}"
        lines = p.read_text(errors="replace").splitlines()
        s = max(1, int(args.get("start_line") or 1))
        e = min(len(lines), int(args.get("end_line") or len(lines)))
        parts.append(f"# {p} (lines {s}-{e} of {len(lines)})\n" + "\n".join(lines[s - 1 : e]))
    if args.get("text"):
        parts.append(str(args["text"]))

    slice_text = "\n\n".join(parts)
    if len(slice_text) > SUB_CALL_MAX_INPUT:
        slice_text = (
            slice_text[:SUB_CALL_MAX_INPUT]
            + f"\n\n... [input truncated at {SUB_CALL_MAX_INPUT} chars; pass start_line/end_line to chunk]"
        )

    user_content = f"{prompt}\n\n---\nContext:\n{slice_text}" if slice_text else prompt
    is_glimmer = "glimmer" in (model or "").lower()
    body = {
        "model": model,
        "stream": False,
        "temperature": 0.2,
        "max_tokens": 1024,
        "chat_template_kwargs": (
            {"reasoning_effort": "low"} if is_glimmer else {"enable_thinking": False}
        ),
        "messages": [
            {
                "role": "system",
                "content": (
                    "You are an isolated sub-call helper. Answer the prompt concisely "
                    "and accurately using ONLY the provided context. Do not invent details."
                ),
            },
            {"role": "user", "content": user_content},
        ],
    }
    if is_glimmer:
        body["reasoning_budget_tokens"] = 192
        body["reasoning_budget_message"] = "Stop thinking now and answer concisely."
    req = urllib.request.Request(
        engine_url + "/v1/chat/completions",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            resp = json.loads(r.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        return f"error: sub_call HTTP {e.code}: {err_body or e.reason}"

    choice = (resp.get("choices") or [{}])[0]
    content = ((choice.get("message") or {}).get("content") or "").strip()
    return _cap(content or "(empty sub_call response)", label="sub_call")


@register_tool(
    name="memory_save",
    category="memory",
    destructive=False,
    summary="Create or update a persistent topic memory (index is auto-generated from description).",
    parameters={
        "type": "object",
        "properties": {
            "name": {"type": "string", "description": "Short slug name, e.g. 'user-preferences' or 'node-152-setup'."},
            "description": {"type": "string", "description": "Single-line summary (<= 120 chars) shown in the memory index."},
            "content": {"type": "string", "description": "Full markdown body of the memory."},
            "pinned": {"type": "boolean", "description": "If true, always include full content in system prompt (use sparingly)."},
        },
        "required": ["name", "description", "content"],
    },
)
def memory_save(args, workspace=None):
    try:
        res = memory.save_memory(
            args.get("name"),
            args.get("description"),
            args.get("content"),
            pinned=bool(args.get("pinned", False)),
        )
        return f"Saved memory '{res['name']}' ({res['description']})"
    except ValueError as e:
        return f"error: {e}"


@register_tool(
    name="memory_read",
    category="memory",
    destructive=False,
    summary="Read the full content of a persistent topic memory by name.",
    parameters={
        "type": "object",
        "properties": {"name": {"type": "string", "description": "Memory slug name from the Memory Index."}},
        "required": ["name"],
    },
)
def memory_read(args, workspace=None):
    try:
        mem = memory.read_memory(args.get("name"))
    except ValueError as e:
        return f"error: {e}"
    if not mem:
        return f"error: memory '{args.get('name')}' not found"
    return f"# {mem['name']} ({mem['updated']})\n_{mem['description']}_\n\n{mem['content']}"


@register_tool(
    name="memory_delete",
    category="memory",
    destructive=False,
    summary="Delete an outdated or incorrect persistent topic memory.",
    parameters={
        "type": "object",
        "properties": {"name": {"type": "string", "description": "Memory slug name to delete."}},
        "required": ["name"],
    },
)
def memory_delete(args, workspace=None):
    try:
        ok = memory.delete_memory(args.get("name"))
    except ValueError as e:
        return f"error: {e}"
    return f"Deleted memory '{args.get('name')}'" if ok else f"error: memory '{args.get('name')}' not found"


@register_tool(
    name="memory_search",
    category="memory",
    destructive=False,
    summary="Search persistent memories by keyword across names, descriptions, and content.",
    parameters={
        "type": "object",
        "properties": {"query": {"type": "string", "description": "Space-separated keywords to match."}},
        "required": ["query"],
    },
)
def memory_search(args, workspace=None):
    hits = memory.search_memories(args.get("query"))
    if not hits:
        return "No matching memories."
    lines = []
    for m in hits[:15]:
        lines.append(f"- {m['name']} ({m['updated']}): {m['description']}\n  {m['content'][:200]}")
    return "\n".join(lines)


# --- Mutating & execution tools (approval required) ---

def _diff_preview(old_text, new_text, label):
    diff = list(difflib.unified_diff(
        old_text.splitlines(), new_text.splitlines(),
        fromfile=f"a/{label}", tofile=f"b/{label}", lineterm="",
    ))
    return "\n".join(diff[:120]) if diff else "(no changes)"


def _preview_write(args, workspace):
    p = _resolve(args.get("path"), workspace)
    content = args.get("content", "")
    if p.is_file():
        old = p.read_text(errors="replace")
        return f"OVERWRITE {p}\n\n" + _diff_preview(old, content, p.name)
    lines = content.splitlines()
    head = "\n".join(lines[:40])
    if len(lines) > 40:
        head += f"\n... ({len(lines) - 40} more lines)"
    return f"CREATE {p} ({len(content)} chars)\n\n{head}"


@register_tool(
    name="write_file",
    category="write",
    destructive=True,
    summary="Write text to a file, creating it if needed or overwriting it if it exists.",
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Path to the file to write."},
            "content": {"type": "string", "description": "Full text content to write."},
        },
        "required": ["path", "content"],
    },
    preview=_preview_write,
)
def write_file(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    content = args.get("content", "")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content)
    return f"Wrote {len(content)} chars to {p}{_syntax_note(p)}"


def _preview_edit(args, workspace):
    p = _resolve(args.get("path"), workspace)
    old_t = args.get("old_text", "")
    new_t = args.get("new_text", "")
    if p.is_file():
        text = p.read_text(errors="replace")
        if text.count(old_t) == 1:
            return f"EDIT {p}\n\n" + _diff_preview(text, text.replace(old_t, new_t, 1), p.name)
    return f"EDIT {p}\n--- old ---\n{old_t}\n+++ new +++\n{new_t}"


@register_tool(
    name="edit_file",
    category="write",
    destructive=True,
    summary="Replace an exact substring in a file with new text (must match exactly once).",
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Path to the file to edit."},
            "old_text": {"type": "string", "description": "Exact text to find (must match once)."},
            "new_text": {"type": "string", "description": "Replacement text."},
        },
        "required": ["path", "old_text", "new_text"],
    },
    preview=_preview_edit,
)
def edit_file(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    if not p.is_file():
        return f"error: not a file: {p}"
    text = p.read_text()
    old_t = args.get("old_text", "")
    new_t = args.get("new_text", "")
    count = text.count(old_t)
    if count == 0:
        return f"error: old_text not found in {p}"
    if count > 1:
        return f"error: old_text matches {count} times in {p}, must match exactly once"
    p.write_text(text.replace(old_t, new_t, 1))
    return f"Edited {p}{_syntax_note(p)}"


def _preview_multi_edit(args, workspace):
    p = _resolve(args.get("path"), workspace)
    edits = args.get("edits") or []
    if p.is_file():
        text = p.read_text(errors="replace")
        cur = text
        for ed in edits:
            old_t = ed.get("old_text", "")
            if cur.count(old_t) != 1:
                return f"MULTI_EDIT {p} ({len(edits)} edits)\n{json.dumps(edits, indent=2)}"
            cur = cur.replace(old_t, ed.get("new_text", ""), 1)
        return f"MULTI_EDIT {p} ({len(edits)} edits)\n\n" + _diff_preview(text, cur, p.name)
    return f"MULTI_EDIT {p}\n{json.dumps(edits, indent=2)}"


@register_tool(
    name="multi_edit",
    category="write",
    destructive=True,
    summary="Apply multiple exact-substring replacements to a file atomically in one call.",
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Path to the file to edit."},
            "edits": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "old_text": {"type": "string"},
                        "new_text": {"type": "string"},
                    },
                    "required": ["old_text", "new_text"],
                },
            },
        },
        "required": ["path", "edits"],
    },
    preview=_preview_multi_edit,
)
def multi_edit(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    if not p.is_file():
        return f"error: not a file: {p}"
    text = p.read_text()
    original = text
    edits = args.get("edits") or []
    for i, ed in enumerate(edits):
        old_t = ed.get("old_text", "")
        new_t = ed.get("new_text", "")
        count = text.count(old_t)
        if count == 0:
            return f"error: edit {i} old_text not found in {p}, no changes written"
        if count > 1:
            return f"error: edit {i} old_text matches {count} times in {p}; no changes written"
        text = text.replace(old_t, new_t, 1)
    if text == original:
        return f"No changes to {p}"
    p.write_text(text)
    return f"Applied {len(edits)} edits to {p}{_syntax_note(p)}"


def _preview_replace_lines(args, workspace):
    p = _resolve(args.get("path"), workspace)
    s, e = args.get("start_line"), args.get("end_line")
    new_t = args.get("new_text", "")
    return f"REPLACE LINES {s}-{e} in {p}\n\n{new_t}"


@register_tool(
    name="replace_lines",
    category="write",
    destructive=True,
    summary="Replace a 1-indexed inclusive range of lines in a file with new text.",
    parameters={
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Path to the file."},
            "start_line": {"type": "integer", "description": "First line (1-indexed, inclusive)."},
            "end_line": {"type": "integer", "description": "Last line (1-indexed, inclusive)."},
            "new_text": {"type": "string", "description": "Replacement text (empty deletes range)."},
        },
        "required": ["path", "start_line", "end_line", "new_text"],
    },
    preview=_preview_replace_lines,
)
def replace_lines(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    if not p.is_file():
        return f"error: not a file: {p}"
    lines = p.read_text().splitlines(keepends=True)
    start_line = int(args["start_line"])
    end_line = int(args["end_line"])
    new_text = args.get("new_text", "")
    start = start_line - 1
    if start < 0 or start > len(lines) or end_line < start_line - 1:
        return f"error: invalid line range {start_line}-{end_line} for {p} ({len(lines)} lines)"
    new_lines = [line + "\n" for line in new_text.splitlines()] if new_text else []
    lines[start:end_line] = new_lines
    p.write_text("".join(lines))
    return f"Replaced lines {start_line}-{end_line} in {p}{_syntax_note(p)}"


@register_tool(
    name="delete_file",
    category="write",
    destructive=True,
    summary="Delete a file or an empty directory.",
    parameters={
        "type": "object",
        "properties": {"path": {"type": "string", "description": "Path to delete."}},
        "required": ["path"],
    },
    preview=lambda a, w: f"DELETE {_resolve(a.get('path'), w)}",
)
def delete_file(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    if p.is_dir():
        p.rmdir()
    else:
        p.unlink()
    return f"Deleted {p}"


@register_tool(
    name="move_file",
    category="write",
    destructive=True,
    summary="Move or rename a file or directory.",
    parameters={
        "type": "object",
        "properties": {
            "src": {"type": "string", "description": "Current path."},
            "dst": {"type": "string", "description": "New path."},
        },
        "required": ["src", "dst"],
    },
    preview=lambda a, w: f"MOVE\n  from: {_resolve(a.get('src'), w)}\n  to:   {_resolve(a.get('dst'), w)}",
)
def move_file(args, workspace=None):
    src = _resolve(args.get("src"), workspace)
    dst = _resolve(args.get("dst"), workspace)
    dst.parent.mkdir(parents=True, exist_ok=True)
    os.rename(src, dst)
    return f"Moved {src} to {dst}"


@register_tool(
    name="make_directory",
    category="write",
    destructive=True,
    summary="Create a directory, including any missing parent directories.",
    parameters={
        "type": "object",
        "properties": {"path": {"type": "string", "description": "Directory path to create."}},
        "required": ["path"],
    },
    preview=lambda a, w: f"MKDIR {_resolve(a.get('path'), w)}",
)
def make_directory(args, workspace=None):
    p = _resolve(args.get("path"), workspace)
    p.mkdir(parents=True, exist_ok=True)
    return f"Created {p}"


@register_tool(
    name="run_command",
    category="exec",
    destructive=True,
    summary="Run a shell command and return its combined stdout/stderr.",
    parameters={
        "type": "object",
        "properties": {
            "command": {"type": "string", "description": "Shell command to run."},
            "path": {"type": "string", "description": "Working directory (default: workspace)."},
        },
        "required": ["command"],
    },
    preview=lambda a, w: f"cwd: {_resolve(a.get('path', '.'), w)}\n$ {a.get('command', '')}",
)
def run_command(args, workspace=None):
    cwd = _resolve(args.get("path", "."), workspace)
    cmd = args.get("command", "")
    if not cmd.strip():
        return "error: empty command"
    try:
        result = subprocess.run(
            cmd, shell=True, cwd=str(cwd), capture_output=True, text=True, timeout=60,
        )
    except subprocess.TimeoutExpired:
        return "error: command timed out after 60s"
    output = ((result.stdout or "") + (result.stderr or "")).strip() or "(no output)"
    return _cap(f"exit code: {result.returncode}\n{output}", label="run_command")


@register_tool(
    name="speak",
    category="audio",
    destructive=False,
    summary=(
        "Speak a short, natural message aloud to the user via Qwen3-TTS "
        "(and optionally save a .wav file). Keep spoken text concise and conversational "
        "(1-3 sentences, no markdown, code blocks, or file paths). Uses the user's "
        "configured voice and style unless overridden."
    ),
    parameters={
        "type": "object",
        "properties": {
            "text": {
                "type": "string",
                "description": "Plain spoken text to say aloud (no markdown or code).",
            },
            "voice": {
                "type": "string",
                "description": "Optional speaker/voice name override (defaults to user's selected voice).",
            },
            "instructions": {
                "type": "string",
                "description": "Optional style/emotion delivery instruction (e.g. 'calm and warm', 'excited').",
            },
            "language": {
                "type": "string",
                "description": "Optional language override (defaults to user's selected language).",
            },
            "save_path": {
                "type": "string",
                "description": "Optional workspace-relative path to also save the generated .wav file.",
            },
        },
        "required": ["text"],
    },
)
def speak_tool(args, workspace=None):
    text = str(args.get("text") or "").strip()
    if not text:
        return "error: empty text"
    save_path = str(args.get("save_path") or "").strip()
    if save_path:
        tts_cfg = settings.load().get("tts") or settings.DEFAULT_TTS
        target = (tts_cfg.get("url") or settings.DEFAULT_TTS["url"]).rstrip("/")
        body = {
            "input": text,
            "voice": str(args.get("voice") or tts_cfg.get("voice") or "vivian"),
            "response_format": "wav",
        }
        lang = args.get("language") if args.get("language") is not None else tts_cfg.get("language")
        if isinstance(lang, str) and lang.strip() and lang.strip().lower() != "auto":
            body["language"] = lang.strip()
        instr = args.get("instructions") if args.get("instructions") is not None else tts_cfg.get("instructions")
        if isinstance(instr, str) and instr.strip():
            body["instructions"] = instr.strip()
        for k in ("temperature", "top_k", "top_p", "repetition_penalty", "seed"):
            val = tts_cfg.get(k)
            if val is not None and val != "":
                body[k] = val
        req = urllib.request.Request(
            target + "/v1/audio/speech",
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                audio = r.read()
        except Exception as e:
            return f"error: tts request failed: {e}"
        dst = _resolve(save_path, workspace)
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes(audio)
        return f"Spoke and saved WAV to {dst} ({len(audio) // 1024} KB)"
    return f"Spoken aloud ({len(text)} chars)"
