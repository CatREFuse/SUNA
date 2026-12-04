#!/usr/bin/env python3
"""Inspect the delivered ZIP without extracting or printing its file inventory."""
import json
import hashlib
import plistlib
import re
import sys
from pathlib import Path
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
app_package = json.loads((root / "package.json").read_text())
bridge_package = json.loads((root / "plugins/suna-dsh/package.json").read_text())
archive = Path(sys.argv[1]) if len(sys.argv) > 1 else root / f"release/sandbook-{app_package['version']}-mac-arm64.zip"
with ZipFile(archive) as bundle:
    names = bundle.namelist()
    app_root = min((name.rsplit('/Contents/Info.plist', 1)[0] for name in names if name.endswith('/Contents/Info.plist')), key=lambda name: name.count('/'))
    resources = f'{app_root}/Contents/Resources'
    info = plistlib.loads(bundle.read(f'{app_root}/Contents/Info.plist'))
    backend_metadata = json.loads(bundle.read(f'{resources}/backend/package.json'))
    current_files = [file for folder in ['src', 'dist'] for file in (root / folder).rglob('*') if file.is_file() and not file.is_relative_to(root / 'src/ui')]
    mismatches = []
    for file in current_files:
        target = f'{resources}/backend/{file.relative_to(root).as_posix()}'
        if target not in names or hashlib.sha256(bundle.read(target)).digest() != hashlib.sha256(file.read_bytes()).digest():
            mismatches.append(str(file.relative_to(root)))
    bridge_archives = [name.rsplit('/', 1)[-1] for name in names if name.startswith(f'{resources}/backend/release/plugins/suna-dsh-bridge-')]
    expected_bridge_archives = [f"suna-dsh-bridge-{bridge_package['version']}.{extension}" for extension in ['zip', 'tgz', 'sha256']]
    project_data = [name for name in names if "/Resources/backend/" in name and re.search(
        r"/(?:\.data|\.qa|\.suna-dev|\.suna|artifacts|pet-test-assets|node_modules)/", name)]
    metadata = [name for name in names if any(
        part.startswith("._") or part == "__MACOSX" for part in name.split("/"))]
    user_data = [name for name in names if "/Resources/backend/" in name and re.search(
        r"(?:\.sqlite(?:-wal|-shm)?|runtime-model\.json|runtime-external\.json|accounts\.json)$", name)]
    report = {
        "archive": str(archive),
        "archiveBytes": archive.stat().st_size,
        "entries": len(names),
        "uncompressedBytes": sum(item.file_size for item in bundle.infolist()),
        "excludedProjectDataCount": len(project_data),
        "appleDoubleCount": len(metadata),
        "backendUserDataFileCount": len(user_data),
        "hasBundledNode": any(name.endswith("/Resources/dsh/bin/node") for name in names),
        "hasBuiltUI": any(name.endswith("/Resources/backend/dist/index.html") for name in names),
        "hasBridgePackage": any(name.endswith(f"/Resources/backend/release/plugins/suna-dsh-bridge-{bridge_package['version']}.tgz") for name in names),
        "expectedBridgeVersion": bridge_package["version"],
        "hasFixedConfiguration": any(name.endswith("/Resources/backend/src/core/config/r601.json") for name in names),
        "appVersion": info.get('CFBundleShortVersionString'),
        "backendVersion": backend_metadata.get('version'),
        "sourceFilesCompared": len(current_files),
        "sourceMismatches": mismatches,
        "onlyCurrentBridgeArchives": sorted(bridge_archives) == sorted(expected_bridge_archives),
        "zipIntegrity": bundle.testzip() is None,
    }
report["passed"] = (not project_data and not metadata and not user_data
                    and report["hasBundledNode"] and report["hasBuiltUI"] and report["hasBridgePackage"]
                    and report["hasFixedConfiguration"] and report['zipIntegrity']
                    and report['appVersion'] == report['backendVersion'] == app_package['version']
                    and not mismatches and report['onlyCurrentBridgeArchives'])
output = root / "artifacts/package-content-report.json"
output.parent.mkdir(exist_ok=True)
output.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
print(json.dumps(report, indent=2, ensure_ascii=False))
sys.exit(0 if report["passed"] else 1)
