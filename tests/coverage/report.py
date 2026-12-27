"""Join the line hits of offline tests by original path and line, including unvisited files."""
import os
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

CONSOLE = Path("modules/ghostroute-console/app")
MINIMUM = 80
HARNESS = {CONSOLE / "scripts" / name for name in (
    "bench-dashboard.mjs", "prepare-e2e-server.mjs", "seed-gui-test-db.mjs",
)}


def load_lcov(report, directory):
    hits = defaultdict(set)
    for record in report.read_text().splitlines():
        if record.startswith("SF:"):
            name = Path(os.path.normpath(directory / record[3:]))
        elif record.startswith("DA:"):
            number, count, *_ = record[3:].split(",")
            if int(count) > 0:
                hits[name].add(int(number))
    if not any(hits.values()):
        raise ValueError(f"No recorded lines in {report.name}")
    return hits


def source_kind(path):
    if "tests" in path.parts or path in HARNESS or path.name.endswith((".d.ts", ".d.mts")):
        return None
    if path.suffix == ".py" or (not path.suffix and path.read_bytes()[:100].startswith(
            (b"#!/usr/bin/env python3", b"#!/usr/bin/python3"))):
        return "Python"
    if path.is_relative_to(CONSOLE) and path.relative_to(CONSOLE).parts[0] not in ("src", "scripts"):
        return None  # Next, Tailwind and test configuration
    if path.suffix in (".mjs", ".js", ".cjs", ".ts", ".tsx"):
        return "Node / UI"
    return None


def counts(lines, hits):
    return len(lines & hits), len(lines)


def meets_threshold(covered, total):
    return total > 0 and covered * 100 >= MINIMUM * total


def main(work):
    import coverage
    unit = load_lcov(work / "node.lcov", CONSOLE)
    server = load_lcov(work / "server.lcov", CONSOLE)
    for page in ("src/app/page.tsx", "src/app/m/page.tsx"):
        if not server.get(CONSOLE / page):
            raise ValueError(f"Missing browser coverage for {page}")
    py = coverage.Coverage(config_file=os.environ["COVERAGE_RCFILE"])
    py.combine(data_paths=[str(work / "python")])
    paths = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others",
                                     "--exclude-standard", "--", "modules", "ansible", "scripts"])
    totals = defaultdict(Counter)
    for path in sorted({Path(name) for name in os.fsdecode(paths).split("\0") if name}):
        if not path.is_file() or path.is_symlink():
            continue
        kind = source_kind(path)
        if not kind:
            continue
        if kind == "Python":
            _, statements, _, missing, _ = py.analysis2(str(path))
            n, size = len(statements) - len(missing), len(statements)
        else:
            lines = {i for i, line in enumerate(path.read_text().splitlines(), 1)
                     if line.strip() and not line.lstrip().startswith(("//", "/*", "*"))}
            n, size = counts(lines, unit[path] | server[path])
        module = path.parts[1] if path.parts[0] == "modules" else path.parts[0]
        for group in (kind, "All measured code", "Module / " + module):
            totals[group].update(covered=n, total=size, files=1)
        if size and not n:
            print(f"No lines hit: {path} ({size})")

    required = {"All measured code", "Module / traffic-intelligence", "Module / ghostroute-console"}
    failed = required - totals.keys()
    for name, result in sorted(totals.items()):
        n, size = result["covered"], result["total"]
        print(f"{name:<38} {n:6}/{size:<6} {100*n/max(size, 1):6.2f}%  {result['files']} files")
        if name in required and not meets_threshold(n, size):
            failed.add(name)
    if not totals["Python"]["covered"] or not totals["Node / UI"]["covered"]:
        raise SystemExit("Missing runtime coverage")
    if failed:
        raise SystemExit(f"Below {MINIMUM}% or missing: " + ", ".join(sorted(failed)))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
