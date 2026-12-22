"""Preset file: parse, serialize, save with backup, apply with rollback (local or SSH node)."""
import os
import shlex
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request

PATH = os.path.expanduser("~/.config/llama-cpp-presets.ini")
ENGINE = "http://127.0.0.1:9931"
MODELS_DIR = "/var/lib/llama-cpp"
LLAMA_BIN = shutil.which("llama-server") or "/usr/bin/llama-server"


def _ssh(host, cmd, input_text=None, timeout=15):
    return subprocess.run(
        ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, cmd],
        input=input_text,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def parse(text):
    """Ordered sections of ordered key/value pairs, plus preamble lines."""
    preamble = []
    sections = []
    current = None
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            current = {"name": stripped[1:-1], "entries": []}
            sections.append(current)
        elif "=" in stripped and not stripped.startswith(("#", ";")):
            key, _, value = stripped.partition("=")
            if current is None:
                preamble.append((key.strip(), value.strip()))
            else:
                current["entries"].append([key.strip(), value.strip()])
        elif stripped and current is not None:
            current["entries"].append([stripped, None])
    return {"preamble": preamble, "sections": sections}


def serialize(data):
    lines = [f"{k} = {v}" for k, v in data["preamble"]]
    for section in data["sections"]:
        lines.append("")
        lines.append(f"[{section['name']}]")
        for key, value in section["entries"]:
            lines.append(key if value is None else f"{key} = {value}")
    return "\n".join(lines) + "\n"


def load(node=None):
    ssh_host = (node or {}).get("ssh_host")
    if ssh_host:
        rpath = node.get("presets_path") or "/home/user/models/presets.ini"
        res = _ssh(ssh_host, f"cat {shlex.quote(rpath)}")
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or f"ssh read failed on {ssh_host}")
        return parse(res.stdout)
    with open(PATH) as f:
        return parse(f.read())


def model_files(node=None):
    """Full paths of the GGUFs in the models dir, for the editor's dropdown."""
    ssh_host = (node or {}).get("ssh_host")
    if ssh_host:
        mdir = node.get("models_dir") or "/home/user/models"
        res = _ssh(ssh_host, f"ls -1 {shlex.quote(mdir)}/*.gguf 2>/dev/null || true")
        if res.returncode != 0:
            return []
        return sorted(ln.strip() for ln in res.stdout.splitlines() if ln.strip())
    try:
        names = sorted(n for n in os.listdir(MODELS_DIR) if n.endswith(".gguf"))
    except OSError:
        return []
    return [os.path.join(MODELS_DIR, n) for n in names]


def _clean(line, ini):
    msg = line.split("server_run_r:", 1)[1].strip() if "server_run_r:" in line else line.strip()
    return msg.replace(ini, "the preset file")


def _preflight_local(text):
    with tempfile.TemporaryDirectory(prefix="preset-check-") as td:
        ini = os.path.join(td, "p.ini")
        models = os.path.join(td, "models")
        os.mkdir(models)
        with open(ini, "w") as f:
            f.write(text)

        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()

        out = os.path.join(td, "out.log")
        with open(out, "w") as log:
            proc = subprocess.Popen(
                [LLAMA_BIN, "--models-preset", ini, "--models-dir", models,
                 "--host", "127.0.0.1", "--port", str(port)],
                stdout=log, stderr=subprocess.STDOUT)
            try:
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline:
                    time.sleep(0.1)
                    with open(out) as r:
                        content = r.read()
                    if "listening on" in content:
                        return True, ""
                    bad = next((ln for ln in content.splitlines()
                                if "failed to parse" in ln
                                or "not recognized" in ln
                                or "failed to initialize" in ln), None)
                    if bad:
                        return False, _clean(bad, ini)
                    if proc.poll() is not None:
                        lines = content.strip().splitlines()
                        return False, _clean(lines[-1], ini) if lines else "router exited during check"
                return False, "pre-flight check timed out"
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def _preflight_remote(text, node):
    ssh_host = node["ssh_host"]
    script = (
        "td=$(mktemp -d /tmp/preset-check-XXXXXX); "
        "trap 'rm -rf \"$td\"' EXIT; "
        "mkdir -p \"$td/models\"; "
        "cat > \"$td/p.ini\"; "
        "bin=$(command -v llama-server || echo /home/user/llama.cpp/build/bin/llama-server); "
        "timeout 6 \"$bin\" --models-preset \"$td/p.ini\" --models-dir \"$td/models\" "
        "--host 127.0.0.1 --port 0 > \"$td/out.log\" 2>&1 & "
        "pid=$!; "
        "for i in $(seq 1 40); do "
        "  sleep 0.15; "
        "  if grep -q 'listening on' \"$td/out.log\" 2>/dev/null; then kill $pid 2>/dev/null; echo OK; exit 0; fi; "
        "  if grep -qE 'failed to parse|not recognized|failed to initialize' \"$td/out.log\" 2>/dev/null; then "
        "    kill $pid 2>/dev/null; grep -E 'failed to parse|not recognized|failed to initialize' \"$td/out.log\" | head -n1; exit 1; "
        "  fi; "
        "  if ! kill -0 $pid 2>/dev/null; then tail -n1 \"$td/out.log\"; exit 1; fi; "
        "done; "
        "kill $pid 2>/dev/null; echo 'pre-flight check timed out'; exit 1"
    )
    res = _ssh(ssh_host, script, input_text=text, timeout=15)
    out = (res.stdout or res.stderr or "").strip()
    if res.returncode == 0 and out.endswith("OK"):
        return True, ""
    return False, _clean(out or "remote pre-flight failed", "p.ini")


def _restart_and_check_local(engine_url):
    subprocess.run(["systemctl", "restart", "llama.cpp"], capture_output=True, timeout=30)
    for _ in range(20):
        time.sleep(0.5)
        active = subprocess.run(["systemctl", "is-active", "--quiet", "llama.cpp"], capture_output=True)
        if active.returncode != 0:
            continue
        try:
            with urllib.request.urlopen(engine_url.rstrip("/") + "/v1/models", timeout=3) as r:
                r.read()
            return True, "router up and serving"
        except Exception:
            continue
    log = subprocess.run(["journalctl", "-u", "llama.cpp", "-n", "6", "--no-pager"],
                         capture_output=True, text=True)
    return False, log.stdout.strip().splitlines()[-1] if log.stdout else "no response"


def _apply_remote(text, node):
    ssh_host = node["ssh_host"]
    rpath = node.get("presets_path") or "/home/user/models/presets.ini"
    service = node.get("service_name") or "llama-server"
    engine_url = node.get("url") or ENGINE

    ok, detail = _preflight_remote(text, node)
    if not ok:
        return {"ok": False, "preflight": True, "detail": detail}

    backup = rpath + ".prev"
    write_cmd = (
        f"[ -f {shlex.quote(rpath)} ] && cp {shlex.quote(rpath)} {shlex.quote(backup)}; "
        f"cat > {shlex.quote(rpath)}"
    )
    wres = _ssh(ssh_host, write_cmd, input_text=text, timeout=10)
    if wres.returncode != 0:
        return {"ok": False, "detail": wres.stderr.strip() or "failed to write remote preset"}

    rres = _ssh(ssh_host, f"sudo -n systemctl restart {shlex.quote(service)}", timeout=20)
    if rres.returncode != 0:
        err = (rres.stderr or "").strip()
        if "password" in err.lower():
            return {
                "ok": True,
                "detail": f"saved {ssh_host}:{rpath} (manual restart needed: sudo systemctl restart {service})",
            }
        return {"ok": False, "detail": err or "remote restart failed"}

    for _ in range(20):
        time.sleep(0.5)
        try:
            with urllib.request.urlopen(engine_url.rstrip("/") + "/v1/models", timeout=3) as r:
                r.read()
            return {"ok": True, "detail": f"{ssh_host} router up and serving"}
        except Exception:
            continue
    return {"ok": False, "detail": f"restarted {service} on {ssh_host} but /v1/models did not respond"}


def apply(data, engine_url=ENGINE, node=None):
    """Write, backup, restart, verify. Supports both local desktop and SSH nodes."""
    text = serialize(data)
    if (node or {}).get("ssh_host"):
        return _apply_remote(text, node)

    ok, detail = _preflight_local(text)
    if not ok:
        return {"ok": False, "preflight": True, "detail": detail}
    backup = PATH + ".prev"
    if os.path.exists(PATH):
        shutil.copyfile(PATH, backup)
    with open(PATH, "w") as f:
        f.write(text)

    ok, detail = _restart_and_check_local(engine_url)
    if ok:
        return {"ok": True, "detail": detail}

    if os.path.exists(backup):
        shutil.copyfile(backup, PATH)
        ok2, detail2 = _restart_and_check_local(engine_url)
        return {"ok": False, "rolled_back": ok2,
                "detail": f"router refused the edit: {detail}. "
                          f"previous file restored: {detail2}"}
    return {"ok": False, "rolled_back": False, "detail": detail}
