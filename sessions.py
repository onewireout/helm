"""Persisted chat sessions stored as JSON files under helm/sessions/."""
import json
import os
import re
import time

DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sessions")
VALID_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _path(sid):
    if not VALID_ID.match(sid or ""):
        raise ValueError("invalid session id")
    return os.path.join(DIR, sid + ".json")


def list_sessions():
    if not os.path.isdir(DIR):
        return []
    items = []
    for name in os.listdir(DIR):
        if not name.endswith(".json"):
            continue
        fp = os.path.join(DIR, name)
        try:
            with open(fp) as f:
                data = json.load(f)
            items.append({
                "id": data.get("id", name[:-5]),
                "title": data.get("title") or "untitled",
                "model": data.get("model") or "",
                "updated": data.get("updated", 0),
                "turns": len(data.get("turns") or []),
            })
        except Exception:
            continue
    items.sort(key=lambda x: x["updated"], reverse=True)
    return items


def load(sid):
    fp = _path(sid)
    if not os.path.isfile(fp):
        return None
    with open(fp) as f:
        return json.load(f)


def save(sid, data):
    fp = _path(sid)
    os.makedirs(DIR, exist_ok=True)
    record = {
        "id": sid,
        "title": str(data.get("title") or "untitled")[:120],
        "model": str(data.get("model") or ""),
        "updated": time.time(),
        "ctx_tokens": int(data.get("ctx_tokens") or 0),
        "history": data.get("history") or [],
        "turns": data.get("turns") or [],
    }
    tmp = fp + ".tmp"
    with open(tmp, "w") as f:
        json.dump(record, f, indent=2)
        f.write("\n")
    os.replace(tmp, fp)
    return record


def delete(sid):
    fp = _path(sid)
    if os.path.isfile(fp):
        os.remove(fp)
        return True
    return False
