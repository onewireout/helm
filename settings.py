"""Persisted workbench settings: engine config, default/per-model profiles, and named tuning presets."""
import copy
import json
import os

ROOT = os.path.dirname(os.path.abspath(__file__))
PATH = os.path.join(ROOT, "settings.json")
TUNING_PRESETS_PATH = os.path.join(ROOT, "tuning_presets.json")
DEFAULT_ENGINE = "http://127.0.0.1:9931"
DEFAULT_NODES = [
    {"name": "local", "url": "http://127.0.0.1:9931"},
]
DEFAULT_WORKSPACE = os.path.dirname(ROOT)

DEFAULT_TTS = {
    "url": "http://127.0.0.1:8880",
    "voice": "vivian",
    "language": "English",
    "instructions": "",
    "auto_read": False,
    "volume": 1.0,
    "temperature": None,
    "top_k": None,
    "top_p": None,
    "repetition_penalty": None,
    "seed": None,
    "presets": {},
}

DEFAULT_STT = {
    "url": "http://127.0.0.1:8881",
    "mode": "handsfree",
    "auto_send": True,
    "language": "en",
    "silence_ms": 1800,
    "threshold": 0.012,
    "device_id": "",
    "device_label": "",
}

SAMPLING_KEYS = [
    # Core
    "temperature", "top_p", "min_p", "top_k", "typical_p", "tfs_z",
    # Penalties
    "repeat_penalty", "repeat_last_n", "presence_penalty", "frequency_penalty", "penalize_nl",
    # Dynatemp & Mirostat
    "dynatemp_range", "dynatemp_exponent", "mirostat", "mirostat_tau", "mirostat_eta",
    # DRY / XTC / Top-n-sigma
    "dry_multiplier", "dry_base", "dry_allowed_length", "dry_penalty_last_n",
    "dry_sequence_breakers", "xtc_probability", "xtc_threshold", "top_n_sigma",
    # Generation & Constraints
    "max_tokens", "seed", "stop", "ignore_eos", "n_probs", "cache_prompt",
    "samplers", "grammar", "json_schema", "extra_params",
]

PROFILE_DEFAULTS = {
    "system_prompt": "",
    "tools": None,  # None = inherit (or all tools on default); list = explicit tool names
    "sampling": {k: None for k in SAMPLING_KEYS},
}


def _merge_profile(raw):
    out = copy.deepcopy(PROFILE_DEFAULTS)
    if not isinstance(raw, dict):
        return out
    if isinstance(raw.get("system_prompt"), str):
        out["system_prompt"] = raw["system_prompt"]
    if isinstance(raw.get("tools"), list):
        out["tools"] = [str(x) for x in raw["tools"] if isinstance(x, str)]
    sampling = raw.get("sampling")
    if isinstance(sampling, dict):
        for k in SAMPLING_KEYS:
            if k in sampling:
                out["sampling"][k] = sampling[k]
    return out


def _is_empty_profile(prof):
    return (
        not prof["system_prompt"]
        and prof["tools"] is None
        and all(v is None for v in prof["sampling"].values())
    )


def _merge_nodes(raw_nodes):
    if not isinstance(raw_nodes, list) or not raw_nodes:
        return copy.deepcopy(DEFAULT_NODES)
    defaults_by_url = {n["url"].rstrip("/"): n for n in DEFAULT_NODES}
    out = []
    seen = set()
    for item in raw_nodes:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        url = str(item.get("url") or "").strip().rstrip("/")
        if name and url and url not in seen:
            entry = {"name": name, "url": url}
            dflt = defaults_by_url.get(url, {})
            for k in ("ssh_host", "presets_path", "models_dir", "service_name"):
                val = item.get(k) if isinstance(item.get(k), str) and item[k].strip() else dflt.get(k)
                if val:
                    entry[k] = val.strip()
            out.append(entry)
            seen.add(url)
    return out or copy.deepcopy(DEFAULT_NODES)


def active_node(cfg=None):
    cfg = cfg or load()
    cur = (cfg.get("engine_url") or DEFAULT_ENGINE).rstrip("/")
    for n in cfg.get("nodes") or []:
        if n.get("url", "").rstrip("/") == cur:
            return n
    return {"name": cur, "url": cur}


def _merge_tts(raw):
    out = copy.deepcopy(DEFAULT_TTS)
    if not isinstance(raw, dict):
        return out
    url = raw.get("url")
    if isinstance(url, str) and url.strip():
        out["url"] = url.strip().rstrip("/")
    for k in ("voice", "language", "instructions"):
        if isinstance(raw.get(k), str):
            out[k] = raw[k].strip()
    if "auto_read" in raw:
        out["auto_read"] = bool(raw.get("auto_read"))
    if "volume" in raw:
        try:
            out["volume"] = max(0.0, min(1.0, float(raw["volume"])))
        except (TypeError, ValueError):
            pass
    for k in ("temperature", "top_p", "repetition_penalty"):
        v = raw.get(k)
        if v is None or v == "":
            out[k] = None
        else:
            try:
                out[k] = float(v)
            except (TypeError, ValueError):
                pass
    for k in ("top_k", "seed"):
        v = raw.get(k)
        if v is None or v == "":
            out[k] = None
        else:
            try:
                out[k] = int(v)
            except (TypeError, ValueError):
                pass
    raw_presets = raw.get("presets")
    if isinstance(raw_presets, dict):
        presets = {}
        for pname, pval in raw_presets.items():
            if not isinstance(pname, str) or not pname.strip() or not isinstance(pval, dict):
                continue
            entry = {}
            for k in ("voice", "language", "instructions"):
                if isinstance(pval.get(k), str):
                    entry[k] = pval[k].strip()
            for k in ("temperature", "top_p", "repetition_penalty"):
                v = pval.get(k)
                if v is None or v == "":
                    entry[k] = None
                else:
                    try:
                        entry[k] = float(v)
                    except (TypeError, ValueError):
                        entry[k] = None
            for k in ("top_k", "seed"):
                v = pval.get(k)
                if v is None or v == "":
                    entry[k] = None
                else:
                    try:
                        entry[k] = int(v)
                    except (TypeError, ValueError):
                        entry[k] = None
            presets[pname.strip()[:60]] = entry
        out["presets"] = presets
    return out


def _merge_stt(raw):
    out = copy.deepcopy(DEFAULT_STT)
    if not isinstance(raw, dict):
        return out
    url = raw.get("url")
    if isinstance(url, str) and url.strip():
        out["url"] = url.strip().rstrip("/")
    mode = raw.get("mode")
    if mode in ("handsfree", "manual"):
        out["mode"] = mode
    if "auto_send" in raw:
        out["auto_send"] = bool(raw.get("auto_send"))
    lang = raw.get("language")
    if isinstance(lang, str) and lang.strip():
        out["language"] = lang.strip()
    for k in ("device_id", "device_label"):
        if isinstance(raw.get(k), str):
            out[k] = raw[k].strip()
    if "silence_ms" in raw:
        try:
            out["silence_ms"] = max(400, min(6000, int(raw["silence_ms"])))
        except (TypeError, ValueError):
            pass
    if "threshold" in raw:
        try:
            out["threshold"] = max(0.001, min(0.2, float(raw["threshold"])))
        except (TypeError, ValueError):
            pass
    return out


def _merge(raw):
    if not isinstance(raw, dict):
        return {
            "engine_url": DEFAULT_ENGINE,
            "nodes": copy.deepcopy(DEFAULT_NODES),
            "workspace": DEFAULT_WORKSPACE,
            "tts": _merge_tts(None),
            "stt": _merge_stt(None),
            "default": _merge_profile(None),
            "models": {},
        }
    if "default" not in raw and ("system_prompt" in raw or "sampling" in raw):
        return {
            "engine_url": DEFAULT_ENGINE,
            "nodes": copy.deepcopy(DEFAULT_NODES),
            "workspace": DEFAULT_WORKSPACE,
            "tts": _merge_tts(None),
            "stt": _merge_stt(None),
            "default": _merge_profile(raw),
            "models": {},
        }
    engine_url = raw.get("engine_url")
    if not isinstance(engine_url, str) or not engine_url.strip():
        engine_url = DEFAULT_ENGINE
    workspace = raw.get("workspace")
    if not isinstance(workspace, str) or not workspace.strip():
        workspace = DEFAULT_WORKSPACE

    models = {}
    raw_models = raw.get("models")
    if isinstance(raw_models, dict):
        for name, prof in raw_models.items():
            if isinstance(name, str) and name:
                cleaned = _merge_profile(prof)
                if not _is_empty_profile(cleaned):
                    models[name] = cleaned
    return {
        "engine_url": engine_url.strip().rstrip("/"),
        "nodes": _merge_nodes(raw.get("nodes")),
        "workspace": workspace.strip(),
        "tts": _merge_tts(raw.get("tts")),
        "stt": _merge_stt(raw.get("stt")),
        "default": _merge_profile(raw.get("default")),
        "models": models,
    }


def _atomic_write(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def load():
    if not os.path.exists(PATH):
        return _merge(None)
    with open(PATH) as f:
        return _merge(json.load(f))


def save(data):
    cleaned = _merge(data)
    _atomic_write(PATH, cleaned)
    return cleaned


def load_tuning_presets():
    if not os.path.exists(TUNING_PRESETS_PATH):
        return {}
    try:
        with open(TUNING_PRESETS_PATH) as f:
            raw = json.load(f)
        if not isinstance(raw, dict):
            return {}
        return {str(k): _merge_profile(v) for k, v in raw.items() if isinstance(k, str) and k.strip()}
    except Exception:
        return {}


def save_tuning_presets(data):
    if not isinstance(data, dict):
        return {}
    cleaned = {
        str(k).strip(): _merge_profile(v)
        for k, v in data.items()
        if isinstance(k, str) and k.strip()
    }
    _atomic_write(TUNING_PRESETS_PATH, cleaned)
    return cleaned
