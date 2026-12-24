#!/usr/bin/env python3
"""Verify that each local fixture has a runner or a documented manual command."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NAME = re.compile(r"test-(?:.+)\.(?:py|rb|sh)|test_.+\.py")
CALL = re.compile(
    r'^\s*(?:(?:python3(?:\s+-[ISB])*|bash|sh|ruby|"\$PYTHON")\s+)?["\x27]?'
    r'(?:\$\{?(ROOT|PROJECT_ROOT|MODULE_DIR)\}?/|\./)?'
    r'((?:modules/[\w-]+/)?tests/test[-_][\w.$-]+)["\x27]?(?:\s|$)'
)


def commands(path):
    """Recognize direct invocations and the Console runner's explicit fixture list."""
    fixtures = []
    for line in path.read_text().splitlines():
        loop = re.fullmatch(r"\s*for fixture in ([\w -]+); do", line)
        if loop:
            fixtures = loop[1].split()
        match = CALL.match(line)
        if not match:
            continue
        base = path.parent.parent if match[1] == "MODULE_DIR" else ROOT
        if "$fixture" in match[2]:
            for name in fixtures:
                yield base / match[2].replace("$fixture", name)
        else:
            yield base / match[2]


def main():
    fixture = '"$ROOT/modules/example/tests/test-sample.py"'
    isolated = CALL.match(f"python3 -I -S -B {fixture}")
    assert isolated and isolated.groups() == ("ROOT", "modules/example/tests/test-sample.py")
    for prefix in ("python3 -c", "python3 -m", "bash -I"):
        assert not CALL.match(f"{prefix} {fixture}")

    directories = [ROOT / "tests", *ROOT.glob("modules/*/tests")]
    tests = {p for directory in directories for p in directory.iterdir()
             if NAME.fullmatch(p.name) and p.is_file()}
    runners = [p for directory in directories for p in directory.glob("run*.sh")]
    covered = set()
    while runners:
        runner = runners.pop()
        if "unittest discover -s tests -p 'test_*.py'" in runner.read_text():
            covered.update(runner.parent.glob("test_*.py"))
        for path in commands(runner):
            if path in tests and path not in covered:
                covered.add(path)
                if path.suffix == ".sh":
                    runners.append(path)

    readme = (ROOT / "tests/README.md").read_text()
    for section in re.split(r"^### ", readme, flags=re.M):
        if section.startswith("Manual "):
            covered.update(ROOT / m[2] for line in section.splitlines() if (m := CALL.match(line)))
    missing = sorted(str(path.relative_to(ROOT)) for path in tests - covered)
    if missing:
        raise SystemExit("Missing runner or manual command in tests/README.md:\n" + "\n".join(missing))
    print(f"Runner or manual command found for {len(tests)} local fixtures")


if __name__ == "__main__":
    main()
