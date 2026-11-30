"""Build the AgentCore Runtime direct code deployment package for the voice agent.

AgentCore runs the zip on Python 3.13, Amazon Linux 2023, arm64. This script:

1. Installs the pinned dependencies (agent/requirements.txt) as arm64 Linux wheels with uv,
   whatever machine it runs on (Windows, macOS or Linux; no Docker needed).
2. Adds agent/strands_agent.py at the root of the zip (the runtime entry point).
3. Writes the zip with POSIX permissions (644 files, 755 directories and native libraries),
   because AgentCore can't read files that a Windows zip tool leaves without permissions.
4. Uses fixed timestamps so the same inputs produce the same zip.

Usage (CDK runs this automatically while synthesizing the runtime stack):

    uv run --no-project python scripts/package_agent.py agent/dist/deployment_package.zip
"""

import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

AGENT_DIR = Path(__file__).resolve().parent.parent / "agent"
ENTRY_POINT = "strands_agent.py"
PYTHON_VERSION = "3.13"
PLATFORM = "aarch64-manylinux2014"
MAX_ZIPPED_MB = 250
MAX_UNZIPPED_MB = 750
FIXED_DATE = (1980, 1, 1, 0, 0, 0)


def install_dependencies(target: Path) -> None:
    subprocess.run(
        [
            "uv", "pip", "install",
            "--quiet",
            "--requirement", str(AGENT_DIR / "requirements.txt"),
            "--target", str(target),
            "--python-platform", PLATFORM,
            "--python-version", PYTHON_VERSION,
            "--only-binary", ":all:",
        ],
        check=True,
    )


def write_zip(source: Path, output: Path) -> tuple[int, int]:
    files, unzipped_bytes = 0, 0
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for root, dirs, names in os.walk(source):
            dirs[:] = sorted(d for d in dirs if d != "__pycache__")
            relative = Path(root).relative_to(source).as_posix()
            if relative != ".":
                entry = zipfile.ZipInfo(f"{relative}/", FIXED_DATE)
                entry.create_system = 3  # Unix, so external_attr carries POSIX mode bits
                entry.external_attr = (0o40755 << 16) | 0x10
                archive.writestr(entry, b"")
            for name in sorted(names):
                if name.endswith(".pyc"):
                    continue
                path = Path(root) / name
                arcname = name if relative == "." else f"{relative}/{name}"
                executable = name.endswith(".so") or ".so." in name or "/bin/" in f"/{arcname}"
                entry = zipfile.ZipInfo(arcname, FIXED_DATE)
                entry.create_system = 3
                entry.external_attr = (0o100755 if executable else 0o100644) << 16
                entry.compress_type = zipfile.ZIP_DEFLATED
                data = path.read_bytes()
                archive.writestr(entry, data)
                files += 1
                unzipped_bytes += len(data)
    return files, unzipped_bytes


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    output = Path(sys.argv[1]).resolve()
    with tempfile.TemporaryDirectory(prefix="agent-package-") as tmp:
        staging = Path(tmp) / "package"
        print(f"Installing dependencies for Python {PYTHON_VERSION} on {PLATFORM}...")
        install_dependencies(staging)
        shutil.copy2(AGENT_DIR / ENTRY_POINT, staging / ENTRY_POINT)
        files, unzipped = write_zip(staging, output)

    zipped_mb, unzipped_mb = output.stat().st_size / 1e6, unzipped / 1e6
    print(f"Wrote {output} ({files} files, {zipped_mb:.1f} MB zipped, {unzipped_mb:.1f} MB unzipped)")
    if zipped_mb > MAX_ZIPPED_MB or unzipped_mb > MAX_UNZIPPED_MB:
        print(f"Package exceeds AgentCore limits ({MAX_ZIPPED_MB} MB zipped, {MAX_UNZIPPED_MB} MB unzipped)")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
