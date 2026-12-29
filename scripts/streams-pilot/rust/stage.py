"""Prepare a throwaway Cargo workspace. Never modify the Git cache or production lockfiles."""
from pathlib import Path
import argparse
import os
import shutil
import subprocess
import tempfile

here = Path(__file__).resolve().parent
lody = here.parents[2]
rev = "7301b3a9262e807e24f2565c1868c7874f3d1d1a"
args = argparse.ArgumentParser(description=__doc__)
args.add_argument("target", choices=["cli", "repo", "sdk"])
args.add_argument("--repo", type=Path, default=lody.parent / "loro-repo")
opts = args.parse_args()
source = lody / "apps/cli-rs" if opts.target != "repo" else opts.repo.resolve() / "rust"
if rev not in (source / "Cargo.lock").read_text():
    raise SystemExit("Review the new SDK revision before building this pilot.")
cache = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
matches = list(cache.glob(f"git/checkouts/loro-streams-*/{rev[:7]}/crates/streams-client"))
if len(matches) != 1:
    raise SystemExit(f"Run cargo fetch --locked in {source} to populate the pinned SDK first.")
out = Path(tempfile.mkdtemp(prefix="lody-network-pilot-"))
sdk = out / "streams-client"

def patch(root, name):
    subprocess.run(["patch", "-s", "-F", "0", "-p1", "-i", str(here / name)],
                   cwd=root, stdout=subprocess.DEVNULL, check=True)

shutil.copytree(matches[0], sdk, ignore=shutil.ignore_patterns("target"))
patch(sdk, "sdk.patch")
shutil.copy(here / "pilot.rs", sdk / "src")
if opts.target == "sdk":
    shutil.copy(source / "Cargo.lock", sdk)
    print(sdk)
else:
    workspace = out / "apps" / source.name
    shutil.copytree(source, workspace, symlinks=True, ignore=shutil.ignore_patterns("target", "node_modules", ".git"))
    if opts.target == "cli":
        # Keep compile-time asset references working in the isolated clone.
        (out / "packages").symlink_to(lody / "packages", target_is_directory=True)
        (out / "apps/cli").symlink_to(lody / "apps/cli", target_is_directory=True)
        node_assets = source / "target/node-assets"
        if node_assets.is_dir():
            (workspace / "target").mkdir(exist_ok=True)
            (workspace / "target/node-assets").symlink_to(node_assets, target_is_directory=True)
        patch(workspace, "backend.patch")
        shutil.copy(here / "backend.rs", workspace / "crates/backend/src/streams_pilot.rs")
    with (workspace / "Cargo.toml").open("a") as manifest:
        manifest.write('\n[patch."https://github.com/loro-dev/loro-streams"]\n'
                       'loro-streams-client = { path = "../../streams-client" }\n')
    print(workspace)
