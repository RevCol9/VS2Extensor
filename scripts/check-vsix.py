"""Check the final archive independently of vsce's source file selection."""
from pathlib import Path
from zipfile import ZipFile

expected = {
    "[Content_Types].xml",
    "extension.vsixmanifest",
    "extension/package.json",
    "extension/package.nls.json",
    "extension/package.nls.zh-cn.json",
    "extension/readme.md",
    "extension/changelog.md",
    "extension/SECURITY.md",
    "extension/LICENSE.txt",
    "extension/THIRD_PARTY_NOTICES.md",
    "extension/vendor/agy-core/LICENSE",
    "extension/media/activity.svg",
    "extension/media/icon.png",
    "extension/dist/extension.cjs",
    "extension/dist/scan-worker.cjs",
    "extension/dist/collaboration-worker.cjs",
    "extension/dist/pairing-worker.cjs",
    "extension/dist/context-mcp.cjs",
}

archives = list(Path.cwd().glob("extensor-*.vsix"))
if len(archives) != 1:
    raise SystemExit(f"Expected one VSIX, found {len(archives)}")
with ZipFile(archives[0]) as archive:
    names = archive.namelist()
    if len(names) != len(set(names)) or set(names) != expected:
        raise SystemExit(f"Invalid VSIX manifest: missing {sorted(expected - set(names))}, "
                         f"unexpected {len(set(names) - expected)}, duplicates {len(names) - len(set(names))}")
    if archive.testzip() is not None:
        raise SystemExit("Corrupt VSIX entry")
print(f"Verified {archives[0].name} ({len(names)} entries)")
