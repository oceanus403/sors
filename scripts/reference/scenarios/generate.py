#!/usr/bin/env python3
"""Generate or check the scenario fixtures with the Python stdlib; see README.md."""

import argparse
import hashlib
import json
import struct
from pathlib import Path

OUTPUT = Path(__file__).resolve().parents[3] / "tests/fixtures/scenarios"
BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
# Group PDA for creator bytes [42; 32], group_id 0 and the Sors program ID.
GROUP = "CnKjKLrYXfme3Ri5u1763n3r8U6QUHmwVBeHcEkBV1b4"
EXPIRY = 2_000_000_000


def decode_pubkey(encoded):
    number = 0
    for char in encoded:
        number = number * 58 + BASE58.index(char)
    return number.to_bytes(32, "big")


def nonce_at(index):
    return hashlib.sha256(struct.pack("<I", index)).digest()


def parent(left, right):
    return hashlib.sha256(b"SORS_SCENARIO_NODE_V1" + left + right).digest()


def build_tree(depth, selected, price, expiry):
    group_bytes = decode_pubkey(GROUP)
    leaves = []
    for index in range(1 << depth):
        observation = price if index == selected else index
        leaves.append(hashlib.sha256(
            b"SORS_SCENARIO_LEAF_V1" + group_bytes
            + struct.pack("<IqQ", index, expiry, observation) + nonce_at(index)
        ).digest())

    row = leaves
    levels = [row]
    while len(row) > 1:
        row = [parent(left, right) for left, right in zip(row[::2], row[1::2])]
        levels.append(row)
    return levels


def proof_at(levels, index):
    siblings = [row[(index >> height) ^ 1] for height, row in enumerate(levels[:-1])]
    digest = levels[0][index]
    for height, sibling in enumerate(siblings):
        digest = parent(sibling, digest) if (index >> height) & 1 else parent(digest, sibling)
    assert digest == levels[-1][0]
    return [sibling.hex() for sibling in siblings]


def build_case(name, depth, selected, price, expiry=EXPIRY):
    levels = build_tree(depth, selected, price, expiry)
    return {
        "name": name,
        "group": GROUP,
        "leaf_index": selected,
        "expiry": str(expiry),
        "price": str(price),
        "nonce": nonce_at(selected).hex(),
        "depth": depth,
        "leaves": [leaf.hex() for leaf in levels[0]],
        "root": levels[-1][0].hex(),
        "siblings": proof_at(levels, selected),
    }


def compact_depth_16():
    canonical_index = 0xA596
    canonical_price = (1 << 64) - 1
    levels = build_tree(16, canonical_index, canonical_price, EXPIRY)
    return {
        "version": 1,
        "group": GROUP,
        "expiry": str(EXPIRY),
        "depth": 16,
        "leaf_derivation": {
            "price": "index_except_canonical",
            "nonce": "sha256_index_le_u32",
            "canonical_index": canonical_index,
            "canonical_price": str(canonical_price),
        },
        "root": levels[-1][0].hex(),
        "proofs": [
            {"leaf_index": index, "siblings": proof_at(levels, index)}
            for index in (0, 1, 32767, 32768, canonical_index, 65535)
        ],
    }


def expanded_fixtures():
    yield "depth-0.json", [build_case("depth_0_zero_price", 0, 0, 0, expiry=-42)]
    yield "depth-1.json", [
        build_case("depth_1_first_strike", 1, 0, 100),
        build_case("depth_1_second_strike", 1, 1, 200),
    ]
    base = build_case("base", 2, 1, 100)
    yield "invalid.json", [
        dict(base, name="invalid_root", root="00" * 32),
        dict(base, name="invalid_sibling", siblings=["00" * 32, base["siblings"][1]]),
        dict(base, name="invalid_order", siblings=base["siblings"][::-1]),
        dict(base, name="invalid_missing_sibling", siblings=base["siblings"][:-1]),
        dict(base, name="invalid_extra_sibling", siblings=base["siblings"] + ["00" * 32]),
        dict(base, name="invalid_leaf_index", leaf_index=2),
        dict(base, name="invalid_price", price="101"),
        dict(base, name="invalid_nonce", nonce="00" * 32),
        dict(base, name="invalid_expiry", expiry=str(EXPIRY - 1)),
    ]


def fixtures():
    for filename, cases in expanded_fixtures():
        yield filename, {"version": 1, "cases": cases}
    yield "depth-16.json", compact_depth_16()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="compare rather than write fixtures")
    args = parser.parse_args()
    for filename, fixture in fixtures():
        data = (json.dumps(fixture, indent=2) + "\n").encode()
        path = OUTPUT / filename
        if args.check:
            if path.read_bytes() != data:
                parser.exit(1, f"{path}: fixture differs from generator output\n")
            print(f"{filename}: byte-identical")
        else:
            path.write_bytes(data)
            print(f"{filename}: generated")


if __name__ == "__main__":
    main()
