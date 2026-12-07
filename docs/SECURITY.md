# Security model

Sors checks that shared collateral covers the claims that can pay, and that payoff-preserving conversions cannot create or release assets without their required backing. The following invariants apply to every group independently.

## Trust boundary

The program, Solana runtime and legacy SPL Token program enforce the financial state transitions. The SDK, client applications, RPC response, scenario publisher, transaction relayer and any off-chain calculations are untrusted for authorization. The upgrade authority is a trust assumption: the Devnet deployment tooling assigns it to the deployment fee payer. The current authority, `9Wr9K8wkExyPf4C545cZywceK4NaapWqwcsaqBwgHjVW`, is a test-only key held by the deployment operator. The deployment is upgradeable and does not claim an independent audit. Test collateral has no monetary value and the faucet is deliberately unrestricted in aggregate. No real-world oracle or production custody is asserted.

The immutable scenario commitment establishes which terminal observation is admissible, not whether it represents reality. The publisher's pre-market fixture selection and availability are explicit limitations; publicly available fixture data enables a reproducible demo, not a meaningful prediction contest. Withheld proof locks claims and LP capital; there is no discretionary resolution backdoor.

## Safety invariants

| ID | Invariant |
|---|---|
| I01 | Every group has a fixed valid partition; every terminal price maps to exactly one winner. |
| I02 | Exact marginal price numerators are nonnegative and sum to their common denominator; derived prices equal sums of atom prices. |
| I03 | Each successful trade uses the exact signed-ceiling potential difference, immutable fee and user slippage bounds. |
| I04 | Before resolution, actual atomic mint supply <= tracked liability for each atom and vault collateral >= max tracked liabilities. |
| I05 | After resolution, vault collateral >= actual winning mint supply; every winner unit redeems for exactly one collateral unit. |
| I06 | Complete-set split/merge changes each liability and vault balance by equal quantity and leaves AMM q unchanged. |
| I07 | Each wrapper has at least its outstanding supply of every required atom in canonical escrow. Wrapping/unwrapping does not change total atom supply or l. |
| I08 | Only authorized program PDAs mint claims/shares or transfer vault/escrow funds; no alternate mint or token program accepted. |
| I09 | LP funds cannot leave while Open/Frozen; post-settlement LP exit cannot spend winner reserves. |
| I10 | Resolution is permissionless, one-time, not before expiry, and bound to the stored root/index/timestamp/group; cannot select another winner. |
| I11 | Every financial instruction succeeds in its entirety or changes no state; no partially executed basket. |
| I12 | All arithmetic, casts, indexing and amount changes are checked and bounded; malformed instructions cannot panic or create claims. |
| I13 | Every group is financially isolated; collateral, claims and wrappers cannot be substituted across groups. |
| I14 | Only localnet/Devnet are supported by build/deploy/client tooling. No trusted off-chain pricing, LLM, learned model or private decision service participates in execution. |

## Threats and required mitigations

| Threat | Mitigation |
|---|---|
| Account substitution, arbitrary CPI, wrong token program, forged PDA | Canonical seeds/bumps/owner/mint/authority checks; fixed CPI program; strict account lists |
| Writable aliasing, repeated atom or escrow | Exact ascending index order, length and distinct writable accounts; reject aliases |
| Integer overflow, signed rounding exploits | i128 checked intermediates, quantity caps, exact rational formula, signed ceiling; test edge cases |
| Round-trip cash extraction | Vault-favorable signed rounding and fees, zero-trade rejection, explicit post-solvency; test cycles and complete-set equivalence |
| Free unbounded issuance at zero marginal price | Fixed q/l/amount bounds, finite trade quote and zero-gross rejection, explicit collateral checks |
| Direct holder burns or donated tokens | Conservative l, actual supply in settlement, actual vault amount, backing >= wrapper supply; no sweep |
| LP dilution or premature withdrawal | Fixed-b funding epoch, share supply checks, no open/frozen redemptions, residual after winner reserve |
| Wrong timestamp, root replay, wrong leaf, wrong proof ordering | Immutable group-bound hash domain, exact depth/index, chain clock, status gate and single winner calculation |
| Expiry race | Check Clock in every financial instruction, not client time or persisted status alone |
| Account creation griefing | Canonical idempotent ATA creation, explicit staged state and activation checks; no value movement before setup complete |
| Missing proof or network outage | Publish deterministic fixture/proof builder; disclose lack of production liveness guarantees; no fabricated fallback |
| Stale quote, price manipulation, front-running | Exact max payment/min receipt, confirmed state refresh; do not claim MEV resistance or truthful probability |
| Shared-account contention and oversized transactions | Per-group accounts, bounded masks/depth, measured transaction sizes/CU; atomic failure rather than partial execution |
| Malicious dependency or credential leak | Review dependencies, pin lockfiles, scan secrets, no private keys in repo or web artifacts |

## Token and authority controls

Accept only canonical mints and accounts under the legacy SPL Token program. Claims, shares and collateral have no freeze authority, transfer hooks or transfer fees; Token-2022 and untrusted token substitutes are unsupported. The [account model](ARCHITECTURE.md#2-accounts-and-authority-model) specifies the PDAs, canonical ATAs and exclusive signing authorities.

## Network and deployment controls

- Devnet deployment must be opt-in. Verify the RPC genesis hash against the official Devnet genesis hash before any signing or deployment. Localnet must use loopback or an explicitly authorized isolated validator with the expected genesis identity. A URL substring does not establish cluster identity; fail closed on mismatch.
- Clients use verified environment configuration and reject unexpected cluster identity before building transactions. No mainnet deployment files, production network selector, production integration or network fallback are supported.
- Verify the program ID, mint and config after deployment. Write only public deployment metadata to a documented local output location; keep private keys outside the checkout and omit keys and RPC credentials from metadata.

## Review requirements

Review every instruction's writable accounts, signer requirements, PDA signing seeds, CPI ordering, state reloads, arithmetic bounds and pre/post conditions. Independently check the economic proof against implementation and ensure rounding cannot drain the vault through cycles. Enumerate every possible winner for small fixtures. Review both positive and negative paths. Test that direct burns, direct donations and SPL token transfers do not invalidate accounting or permit extraction. Verify the actual build and cluster configuration, not just documentation. This is a test-network implementation and must not claim production-grade audit or real-funds readiness.
