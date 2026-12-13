#!/usr/bin/env python3
"""Scan scripts/*.user.js, parse Userscript metadata, write scripts/index.json
and regenerate the table between <!-- SCRIPTS:START --> / <!-- SCRIPTS:END --> in README.md.

Usage:
  python3 tools/gen_index.py            # check; prints what would change
  python3 tools/gen_index.py --write    # rewrite index.json + README table
Exit code 1 when --check finds problems (missing @downloadURL, duplicate names).
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"
README = ROOT / "README.md"
INDEX = SCRIPTS / "index.json"

META_RE = re.compile(r"^\s*//\s*@([\w:-]+)(?:\s+(.*?))?\s*$")
BLOCK_RE = re.compile(r"//\s*==UserScript==(.*?)//\s*==/UserScript==", re.S)
RAW = "https://raw.githubusercontent.com/dumbzombies/userscripts/main/scripts/"


def parse(path: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    block = BLOCK_RE.search(text)
    meta: dict[str, list[str]] = {}
    for line in (block.group(1) if block else text).splitlines():
        m = META_RE.match(line)
        if not m:
            continue
        key, val = m.group(1), (m.group(2) or "").strip()
        meta.setdefault(key, []).append(val)

    def one(key: str, default: str = "") -> str:
        return meta.get(key, [default])[0]

    matches = [v for k in ("match", "include") for v in meta.get(k, [])]
    return {
        "name": one("name") or path.stem,
        "version": one("version") or "0.0.0",
        "description": one("description"),
        "author": one("author"),
        "namespace": one("namespace"),
        "match": matches,
        "grant": meta.get("grant", []),
        "require": meta.get("require", []),
        "file": path.name,
        "install": RAW + path.name,
        "downloadURL": one("downloadURL"),
        "updateURL": one("updateURL"),
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "bytes": path.stat().st_size,
    }


def table(entries: list[dict]) -> str:
    if not entries:
        return "_No scripts yet._\n"
    rows = [
        "| Script | Version | Description | Install |",
        "| --- | --- | --- | --- |",
    ]
    for e in sorted(entries, key=lambda x: x["name"].lower()):
        desc = e["description"].replace("|", "\\|")
        rows.append(
            f"| [{e['name']}](scripts/{e['file']}) | `{e['version']}` | {desc} "
            f"| [Install]({e['install']}) |"
        )
    return "\n".join(rows) + "\n"


def main() -> int:
    write = "--write" in sys.argv
    files = sorted(SCRIPTS.glob("*.user.js"))
    entries, problems = [], []
    seen: dict[str, str] = {}
    for f in files:
        e = parse(f)
        entries.append(e)
        if e["name"].lower() in seen:
            problems.append(f"{f.name}: duplicate @name '{e['name']}' (also in {seen[e['name'].lower()]})")
        seen.setdefault(e["name"].lower(), f.name)
        if not e["downloadURL"].startswith("http"):
            problems.append(f"{f.name}: missing @downloadURL (auto-update will not work)")
        if not e["updateURL"].startswith("http"):
            problems.append(f"{f.name}: missing @updateURL (auto-update will not work)")
        if not e["match"]:
            problems.append(f"{f.name}: no @match / @include")

    payload = {"count": len(entries), "scripts": entries}
    new_index = json.dumps(payload, indent=2) + "\n"

    old_readme = README.read_text(encoding="utf-8") if README.exists() else ""
    new_readme = old_readme
    if "<!-- SCRIPTS:START -->" in old_readme:
        new_readme = re.sub(
            r"(<!-- SCRIPTS:START -->\n).*?(\n<!-- SCRIPTS:END -->)",
            lambda m: m.group(1) + table(entries) + m.group(2).lstrip("\n"),
            old_readme,
            flags=re.S,
        )

    changed = []
    if not INDEX.exists() or INDEX.read_text(encoding="utf-8") != new_index:
        changed.append(INDEX)
    if new_readme != old_readme:
        changed.append(README)

    print(f"{len(entries)} script(s): {', '.join(e['file'] for e in entries) or '—'}")
    print("problems:" if problems else "problems: none")
    for p in problems:
        print("  -", p)
    print("changed:" if changed else "changed: none")
    for c in changed:
        print("  ~", c.relative_to(ROOT))

    if write:
        INDEX.parent.mkdir(parents=True, exist_ok=True)
        INDEX.write_text(new_index, encoding="utf-8")
        if new_readme != old_readme:
            README.write_text(new_readme, encoding="utf-8")
        print("written.")

    return 1 if problems and "--strict" in sys.argv else 0


if __name__ == "__main__":
    sys.exit(main())
