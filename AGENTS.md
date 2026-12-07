# Repository guidelines

- The normative protocol and interfaces are in `docs/PROTOCOL.md` and `docs/ARCHITECTURE.md`. Preserve the invariants in `docs/SECURITY.md`; changes must include corresponding tests.
- Use checked integer arithmetic for financial state, validate all accounts and authorities, and reject malformed inputs atomically. Never move financial authorization to a client or service.
- Local validator and Solana Devnet are the only supported environments. Never commit credentials or private key material.
- Keep changes focused. Pin dependencies, preserve reproducible builds, and run applicable checks in `docs/TESTING.md`. Do not weaken assertions to make tests pass.
- Keep permanent documentation factual, current and directly relevant to the protocol. Record transient implementation status in the pull request, not additional repository documents.
