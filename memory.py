"""Persistent topic memories stored as markdown files under helm/memory/."""
import os
import re
import time

DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "memory")
MAX_DESC_LEN = 120


def _slug(name):
    raw = str(name or "").strip().lower()
    if raw.endswith(".md"):
        raw = raw[:-3]
    slug = re.sub(r"[^a-z0-9_-]+", "-", raw).strip("-_")[:64]
    if not slug:
        raise ValueError("invalid memory name")
    return slug


def _path(name):
    return os.path.join(DIR, _slug(name) + ".md")


def _clean_desc(desc):
    text = " ".join(str(desc or "").split())
    if len(text) > MAX_DESC_LEN:
        text = text[: MAX_DESC_LEN - 3].rstrip() + "..."
    return text


def _parse_file(fp, name):
    with open(fp, encoding="utf-8", errors="replace") as f:
        raw = f.read()
    desc = ""
    pinned = False
    updated = ""
    content = raw

    if raw.startswith("---\n"):
        end = raw.find("\n---\n", 4)
        if end != -1:
            header = raw[4:end]
            content = raw[end + 5 :].lstrip("\n")
            for line in header.splitlines():
                if line.startswith("description:"):
                    desc = _clean_desc(line[len("description:") :])
                elif line.startswith("pinned:"):
                    pinned = line[len("pinned:") :].strip().lower() in ("true", "1", "yes")
                elif line.startswith("updated:"):
                    updated = line[len("updated:") :].strip()

    if not desc:
        for line in content.splitlines():
            s = line.lstrip("#").strip()
            if s:
                desc = _clean_desc(s)
                break

    if not updated:
        updated = time.strftime("%Y-%m-%d", time.localtime(os.path.getmtime(fp)))

    return {
        "name": name,
        "description": desc,
        "pinned": pinned,
        "updated": updated,
        "content": content.rstrip(),
    }


def list_memories():
    if not os.path.isdir(DIR):
        return []
    items = []
    for fname in os.listdir(DIR):
        if not fname.endswith(".md"):
            continue
        fp = os.path.join(DIR, fname)
        if not os.path.isfile(fp):
            continue
        try:
            mem = _parse_file(fp, fname[:-3])
            items.append({
                "name": mem["name"],
                "description": mem["description"],
                "pinned": mem["pinned"],
                "updated": mem["updated"],
                "chars": len(mem["content"]),
            })
        except Exception:
            continue
    items.sort(key=lambda m: (not m["pinned"], m["name"]))
    return items


def read_memory(name):
    fp = _path(name)
    if not os.path.isfile(fp):
        return None
    return _parse_file(fp, _slug(name))


def save_memory(name, description, content, pinned=False):
    slug = _slug(name)
    desc = _clean_desc(description)
    if not desc:
        raise ValueError("description is required")
    body = str(content or "").strip()
    if not body:
        raise ValueError("content is required")
    updated = time.strftime("%Y-%m-%d")
    pin_str = "true" if pinned else "false"
    text = (
        f"---\n"
        f"description: {desc}\n"
        f"pinned: {pin_str}\n"
        f"updated: {updated}\n"
        f"---\n\n"
        f"{body}\n"
    )
    os.makedirs(DIR, exist_ok=True)
    fp = os.path.join(DIR, slug + ".md")
    tmp = fp + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, fp)
    return {
        "name": slug,
        "description": desc,
        "pinned": bool(pinned),
        "updated": updated,
        "content": body,
    }


def delete_memory(name):
    fp = _path(name)
    if os.path.isfile(fp):
        os.remove(fp)
        return True
    return False


def search_memories(query):
    q = str(query or "").strip().lower()
    if not q or not os.path.isdir(DIR):
        return []
    terms = q.split()
    hits = []
    for fname in sorted(os.listdir(DIR)):
        if not fname.endswith(".md"):
            continue
        fp = os.path.join(DIR, fname)
        if not os.path.isfile(fp):
            continue
        try:
            mem = _parse_file(fp, fname[:-3])
        except Exception:
            continue
        hay = f"{mem['name']}\n{mem['description']}\n{mem['content']}".lower()
        if all(t in hay for t in terms):
            hits.append(mem)
    return hits


def build_prompt_block():
    """Render pinned memories in full and remaining memories as a read-only index."""
    items = list_memories()
    if not items:
        return ""
    sections = []
    pinned_items = [m for m in items if m["pinned"]]
    index_items = [m for m in items if not m["pinned"]]

    if pinned_items:
        lines = ["## Pinned Memories"]
        for m in pinned_items:
            full = read_memory(m["name"])
            if full:
                lines.append(f"### {full['name']} — {full['description']}\n{full['content']}")
        sections.append("\n\n".join(lines))

    if index_items:
        lines = [
            "## Memory Index",
            "Available topic memories (use `memory_read` to load, `memory_save` to create/update, `memory_delete` to remove):",
        ]
        for m in index_items:
            lines.append(f"- `{m['name']}`: {m['description']}")
        sections.append("\n".join(lines))

    return "\n\n".join(sections)
