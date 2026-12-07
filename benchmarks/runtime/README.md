# Local validator runtime measurements

```sh
scripts/build --localnet
npm ci
npm run build
SORS_LOCALNET_RPC_PORT=18999 SORS_LOCALNET_FAUCET_PORT=19910 benchmarks/runtime/run
```

`run [OUTPUT_JSON]` starts a fresh validator and writes one row per attempted
transaction in the trace. The default is [localnet.json](localnet.json).
The report records the build-time source revision, source dirty flag, SBF
digest, tooling and validator versions. It uses on-chain transaction metadata for CU and fees
and also simulates each signed transaction; the two CU counts agreed for
all 151 rows in this trace (109 successes, 42 expected rejections). Setup rent
is reported separately from fees. Participant/group addresses are fresh per
run; canonical PDA bump searches can change CU use between runs.

Each core operation below was sampled once per size, with its ATAs already
created. Sizes are signed legacy transactions including the compute budget
instruction. Every recorded transaction had one signature, paid 5,000
lamports in base fees and used no priority fee. The JSON includes the n=4
results, setup and rejected transactions, total/writable accounts, and all
samples for the repeated per-atom and per-escrow setup operations.

| Operation | n=2 CU / bytes / accounts | n=8 CU / bytes / accounts |
|---|---:|---:|
| LP deposit | 47,333 / 457 / 10 | 41,375 / 457 / 10 |
| LP withdrawal (funding) | 47,366 / 465 / 10 | 41,408 / 465 / 10 |
| Buy singleton | 40,007 / 467 / 10 | 42,938 / 467 / 10 |
| Sell singleton | 40,045 / 467 / 10 | 42,976 / 467 / 10 |
| Buy widest proper mask | same as singleton | 90,978 / 863 / 22 |
| Sell widest proper mask | same as singleton | 91,052 / 863 / 22 |
| Split full set | 42,828 / 523 / 12 | 92,483 / 919 / 24 |
| Merge full set | 42,855 / 523 / 12 | 92,582 / 919 / 24 |
| Activate widest wrapper | not applicable | 48,342 / 746 / 19 |
| Wrap widest mask | not applicable | 108,195 / 1,084 / 29 |
| Unwrap widest mask | not applicable | 107,989 / 1,084 / 29 |
| Freeze | 6,313 / 251 / 4 | 6,313 / 251 / 4 |
| Resolve (depth 0 at n=2; depth 16 at n=8) | 19,253 / 394 / 7 | 19,759 / 907 / 7 |
| Redeem | 38,748 / 457 / 10 | 32,729 / 457 / 10 |
| LP exit | 35,467 / 498 / 11 | 32,448 / 498 / 11 |

A wrapper requires at least two atoms and a proper subset, so n=2 has no
wrapper. The widest n=8 wrapper selects seven atoms. The largest observed
transaction was 1,084 bytes (148 below the 1,232-byte packet limit); the
highest observed execution was 108,195 CU (7.7% of 1,400,000 CU). The depth-16
proof transaction used 907 bytes, leaving 325 bytes of packet headroom. All
covered operations were within their engineering targets. These are localnet
measurements only.
