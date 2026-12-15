"""Stage only tracked runtime sources, build outputs and locked server dependencies."""
import shutil
import subprocess
from pathlib import Path

here = Path(__file__).resolve().parent
repo = here.parents[1]
stage = here / ".build/stage"
if stage.exists():
    shutil.rmtree(stage)
stage.mkdir(parents=True, exist_ok=True)
for path in ["package.json", "package-lock.json", *[str(p.relative_to(repo)) for p in repo.glob("packages/*/package.json")]]:
    (stage / path).parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(repo / path, stage / path)
subprocess.run(["npm", "ci", "--workspace", "@dreamspan/server", "--workspace", "@dreamspan/shared",
                "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=stage, check=True)
modules = stage / "node_modules"
for pattern in ["@dreamspan", ".bin", "@img/sharp-libvips-*", "@img/sharp-linux*", "@rolldown/binding-*",
                "@napi-rs/canvas-*"]:
    for path in modules.glob(pattern):
        shutil.rmtree(path)
assert (modules / "@img/sharp-wasm32/index.cjs").exists()
for path in modules.rglob("*"):
    if path.is_symlink() or path.suffix in [".node", ".so"]:
        raise RuntimeError(f"Unexpected platform file {path}")
for workspace in ["server", "shared", "plugin-api"]:
    directory = "packages/" + workspace + "/src"
    shutil.rmtree(stage / directory, ignore_errors=True)
    for path in subprocess.check_output(["git", "ls-files", directory], cwd=repo, text=True).splitlines():
        if "/src/dev/" in path:
            continue
        (stage / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(repo / path, stage / path)
for path in ["packages/client/dist", "packages/server/dist/workers"]:
    shutil.rmtree(stage / path, ignore_errors=True)
    shutil.copytree(repo / path, stage / path, ignore=shutil.ignore_patterns("*.map"))
for path in (here / "payload").glob("*.mjs"):
    shutil.copyfile(path, stage / path.name)

# Narrow seams in the APK copy only. Fail if the upstream code changes.
def replace(path, old, new):
    file = stage / "packages/server/src" / path
    source = file.read_text()
    assert source.count(old) == 1
    file.write_text(source.replace(old, new))

replace("server.ts", 'import { createServer } from "node:http"',
        'import { createServer } from "../../../gate.mjs"')
replace("providers/Providers.ts", 'prepared.transport.fetchFor((route, target) => onRoute(describeRoute(route, target), route))',
        'syntheticFetch')
file = stage / "packages/server/src/providers/Providers.ts"
file.write_text('import { syntheticFetch } from "../../../../model.mjs"\n' + file.read_text())
