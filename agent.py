"""Streaming tool-calling loop with interactive approval for mutating/command tools."""
import json
import threading
import urllib.error
import urllib.request
import uuid

import tools

MAX_ROUNDS = 20
APPROVAL_TIMEOUT = 600
_MAX_ARG_LEN = 400
_MAX_ARG_STR = 200
_MAX_TOOL_OUT = 800

_LOCK = threading.Lock()
_PENDING = {}


def _sse(obj):
    return f"data: {json.dumps(obj)}\n\n".encode()


def resolve_approval(run_id, tool_call_id, approved, reason=""):
    """Unblock a waiting tool call with the user's approve/deny decision."""
    with _LOCK:
        entry = _PENDING.get((run_id, tool_call_id))
    if not entry:
        return False
    entry["approved"] = bool(approved)
    entry["reason"] = (reason or "").strip()
    entry["event"].set()
    return True


def _wait_for_approval(run_id, tc_id):
    ev = threading.Event()
    entry = {"event": ev, "approved": False, "reason": ""}
    key = (run_id, tc_id)
    with _LOCK:
        _PENDING[key] = entry
    try:
        signaled = ev.wait(timeout=APPROVAL_TIMEOUT)
        if not signaled:
            return False, "approval timed out"
        return entry["approved"], entry["reason"]
    finally:
        with _LOCK:
            _PENDING.pop(key, None)


def _accumulate_tool_calls(tc_map, deltas):
    for tc in deltas:
        idx = tc.get("index", 0)
        entry = tc_map.setdefault(idx, {
            "id": "",
            "type": "function",
            "function": {"name": "", "arguments": ""},
        })
        if tc.get("id"):
            entry["id"] = tc["id"]
        fn = tc.get("function") or {}
        if fn.get("name"):
            entry["function"]["name"] += fn["name"]
        if fn.get("arguments"):
            entry["function"]["arguments"] += fn["arguments"]


def _shorten_args(raw_args):
    """Truncate oversized string values inside JSON tool arguments while keeping valid JSON."""
    if not raw_args or len(raw_args) <= _MAX_ARG_LEN:
        return raw_args
    try:
        parsed = json.loads(raw_args)
    except Exception:
        return json.dumps({"_truncated": raw_args[:_MAX_ARG_STR] + f"... ({len(raw_args)} chars)"})
    if isinstance(parsed, dict):
        shortened = {}
        for k, v in parsed.items():
            if isinstance(v, str) and len(v) > _MAX_ARG_STR:
                shortened[k] = v[:_MAX_ARG_STR] + f"... [{len(v) - _MAX_ARG_STR} chars omitted]"
            else:
                shortened[k] = v
        return json.dumps(shortened)
    return raw_args


def _shorten_tool_output(text):
    """Keep short tool outputs verbatim; cap large outputs to head + tail."""
    if not text or len(text) <= _MAX_TOOL_OUT:
        return text
    head = text[:500]
    tail = text[-200:]
    omitted = len(text) - len(head) - len(tail)
    return f"{head}\n... [{omitted} chars truncated] ...\n{tail}"


def _compact_history_delta(new_messages):
    """Return a shortened copy of turn messages suitable for multi-turn history."""
    out = []
    for msg in new_messages:
        role = msg.get("role")
        if role == "assistant" and msg.get("tool_calls"):
            copied = dict(msg)
            copied["tool_calls"] = [
                {
                    **tc,
                    "function": {
                        **tc["function"],
                        "arguments": _shorten_args(tc["function"].get("arguments", "")),
                    },
                }
                for tc in msg["tool_calls"]
            ]
            out.append(copied)
        elif role == "tool":
            out.append({
                **msg,
                "content": _shorten_tool_output(msg.get("content", "")),
            })
        else:
            out.append(dict(msg))
    return out


def _is_context_overflow(code, body):
    if code != 400:
        return False
    low = (body or "").lower()
    return "exceed" in low and "context" in low


def stream_chat(engine_url, payload, emit, enabled_tools=None, workspace=None, compact_fn=None):
    """Run streaming completions, gating destructive tools behind user approval."""
    run_id = uuid.uuid4().hex[:12]
    messages = list(payload.get("messages") or [])
    start_idx = len(messages)
    base = dict(payload)
    base["stream"] = True

    schemas = tools.get_schemas(enabled_tools)
    if schemas:
        base["tools"] = schemas
    else:
        base.pop("tools", None)

    allowed = set(enabled_tools) if enabled_tools is not None else None
    compactions = 0

    for round_idx in range(MAX_ROUNDS):
        upstream = None
        while upstream is None:
            base["messages"] = messages
            if round_idx == 0 and compactions == 0:
                emit(_sse({"request_payload": base}))

            req = urllib.request.Request(
                engine_url.rstrip("/") + "/v1/chat/completions",
                data=json.dumps(base).encode(),
                headers={"Content-Type": "application/json"},
            )
            try:
                upstream = urllib.request.urlopen(req, timeout=600)
            except urllib.error.HTTPError as e:
                body = e.read().decode("utf-8", errors="replace")
                if compact_fn and compactions < 2 and _is_context_overflow(e.code, body):
                    sys_msgs = []
                    conv = []
                    for m in messages:
                        if m.get("role") == "system" and not conv:
                            sys_msgs.append(m)
                        else:
                            conv.append(m)
                    if not conv:
                        raise RuntimeError(f"engine HTTP {e.code}: {body or e.reason}") from e
                    compactions += 1
                    emit(_sse({"compaction_status": "compacting"}))
                    res = compact_fn(engine_url, payload.get("model"), conv)
                    summary = res["summary"]
                    new_conv = [
                        {
                            "role": "user",
                            "content": (
                                "[Compacted conversation summary — continue the task from where you left off]\n\n"
                                + summary
                            ),
                        }
                    ]
                    messages = sys_msgs + new_conv
                    start_idx = len(messages)
                    emit(_sse({
                        "compaction": {
                            "count": len(conv),
                            "summary": summary,
                            "auto": True,
                            "history": new_conv,
                        }
                    }))
                    continue
                raise RuntimeError(f"engine HTTP {e.code}: {body or e.reason}") from e

        content_buf = []
        tc_map = {}
        try:
            for raw in upstream:
                text = raw.decode("utf-8", errors="replace").strip()
                if not text:
                    emit(raw)
                    continue
                if text == "data: [DONE]":
                    continue
                if text.startswith("data:"):
                    try:
                        evt = json.loads(text[5:].strip())
                        delta = (evt.get("choices") or [{}])[0].get("delta") or {}
                        if delta.get("content"):
                            content_buf.append(delta["content"])
                        if delta.get("tool_calls"):
                            _accumulate_tool_calls(tc_map, delta["tool_calls"])
                    except Exception:
                        pass
                emit(raw)
        finally:
            upstream.close()

        if not tc_map:
            if content_buf:
                messages.append({"role": "assistant", "content": "".join(content_buf)})
            delta_msgs = _compact_history_delta(messages[start_idx:])
            if delta_msgs:
                emit(_sse({"history_delta": delta_msgs}))
            emit(b"data: [DONE]\n\n")
            return

        ordered = [tc_map[i] for i in sorted(tc_map)]
        assistant_msg = {"role": "assistant", "tool_calls": ordered}
        if content_buf:
            assistant_msg["content"] = "".join(content_buf)
        messages.append(assistant_msg)

        for idx, tc in enumerate(ordered):
            tc_id = tc.get("id") or f"call_{round_idx}_{idx}"
            name = tc["function"]["name"]
            raw_args = tc["function"]["arguments"]

            if allowed is not None and name not in allowed:
                result = f"error: tool '{name}' is disabled for this model/session"
                emit(_sse({"tool_event": {
                    "phase": "result", "id": tc_id, "name": name, "output": result,
                }}))
                messages.append({"role": "tool", "tool_call_id": tc_id, "content": result})
                continue

            if tools.is_destructive(name):
                preview = tools.preview_tool(name, raw_args, workspace)
                emit(_sse({"tool_event": {
                    "phase": "approval_needed",
                    "run_id": run_id,
                    "id": tc_id,
                    "name": name,
                    "arguments": raw_args,
                    "preview": preview,
                }}))
                approved, reason = _wait_for_approval(run_id, tc_id)
                if not approved:
                    msg = "Denied by user" + (f": {reason}" if reason else ".")
                    emit(_sse({"tool_event": {
                        "phase": "result", "id": tc_id, "name": name, "arguments": raw_args, "output": msg, "denied": True,
                    }}))
                    messages.append({"role": "tool", "tool_call_id": tc_id, "content": msg})
                    continue
                emit(_sse({"tool_event": {
                    "phase": "call", "id": tc_id, "name": name, "arguments": raw_args,
                }}))
            else:
                emit(_sse({"tool_event": {
                    "phase": "call", "id": tc_id, "name": name, "arguments": raw_args,
                }}))

            result = tools.call_tool(
                name,
                raw_args,
                workspace,
                context={"engine_url": engine_url, "model": payload.get("model")},
            )
            emit(_sse({"tool_event": {
                "phase": "result", "id": tc_id, "name": name, "output": result,
            }}))
            messages.append({"role": "tool", "tool_call_id": tc_id, "content": result})

    delta_msgs = _compact_history_delta(messages[start_idx:])
    if delta_msgs:
        emit(_sse({"history_delta": delta_msgs}))
    emit(_sse({"error": f"stopped after {MAX_ROUNDS} tool rounds"}))
    emit(b"data: [DONE]\n\n")
