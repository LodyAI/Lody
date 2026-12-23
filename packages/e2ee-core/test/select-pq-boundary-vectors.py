"""Selects the published boundary vectors in pq-boundary-vector.json. Standard library only.

Sources (fetch them yourself; this script does no network access):
  WYCHEPROOF  C2SP/wycheproof @ 3fa63dd0344a, testvectors_v1/{mldsa_65_verify_test,mlkem_768_encaps_test}.json
              Apache-2.0, see LICENSE.wycheproof. Selected and reshaped here; values are unchanged.
  NOTES       anthropics/crypto-notes @ a9d52cd52f439085d5bcb306a8c318cd258878e9 (MIT or CC0-1.0)
              notes/000003-fast-mlkem-mldsa/vectors/{edge_dsa,edge_kem}.txt
              notes/000002-fast-p521-p384/vectors/further.txt

Cases whose names differ only in a number form a family; at most FAMILY of them are kept, spread
from first to last. Expected results are the sources' own, never Lody's.

Run (from packages/e2ee-core/):
  python3 -I test/select-pq-boundary-vectors.py WYCHEPROOF NOTES > test/pq-boundary-vector.json
"""

import json
import re
import sys
from pathlib import Path

FAMILY = 4


def spread(cases: list[dict]) -> list[dict]:
    families: dict[tuple, list[dict]] = {}
    for case in cases:
        families.setdefault((re.sub(r"\d+", "#", case["name"].split(": ", 1)[1]), case["valid"]), []).append(case)
    kept = []
    for family in families.values():
        n = len(family)
        picks = range(n) if n <= FAMILY else [i * (n - 1) // (FAMILY - 1) for i in range(FAMILY)]
        kept += [family[i] for i in picks]
    return kept


def main() -> None:
    wycheproof, notes = (Path(p) for p in sys.argv[1:3])
    kem_dsa = notes / "notes/000003-fast-mlkem-mldsa/vectors"

    keys: list[str] = []

    def key_index(pk: str) -> int:
        if pk not in keys:
            keys.append(pk)
        return keys.index(pk)

    mldsa = []
    for group in json.loads((wycheproof / "mldsa_65_verify_test.json").read_text())["testGroups"]:
        for t in group["tests"]:
            assert t["result"] in ("valid", "invalid")
            mldsa.append(
                {
                    "name": f"wycheproof {t['tcId']}: {t['comment']}",
                    "valid": t["result"] == "valid",
                    "pk": group["publicKey"],
                    "msg": t["msg"],
                    "ctx": t.get("ctx", ""),
                    "sig": t["sig"],
                }
            )
    mldsa = spread(mldsa)
    # Order in edges.py: the accepted case, four one-bit changes, then a decreasing hint count.
    edge_names = [
        "t1 = 0 with one hint", "first byte of c_tilde", "last byte of c_tilde",
        "first hint padding byte", "last hint padding byte", "two rows share a hint index",
    ]
    lines = [l.split() for l in (kem_dsa / "edge_dsa.txt").read_text().splitlines()]
    edges = [l for l in lines if l[:2] == ["dsa-verify", "65"]]
    assert len(edges) == len(edge_names)
    for name, (_, _, ok, pk, form, msg, ctx, sig) in zip(edge_names, edges):
        assert form == "pure"
        mldsa.append(
            {"name": f"crypto-notes edge: {name}", "valid": ok == "1", "pk": pk,
             "msg": msg.strip("-"), "ctx": ctx.strip("-"), "sig": sig}
        )
    for case in mldsa:
        case["pk"] = key_index(case["pk"])

    mlkem = spread(
        [
            {"name": f"wycheproof {t['tcId']}: {t.get('comment') or 'ordinary key'}", "valid": t["result"] == "valid", "ek": t["ek"]}
            for group in json.loads((wycheproof / "mlkem_768_encaps_test.json").read_text())["testGroups"]
            for t in group["tests"]
        ]
    )
    for i, line in enumerate((kem_dsa / "edge_kem.txt").read_text().splitlines()):
        op, size, ok, *fields = line.split()
        if (op, size) == ("kem-check-ek", "768"):
            mlkem.append({"name": f"crypto-notes edge_kem.txt:{i + 1}", "valid": ok == "1", "ek": fields[0]})

    p384 = {"valid": [], "invalid": []}
    for line in (notes / "notes/000002-fast-p521-p384/vectors/further.txt").read_text().splitlines():
        if line.startswith("check p384 "):
            xy, answer = line.split()[2:]
            p384[{"ok": "valid", "reject": "invalid"}[answer]].append(xy)

    json.dump(
        {
            "source": (
                "Published boundary vectors selected by test/select-pq-boundary-vectors.py: "
                "C2SP/wycheproof @ 3fa63dd0344a (Apache-2.0, LICENSE.wycheproof) and "
                "anthropics/crypto-notes @ a9d52cd52f43 (MIT or CC0-1.0)."
            ),
            "mldsa65Keys": keys,
            "mldsa65Verify": mldsa,
            "mlkem768PublicKeys": mlkem,
            "p384PublicKeysXY": p384,
        },
        sys.stdout,
        indent=1,
        ensure_ascii=False,
    )
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
