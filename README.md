# Sors

Sors is a deterministic combinatorial prediction market protocol for Solana Devnet. Related contracts share a mutually exclusive, exhaustive outcome space, a coherent pricing function and collateral accounting. Outcome tokens can be split, merged and composed without changing their settlement payoffs.

The protocol uses a quadratic cost-function market maker, integer arithmetic and explicit on-chain solvency checks. It targets bounded market groups, with no learned pricing models or opaque decision services.

## Scope

- Structured price-range and threshold markets over a common scenario and expiry.
- Shared collateral and liquidity-provider shares.
- Atomic outcome conversion and coherent pricing.
- Committed test-scenario settlement and redemption.

Sors is a test-network research implementation, not a production financial service. Its collateral is a locally issued test token with no monetary value. Scenario commitments verify consistency with fixture data, not external market truth.

## Documentation

- [Specification](docs/SPECIFICATION.md)
- [Protocol and mathematics](docs/PROTOCOL.md)
- [Architecture and interfaces](docs/ARCHITECTURE.md)
- [Security model](docs/SECURITY.md)
- [Testing and benchmarks](docs/TESTING.md)
- [References](docs/REFERENCES.md)

## Development status

This initial documentation specifies the implementation. Build, test, local execution and Devnet deployment instructions must be updated to match the actual implementation before a release. No deployment address or benchmark is asserted here.
