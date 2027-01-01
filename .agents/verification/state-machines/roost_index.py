#!/usr/bin/env python3
"""Run the bounded Roost index check and its native execution witnesses."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile

from check import ROOT, SKILL, require, run_tlc, tlc_tools


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    mapping = json.loads((SKILL / "roost-index.json").read_text())
    for path, digest in mapping["sources"].items():
        require(hashlib.sha256((ROOT / path).read_bytes()).hexdigest() == digest,
                f"Review the Roost mapping for {path} before rerunning.")
    out = args.out.resolve() if args.out else Path(tempfile.mkdtemp(prefix="roost-index-"))
    require(not out.is_relative_to(ROOT), "Store TLC output outside this repository.")
    if args.out:
        out.mkdir(parents=True, exist_ok=False)
    print("Product", mapping["syncCommit"], "artifacts", out, flush=True)
    java, jar = tlc_tools()
    source = (SKILL / "RoostIndex.tla").read_text().replace("MODULE RoostIndex", "MODULE Model")
    config = (SKILL / "roost-index.cfg").read_text()
    for fault, expected in [
        ("none", None), ("omitHead", "BatchFits"), ("wholeRow", "BatchFits"),
        ("early", "Complete"), ("unguarded", "Complete"), ("stale", "Current"),
        ("wait", "EventuallyFree"), ("waitNotice", "EventuallyFree"), ("skipDrain", "Drained"),
    ]:
        profile = config.replace('Fault = "none"', f'Fault = "{fault}"')
        result = run_tlc(java, jar, source, profile, out / fault)
        if expected is None:
            code, witness = 0, "Model checking completed. No error has been found."
        elif expected == "EventuallyFree":
            code, witness = 13, "Temporal properties were violated"
        else:
            code, witness = 12, f"Invariant {expected} is violated"
        require(result["exit"] == code and witness in result["output"], f"Inspect {out / fault}")
        print(fault, result["distinctStates"], "PASS" if not expected else f"caught {expected}", flush=True)
    subprocess.run(["node", "node_modules/vitest/vitest.mjs", "run", "--maxWorkers=1",
                    "--no-cache", "tests/roost-session-backend-contract-queries-part-2.test.ts"],
                   cwd=ROOT / "apps/cli", check=True)


if __name__ == "__main__":
    main()
