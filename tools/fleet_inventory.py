#!/usr/bin/env python3
"""Inventory the BB machine fleet into one JSON document (W0.1).

Reads the machine list, a short resource probe per machine (through
``bb terminal run``, no SSH), provider CLI status per machine, and the project
source/remote table. Safe to run from any machine enrolled in the same BB.

Usage:
    python3 tools/fleet_inventory.py [--output /root/work/fleet-1208/inventory.json]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

PROBE = "; ".join([
    "LOAD=$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}')",
    "NPROC=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)",
    "MEMTOTAL_KB=$(awk '/^MemTotal:/{print $2}' /proc/meminfo 2>/dev/null)",
    "MEMAVAIL_KB=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo 2>/dev/null)",
    'if [ -z "$MEMTOTAL_KB" ]; then MEMTOTAL_KB=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1024 )); fi',
    'if [ -z "$MEMAVAIL_KB" ]; then PS=$(sysctl -n hw.pagesize 2>/dev/null || echo 4096); VM=$(vm_stat 2>/dev/null); '
    "FREE=$(printf '%s\\n' \"$VM\" | awk '/Pages free/{gsub(/\\./,\"\",$3); print $3}'); "
    "INACTIVE=$(printf '%s\\n' \"$VM\" | awk '/Pages inactive/{gsub(/\\./,\"\",$3); print $3}'); "
    "SPEC=$(printf '%s\\n' \"$VM\" | awk '/Pages speculative/{gsub(/\\./,\"\",$3); print $3}'); "
    'MEMAVAIL_KB=$(( ( ${FREE:-0} + ${INACTIVE:-0} + ${SPEC:-0} ) * PS / 1024 )); fi',
    'echo "FLEET_LOAD $LOAD"',
    'echo "FLEET_NPROC $NPROC"',
    'echo "FLEET_MEMTOTAL $MEMTOTAL_KB"',
    'echo "FLEET_MEMAVAIL $MEMAVAIL_KB"',
    'echo "FLEET_DISK $(df -Pk / 2>/dev/null | tail -1)"',
    'CHROME=$(pgrep -x chrome 2>/dev/null | wc -l | tr -d " "); if [ "$CHROME" = "0" ]; then CHROME=$(pgrep -x "Google Chrome" 2>/dev/null | wc -l | tr -d " "); fi',
    'echo "FLEET_CHROME $CHROME"',
    'echo FLEET_END',
])

RUNNING_RE = re.compile(r"Terminal (term_[A-Za-z0-9]+) is still running")


def run(cmd: list[str], timeout: int = 60) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired as error:
        return 124, (error.stdout or "") if isinstance(error.stdout, str) else "", "timeout"
    except FileNotFoundError as error:
        return 127, "", str(error)


def close_hanging_terminal(text: str) -> str | None:
    match = RUNNING_RE.search(text)
    if not match:
        return None
    terminal_id = match.group(1)
    run(["bb", "terminal", "close", terminal_id], timeout=30)
    return terminal_id


def parse_probe(raw: str) -> dict | None:
    def marker(name: str) -> str | None:
        match = re.search(rf"FLEET_{name}[ \t]*([^\r\n]*)", raw)
        return match.group(1).strip() if match else None

    load = marker("LOAD")
    nproc = marker("NPROC")
    disk = marker("DISK") or ""
    chrome = marker("CHROME")
    mem_total = marker("MEMTOTAL") or (m.group(1) if (m := re.search(r"^MemTotal:\s*(\d+)\s*kB", raw, re.MULTILINE)) else None)
    mem_available = marker("MEMAVAIL") or (m.group(1) if (m := re.search(r"^MemAvailable:\s*(\d+)\s*kB", raw, re.MULTILINE)) else None)
    disk_fields = disk.split()
    try:
        row = {
            "load1": float(load) if load else None,
            "nproc": int(nproc) if nproc else None,
            "memTotalMb": round(int(mem_total) / 1024) if mem_total else None,
            "memAvailableMb": round(int(mem_available) / 1024) if mem_available else None,
            "diskTotalGb": round(int(disk_fields[1]) / 1024 / 1024, 1) if len(disk_fields) > 3 else None,
            "diskFreeGb": round(int(disk_fields[3]) / 1024 / 1024, 1) if len(disk_fields) > 3 else None,
            "chrome": int(chrome) if chrome else 0,
        }
    except (TypeError, ValueError):
        return None
    if any(row[key] is None for key in ("load1", "nproc", "memAvailableMb", "diskFreeGb")):
        return None
    return row


def machine_resources(machine: dict) -> dict:
    if machine.get("status") != "connected":
        return {"error": f"machine is {machine.get('status')}", "resources": None}
    command = [
        "bb", "terminal", "run", "--machine", machine["id"], "--cwd", "/tmp",
        "--timeout", "25s", "--", "sh", "-c", PROBE,
    ]
    code, out, err = 0, "", ""
    closed: list[str] = []
    parsed = None
    for _attempt in range(3):
        code, out, err = run(command, timeout=90)
        hanging = close_hanging_terminal(out + err)
        if hanging:
            closed.append(hanging)
        parsed = parse_probe(out)
        if code != 124 and parsed is not None:
            break
        # The local daemon occasionally answers with a truncated tail while
        # another bb call is in flight; retry rather than report a false row.
        time.sleep(2)
    result: dict = {"resources": parsed, "exitCode": code, "closedTerminal": closed or None}
    if parsed is None:
        result["error"] = (err or out).strip()[-500:]
    return result


def machine_providers(machine: dict) -> dict:
    if machine.get("status") != "connected":
        return {"error": f"machine is {machine.get('status')}"}
    code, out, err = run(["bb", "machine", "provider-cli", "status", machine["id"], "--json"], timeout=120)
    if code != 0:
        return {"error": (err or out).strip()[:500]}
    try:
        status = json.loads(out)
    except json.JSONDecodeError as error:
        return {"error": f"invalid JSON: {error}"}
    return {
        "installed": sorted(pid for pid, entry in status.items() if entry.get("installed")),
        "all": {
            pid: {
                "installed": bool(entry.get("installed")),
                "version": entry.get("currentVersion"),
                "path": entry.get("executablePath"),
            }
            for pid, entry in sorted(status.items())
        },
    }


def project_table() -> list[dict]:
    code, out, err = run(["bb", "project", "list", "--include-personal", "--json"], timeout=60)
    if code != 0:
        raise SystemExit(f"bb project list failed: {(err or out).strip()}")
    projects = json.loads(out)
    return [
        {
            "id": project["id"],
            "name": project.get("name"),
            "gitRemoteUrl": project.get("gitRemoteUrl"),
            "sources": [
                {"hostId": source.get("hostId"), "path": source.get("path"), "isDefault": source.get("isDefault")}
                for source in project.get("sources", [])
            ],
        }
        for project in projects
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", default="/root/work/fleet-1208/inventory.json")
    args = parser.parse_args()

    code, out, err = run(["bb", "machine", "list", "--json"], timeout=60)
    if code != 0:
        print(f"bb machine list failed: {(err or out).strip()}", file=sys.stderr)
        return 1
    machines = json.loads(out)

    with ThreadPoolExecutor(max_workers=1) as pool:
        resources = list(pool.map(machine_resources, machines))
        providers = list(pool.map(machine_providers, machines))

    rows = []
    for machine, resource, provider in zip(machines, resources, providers):
        rows.append(
            {
                "id": machine["id"],
                "name": machine.get("name"),
                "status": machine.get("status"),
                "machineProviderId": machine.get("machineProviderId"),
                "lastSeenAt": machine.get("lastSeenAt"),
                **resource,
                "providers": provider,
            }
        )

    document = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "generatedOn": {"hostname": os.uname().nodename},
        "machines": rows,
        "projects": project_table(),
    }

    connected = {machine["id"] for machine in machines if machine.get("status") == "connected"}
    present = {row["id"] for row in rows}
    missing = sorted(connected - present)
    document["gate"] = {"connectedMachines": len(connected), "missing": missing, "ok": not missing}

    os.makedirs(os.path.dirname(args.output) or ".", exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as handle:
        json.dump(document, handle, indent=2, ensure_ascii=False)
        handle.write("\n")

    print(json.dumps({"output": args.output, "machines": len(rows), "gate": document["gate"]}, ensure_ascii=False))
    return 0 if document["gate"]["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
