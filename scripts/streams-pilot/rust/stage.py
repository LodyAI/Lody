"""Prepare an isolated Cargo workspace. Never modify the Git cache or production lockfiles."""
from pathlib import Path
import argparse
import hashlib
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
args.add_argument(
    "--out",
    type=Path,
    default=None,
    help="Optional deterministic output directory for incremental Cargo cache reuse.",
)
opts = args.parse_args()
source = lody / "apps/cli-rs" if opts.target != "repo" else opts.repo.resolve() / "rust"
source_lock_bytes = (source / "Cargo.lock").read_bytes()
if rev.encode() not in source_lock_bytes:
    raise SystemExit("Review the new SDK revision before building this pilot.")
cache = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
matches = list(cache.glob(f"git/checkouts/loro-streams-*/{rev[:7]}/crates/streams-client"))
if len(matches) != 1:
    raise SystemExit(f"Run cargo fetch --locked in {source} to populate the pinned SDK first.")


def patch(root: Path, name: str) -> None:
    subprocess.run(
        ["patch", "-s", "-F", "0", "-p1", "-i", str(here / name)],
        cwd=root,
        stdout=subprocess.DEVNULL,
        check=True,
    )


def patch_target_paths(name: str) -> set[str]:
    targets: set[str] = set()
    for line in (here / name).read_text().splitlines():
        if line.startswith("+++ b/"):
            targets.add(line[len("+++ b/") :].split("\t", 1)[0].strip())
    return targets


def remove_path(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)


def sync_file_bytes(dst: Path, data: bytes, mode: int | None = None) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.is_symlink() or dst.is_dir():
        remove_path(dst)
    if dst.is_file() and dst.read_bytes() == data:
        return
    dst.write_bytes(data)
    if mode is not None:
        os.chmod(dst, mode)


def ensure_symlink(link: Path, target: Path) -> None:
    link.parent.mkdir(parents=True, exist_ok=True)
    if link.is_symlink():
        if os.readlink(link) == str(target):
            return
        link.unlink()
    elif link.exists():
        remove_path(link)
    link.symlink_to(target, target_is_directory=target.is_dir())


def sync_tree(
    src_root: Path,
    dst_root: Path,
    *,
    ignore_names: set[str],
    skip_rel_paths: set[str] | None = None,
) -> None:
    skip = skip_rel_paths or set()
    dst_root.mkdir(parents=True, exist_ok=True)
    expected_entries: dict[Path, set[str]] = {}

    for dirpath, dirnames, filenames in os.walk(src_root, followlinks=False):
        rel_dir = Path(dirpath).relative_to(src_root)
        dst_dir = dst_root / rel_dir
        dst_dir.mkdir(parents=True, exist_ok=True)

        kept_dirs: list[str] = []
        expected: set[str] = set()
        for d in list(dirnames):
            if d in ignore_names:
                continue
            rel = (rel_dir / d).as_posix()
            if rel in skip:
                expected.add(d)
                continue
            src_sub = Path(dirpath) / d
            dst_sub = dst_dir / d
            expected.add(d)
            if src_sub.is_symlink():
                ensure_symlink(dst_sub, Path(os.readlink(src_sub)))
            else:
                if dst_sub.is_symlink() or dst_sub.is_file():
                    remove_path(dst_sub)
                kept_dirs.append(d)
        dirnames[:] = kept_dirs

        for f in filenames:
            if f in ignore_names:
                continue
            rel = (rel_dir / f).as_posix()
            expected.add(f)
            if rel in skip:
                continue
            src_file = Path(dirpath) / f
            dst_file = dst_dir / f
            if src_file.is_symlink():
                ensure_symlink(dst_file, Path(os.readlink(src_file)))
            else:
                sync_file_bytes(dst_file, src_file.read_bytes(), src_file.stat().st_mode & 0o777)

        expected_entries[dst_dir] = expected

    # Remove stale files/dirs that no longer exist in `src_root`, preserving ignored/skipped entries.
    for dst_dir, expected in expected_entries.items():
        for entry in list(dst_dir.iterdir()):
            if entry.name in ignore_names or entry.name in expected:
                continue
            rel = entry.relative_to(dst_root).as_posix()
            if rel in skip:
                continue
            remove_path(entry)


out = opts.out.resolve() if opts.out is not None else Path(tempfile.mkdtemp(prefix="lody-network-pilot-"))
out.mkdir(parents=True, exist_ok=True)
sdk = out / "streams-client"

with tempfile.TemporaryDirectory(prefix="lody-pilot-patch-") as scratch_str:
    scratch = Path(scratch_str)
    tmp_sdk = scratch / "streams-client"
    shutil.copytree(matches[0], tmp_sdk, ignore=shutil.ignore_patterns("target"))
    patch(tmp_sdk, "sdk.patch")
    shutil.copy(here / "pilot.rs", tmp_sdk / "src")
    sync_tree(tmp_sdk, sdk, ignore_names={"target"})

    if opts.target == "sdk":
        sync_file_bytes(sdk / "Cargo.lock", source_lock_bytes)
        print(sdk)
    else:
        workspace = out / "apps" / source.name
        skip_paths = {"Cargo.toml", "Cargo.lock"}
        if opts.target == "cli":
            backend_targets = patch_target_paths("backend.patch")
            skip_paths.update(backend_targets)
            skip_paths.add("crates/backend/src/streams_pilot.rs")

        sync_tree(
            source,
            workspace,
            ignore_names={"target", "node_modules", ".git"},
            skip_rel_paths=skip_paths,
        )

        # Preserve Cargo's patched `Cargo.lock` across incremental builds while the upstream
        # `source/Cargo.lock` hash is unchanged.
        lock_marker = out / ".source-cargo-lock.sha256"
        lock_hash = hashlib.sha256(source_lock_bytes).hexdigest()
        ws_lock = workspace / "Cargo.lock"
        if not ws_lock.is_file() or not lock_marker.is_file() or lock_marker.read_text().strip() != lock_hash:
            ws_lock.write_bytes(source_lock_bytes)
            lock_marker.write_text(lock_hash + "\n")

        if opts.target == "cli":
            # Keep compile-time asset references working in the isolated clone.
            ensure_symlink(out / "packages", lody / "packages")
            ensure_symlink(out / "apps/cli", lody / "apps/cli")
            node_assets = source / "target/node-assets"
            if node_assets.is_dir():
                (workspace / "target").mkdir(exist_ok=True)
                ensure_symlink(workspace / "target/node-assets", node_assets)

            tmp_ws = scratch / "ws-patched"
            for rel in sorted(backend_targets):
                src_f = source / rel
                dst_f = tmp_ws / rel
                dst_f.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_f, dst_f)
            patch(tmp_ws, "backend.patch")
            for rel in sorted(backend_targets):
                patched_file = tmp_ws / rel
                sync_file_bytes(workspace / rel, patched_file.read_bytes())
            sync_file_bytes(
                workspace / "crates/backend/src/streams_pilot.rs",
                (here / "backend.rs").read_bytes(),
            )

        patched_manifest = (
            (source / "Cargo.toml").read_text()
            + '\n[patch."https://github.com/loro-dev/loro-streams"]\n'
            + 'loro-streams-client = { path = "../../streams-client" }\n'
        ).encode("utf-8")
        sync_file_bytes(workspace / "Cargo.toml", patched_manifest)
        print(workspace)
