# @sors/sdk

Strict TypeScript ESM client for the Sors local validator and Solana Devnet deployments.
From the repository root with Node 24.23.0, run `npm ci`, then `npm run build`. The build generates
bindings from the committed Anchor IDL; do not edit the generated source.

Use `connectSors({ network: "localnet", expectedGenesisHash })` or
`connectSors({ network: "devnet", programId })`. Obtain the expected Localnet genesis hash
from trusted validator setup, not the RPC endpoint being checked. Both networks check the
RPC genesis at connection and when preparing a transaction; Devnet uses its fixed public hash.
The standalone `verifyNetwork(config, rpc)` takes the same network identity fields.
`new SorsInstructions(programId)` creates unsigned instructions without RPC,
wallet, or clock dependencies. Use `prepareTransaction` with a wallet fee payer and sign with
the required signers. `buildTransaction` is the offline equivalent when a lifetime is already known.

Use `decodeSorsAccount` with an RPC account response and its address to verify program ownership and
canonical account identity; `decodeGroup`, `decodeConfig` and `decodeWrapper` decode raw bytes.
Use `buildCreateUserAta` to create the user's canonical SPL ATAs before using instructions that
require them. Sors builders use the legacy SPL Token program and assemble remaining accounts
without accepting caller-provided lists.

Groups use fixed-width arrays; slice `q` and `l` to `group.n` before calling `quoteTrade` directly.
`buildBuy` and `buildSell` instead take a located group and derive the required positive slippage
limit from its exact quote. An optional tolerance in basis points defaults to zero; rounding never
allows more deviation than requested. Quotes remain indicative until execution, where the program
recomputes them and applies the limit. For LP exits use the live vault, winning-mint and LP-mint
supplies with `quoteLpExit` and pass an explicit minimum receipt to `buildLpExit`.
