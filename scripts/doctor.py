#!/usr/bin/env python3
"""Check that this machine can build and run PhoneSystem.

The failure this exists to catch: better-sqlite3 is a native module, so it is
compiled against one Node ABI. Install it on Node 22 (ABI 127), then run it on
Node 24 (ABI 137), and it fails at require() time with a message that does not
mention Node versions at all. When no prebuilt binary matches your platform,
npm falls back to node-gyp, which needs Python 3 -- which is why this project
depends on a Python 3 interpreter even though it ships no Python application
code.

    npm run doctor              check the toolchain
    npm run doctor -- --strict  treat version drift as a failure too (CI)
    npm run doctor -- --json    machine-readable

Being off the pinned Node is a warning, matching npm's own engine-strict=false
behaviour -- an older LTS usually still runs the project. What fails hard is
breakage that is already real: a missing interpreter, or a compiled binary that
will not load on the Node in use.
"""

from __future__ import annotations

import json
import os
import platform
import re
import shutil
import subprocess
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Kept in step with package.json "engines" and .nvmrc; verified below.
MIN_NODE = (24, 0, 0)
MIN_NPM = (11, 0, 0)
MIN_PYTHON = (3, 9)  # node-gyp >= 10 refuses anything older

RESET, BOLD, DIM = "\033[0m", "\033[1m", "\033[2m"
GREEN, YELLOW, RED = "\033[32m", "\033[33m", "\033[31m"


def colour(text: str, code: str) -> str:
    if os.environ.get("NO_COLOR") or not sys.stdout.isatty():
        return text
    return f"{code}{text}{RESET}"


class Report:
    """Collects check results so every problem is reported, not just the first."""

    def __init__(self, strict: bool = False) -> None:
        self.rows: list[dict] = []
        # In strict mode (CI) an advisory warning is treated as a failure, so
        # the pinned version cannot quietly drift.
        self.strict = strict

    def add(self, name, status, detail, fix="", advisory=False) -> None:
        self.rows.append(
            {"check": name, "status": status, "detail": detail, "fix": fix, "advisory": advisory}
        )

    def ok(self, name, detail):
        self.add(name, "ok", detail)

    def warn(self, name, detail, fix="", advisory=False):
        """advisory=True marks a warning about workspace state rather than the
        toolchain, so --strict does not promote it to a failure."""
        self.add(name, "warn", detail, fix, advisory)

    def fail(self, name, detail, fix=""):
        self.add(name, "fail", detail, fix)

    @property
    def failed(self) -> bool:
        for r in self.rows:
            if r["status"] == "fail":
                return True
            if self.strict and r["status"] == "warn" and not r["advisory"]:
                return True
        return False

    def render(self) -> None:
        width = max(len(r["check"]) for r in self.rows) + 2
        marks = {
            "ok": colour("  ok  ", GREEN),
            "warn": colour(" warn ", YELLOW),
            "fail": colour(" fail ", RED),
        }
        print()
        print(colour("PhoneSystem toolchain check", BOLD))
        print(colour(f"{platform.system()} {platform.machine()}  ·  {ROOT}", DIM))
        print()
        for r in self.rows:
            print(f"[{marks[r['status']]}] {r['check']:<{width}} {r['detail']}")
            if r["fix"]:
                print(f"          {colour('→ ' + r['fix'], DIM)}")
        print()


def run(cmd: list[str]) -> str | None:
    """Runs a command, returning stripped stdout or None if it cannot run."""
    exe = shutil.which(cmd[0])
    if not exe:
        return None
    try:
        out = subprocess.run(
            [exe, *cmd[1:]], capture_output=True, text=True, timeout=60, check=False
        )
    except (subprocess.TimeoutExpired, OSError):
        return None
    if out.returncode != 0:
        return None
    return out.stdout.strip()


def parse_version(text: str) -> tuple[int, ...]:
    match = re.search(r"(\d+)\.(\d+)\.(\d+)", text or "")
    return tuple(int(g) for g in match.groups()) if match else ()


def fmt(version: tuple[int, ...]) -> str:
    return ".".join(str(n) for n in version)


# --------------------------------------------------------------------- checks


def check_python(report: Report) -> None:
    actual = sys.version_info[:3]
    detail = f"{fmt(actual)} at {sys.executable}"
    if actual[:2] < MIN_PYTHON:
        report.fail(
            "Python",
            f"{detail} — node-gyp needs {fmt(MIN_PYTHON)}+",
            "Install a newer Python 3 and re-run, or set PYTHON=/path/to/python3",
        )
        return
    report.ok("Python", detail)

    # node-gyp resolves an interpreter in this order; a `python` that is missing
    # or points at Python 2 breaks source builds even when python3 is fine.
    override = os.environ.get("PYTHON")
    if override:
        version = parse_version(run([override, "--version"]) or "")
        if version and version[:2] >= MIN_PYTHON:
            report.ok("node-gyp interpreter", f"PYTHON={override} ({fmt(version)})")
        else:
            report.fail(
                "node-gyp interpreter",
                f"PYTHON={override} is not a usable Python 3",
                "Unset PYTHON or point it at a Python 3.9+ interpreter",
            )
        return

    found = run(["python3", "--version"]) or run(["python", "--version"])
    version = parse_version(found or "")
    if version and version[:2] >= MIN_PYTHON:
        report.ok("node-gyp interpreter", f"{found} on PATH")
    else:
        report.warn(
            "node-gyp interpreter",
            "no python3 on PATH",
            "Native rebuilds will fail; install python3 or set PYTHON=",
        )


def check_node(report: Report) -> tuple[int, ...]:
    raw = run(["node", "--version"])
    if raw is None:
        report.fail("Node.js", "not found on PATH", f"Install Node {fmt(MIN_NODE)}+ (see .nvmrc)")
        return ()
    version = parse_version(raw)
    if version < MIN_NODE:
        report.warn(
            "Node.js",
            f"{raw} — the project targets {fmt(MIN_NODE)}+ (untested below it)",
            "nvm install $(cat .nvmrc) && nvm use",
        )
    else:
        report.ok("Node.js", f"{raw} (LTS line 24)")
    return version


def check_npm(report: Report) -> None:
    raw = run(["npm", "--version"])
    if raw is None:
        report.fail("npm", "not found on PATH", "Reinstall Node, which bundles npm")
        return
    version = parse_version(raw)
    if version < MIN_NPM:
        report.warn(
            "npm",
            f"{raw} — the project targets {fmt(MIN_NPM)}+",
            "npm install -g npm@latest",
        )
    else:
        report.ok("npm", raw)


def check_pins(report: Report) -> None:
    """.nvmrc, package.json engines and this script must agree."""
    nvmrc = ROOT / ".nvmrc"
    if not nvmrc.exists():
        report.warn(".nvmrc", "missing", "Create one pinning the Node version")
        return
    pinned = parse_version(nvmrc.read_text())
    engines = json.loads((ROOT / "package.json").read_text()).get("engines", {})
    declared = parse_version(engines.get("node", ""))

    if pinned and declared and pinned >= declared and pinned[0] == MIN_NODE[0]:
        report.ok("Version pins", f".nvmrc {fmt(pinned)} matches engines {engines.get('node')}")
    else:
        report.warn(
            "Version pins",
            f".nvmrc says {fmt(pinned)}, package.json engines say {engines.get('node')}",
            "Make .nvmrc and package.json engines agree",
        )


def check_install(report: Report) -> None:
    if not (ROOT / "node_modules").is_dir():
        report.fail("Dependencies", "node_modules is missing", "npm ci")
        return
    report.ok("Dependencies", "node_modules present")


def check_native_abi(report: Report, node_version: tuple[int, ...]) -> None:
    """The check that matters: does the compiled binary match this Node?"""
    if not (ROOT / "node_modules").is_dir():
        return
    probe = (
        "try{"
        "const D=require('better-sqlite3');"
        "const d=new D(':memory:');d.exec('create table t(a)');"
        "console.log(JSON.stringify({ok:true,abi:process.versions.modules}));"
        "}catch(e){console.log(JSON.stringify({ok:false,abi:process.versions.modules,error:e.message}));}"
    )
    node = shutil.which("node")
    if not node:
        return
    out = subprocess.run(
        [node, "-e", probe], capture_output=True, text=True, cwd=ROOT / "server", check=False
    )
    try:
        result = json.loads(out.stdout.strip() or "{}")
    except json.JSONDecodeError:
        result = {}

    if result.get("ok"):
        report.ok("better-sqlite3", f"loads on Node ABI {result['abi']}")
    else:
        message = (result.get("error") or out.stderr or "did not load").splitlines()[0]
        report.fail(
            "better-sqlite3",
            f"ABI {result.get('abi', '?')}: {message[:90]}",
            "rm -rf node_modules && npm ci   (rebuilds against the current Node)",
        )


def check_seeded(report: Report) -> None:
    db = Path(os.environ.get("DB_PATH") or ROOT / "server" / "data" / "phonesystem.db")
    if db.exists() and db.stat().st_size > 0:
        report.ok("Demo database", f"{db.name} ({db.stat().st_size // 1024} KB)")
    else:
        report.warn("Demo database", "not seeded yet", "npm run seed", advisory=True)


def check_receptionist_templates(report: Report) -> None:
    """The AI receptionist templates are text that goes stale quietly."""
    source = ROOT / "server" / "src" / "data" / "receptionist-templates.js"
    try:
        dated = re.findall(
            r"name: '([^'\n]+)',\n(?:(?!\bname:).*\n){0,4}?\s*reviewed: '(\d{4})-(\d{2})'",
            source.read_text(encoding="utf-8"),
        )
    except OSError:
        return
    today = date.today()
    old = [
        name
        for name, year, month in dated
        if (today.year - int(year)) * 12 + today.month - int(month) > 18
    ]
    if old:
        report.warn(
            "AI receptionist templates",
            f"not read through for 18 months: {', '.join(old)}",
            "Read them in server/src/data/receptionist-templates.js, then set 'reviewed' to this month",
            advisory=True,
        )
    elif dated:
        report.ok("AI receptionist templates", f"{len(dated)}, all read through in the last 18 months")


def main() -> int:
    as_json = "--json" in sys.argv
    strict = "--strict" in sys.argv
    report = Report(strict=strict)

    check_python(report)
    node_version = check_node(report)
    check_npm(report)
    check_pins(report)
    check_install(report)
    check_native_abi(report, node_version)
    check_seeded(report)
    check_receptionist_templates(report)

    warned = sum(1 for r in report.rows if r["status"] == "warn")
    blocking = sum(1 for r in report.rows if r["status"] == "warn" and not r["advisory"])
    broke = sum(1 for r in report.rows if r["status"] == "fail")

    if as_json:
        print(
            json.dumps(
                {"ok": not report.failed, "strict": strict, "checks": report.rows}, indent=2
            )
        )
    else:
        report.render()
        if broke:
            print(colour("Not ready — fix the failures above, then re-run.", RED))
        elif blocking and strict:
            print(colour(f"{blocking} toolchain warning(s), failing because --strict.", RED))
        elif warned:
            plural = "s" if warned != 1 else ""
            print(colour(f"Ready to build and run ({warned} warning{plural}).", GREEN))
            print(colour("Warnings are advisory — the project should still run.", DIM))
        else:
            print(colour("Ready to build and run.", GREEN))
        print()

    return 1 if report.failed else 0


if __name__ == "__main__":
    sys.exit(main())
