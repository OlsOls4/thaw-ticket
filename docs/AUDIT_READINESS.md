# Audit-readiness checklist

## Done
- [x] Program source single-file, ~700 lines, events on all transitions
- [x] 33/33 devnet integration tests incl. adversarial cases (BUILD_LOG.md)
- [x] Benchmark harness + honest residual-risk statement (benchmark/)
- [x] Threat model with attack→defence→evidence table
- [x] Checked arithmetic / PDA seeds / token-account ownership (review in code)
- [x] No mainnet defaults in any client/plugin/MCP config; devnet labelled
- [x] Keys excluded from repo (.gitignore keys/); devnet burners only

## Before any mainnet pilot (all required)
- [ ] Independent audit of thaw-vault (named firm, scope: program + receipt verifier)
- [ ] Fuzz/property campaign (caps, window rollover, ticket lifecycle, allowlist edges)
- [ ] Bind receipt issuance to owner wallet signature + unify receipt/onchain action hash
- [ ] Quorum (m-of-n) thaw in program, hardware-wallet owner flow
- [ ] Upgrade-authority policy (multisig/timelock) + verified build / reproducible .so
- [ ] Capped pilot design: per-vault limits, pause runbook, incident disclosure plan
- [ ] Dependency audit (anchor-lang/spl pinned versions), SBOM
- [ ] Legal review: custody/money-transmission posture, terms, privacy (waitlist GDPR)
- [ ] Olly explicit approval for mainnet deploy/sign/spend (standing rule)

## Submission hygiene
- [ ] Public repo with pre-existing vs sprint work disclosed by date (BUILD_LOG)
- [ ] Licence finalised (docs/LICENSE-NOTE.md)
- [ ] README quickstart verified from clean clone
