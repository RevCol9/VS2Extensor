"""Check the final archive independently of vsce's source file selection."""
import json
import re
from pathlib import Path
from xml.etree import ElementTree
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
    package = json.loads(archive.read("extension/package.json"))
    manifest = ElementTree.fromstring(archive.read("extension.vsixmanifest"))
    identity = manifest.find("{*}Metadata/{*}Identity")
    if identity is None or any(identity.get(key) != package[field] for key, field in (
        ("Publisher", "publisher"), ("Id", "name"), ("Version", "version")
    )):
        raise SystemExit("VSIX identity differs from package.json")
    if archives[0].name != f"{package['name']}-{package['version']}.vsix":
        raise SystemExit("VSIX filename differs from package.json")

    # The Marketplace reads the rewritten Markdown from the archive.
    repo = package["repository"]["url"].removesuffix(".git")
    readme = archive.read("extension/readme.md").decode("utf-8")
    changelog = archive.read("extension/changelog.md").decode("utf-8")
    if f"{repo}/raw/main/media/readme/hero.png" not in readme or f"{repo}/blob/main/guides/zh-CN.md" not in readme:
        raise SystemExit("Marketplace README must link to the published guide and hero image on main")
    if not re.search(rf"^## {re.escape(package['version'])}(?:\s|$)", changelog, re.MULTILINE):
        raise SystemExit("CHANGELOG is missing the packaged version")
print(f"Verified {archives[0].name} ({len(names)} entries)")
