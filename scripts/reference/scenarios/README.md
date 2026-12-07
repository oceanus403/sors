# Scenario fixtures

From the repository root, run `python3 scripts/reference/scenarios/generate.py`
to generate the JSON files in `tests/fixtures/scenarios/`, or add `--check` to
verify them byte for byte. The generator uses Python's standard library only.
Leaf and parent encodings follow [PROTOCOL §6](../../../docs/PROTOCOL.md#6-scenario-settlement).

## Version 1 formats

- **Expanded** (`depth-0.json`, `depth-1.json`, `invalid.json`): `version` and
  `cases`. Each case contains `name`, `group` (base58), `leaf_index` (integer),
  `expiry` and `price` (decimal strings), `nonce` (hex), `depth` (integer),
  `leaves` (all hashes in index order), `root` (hex), and `siblings` (hex hashes,
  ordered leaf to root). Cases in `invalid.json` deliberately fail verification.
- **Compact** (`depth-16.json`): `version`, `group`, `expiry`, `depth`,
  `leaf_derivation`, `root`, and `proofs`. Each proof has an integer
  `leaf_index` and exactly `depth` hex `siblings`, ordered leaf to root.
  `leaf_derivation.price = "index_except_canonical"` means the unsigned price
  equals the leaf index except at integer `canonical_index`, where it is
  `canonical_price` (a decimal string). `leaf_derivation.nonce =
  "sha256_index_le_u32"` means the nonce is SHA-256 of the four unsigned
  little-endian index bytes. Apply these rules to all 65,536 indices with the
  shared group and expiry to reconstruct the tree and its root. The file
  includes proofs for 0, 1, 32767, 32768, the canonical index, and 65535.
