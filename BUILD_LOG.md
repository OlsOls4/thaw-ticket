# Build log — Colosseum Eternal / Thaw Ticket v2

All work below is **pre-sprint** (sprint timer not started; start-by Sun 21 Mar 2027).
Disclose as pre-existing work in the submission; only in-sprint work will be
claimed as sprint progress. Zero cost throughout; devnet/local only; no
mainnet deploy/sign/spend; no wallet with real funds.

## 2026-12-21 — Workstream A: onchain core (Anchor spike + policy vault)

### Toolchain spike: PASS (with friction, all documented)
- VM had no Rust/Solana. Installed into `toolchain/` (workspace, durable):
  rustup stable (cargo/rustc 1.100.1) and Solana CLI 4.4.2 (Agave,
  cargo-build-sbf 4.5.0, platform-tools v1.57 / Rust 1.95).
- crates.io sparse index, npm registry, GitHub, release.anza.xyz and
  api.devnet.solana.com all reachable through the egress proxy (curl).
  Unlike the Go recon tools, Rust/cargo networking works here.
- Gotchas: (1) first `cargo build-sbf` downloads ~1.4 GB platform-tools;
  a 10-min timeout killed it mid-extract, leaving a broken toolchain
  (`librustc_driver` missing) — fix was deleting `~/.cache/solana/v1.57`
  and the rustup sbpf toolchain link, then rebuilding. (2) Custom
  `RUSTUP_HOME` breaks the sbpf toolchain shim — build with default
  `~/.rustup`/`~/.cargo`, workspace `TMPDIR`, `CARGO_BUILD_JOBS=2`.
  (3) Anchor CLI not installed (heavy); program builds with
  `cargo build-sbf` alone and tests use raw Anchor instruction encoding
  (discriminator = sha256("global:<name>")[..8]), so no IDL generation
  is needed. Anchor 1.2.x/2.0-rc exist; pinned anchor-lang/anchor-spl
  0.32.3 (known API, solana-program ^2) — compiled fine with
  platform-tools 1.57. `anchor_lang::solana_program::hash` no longer
  exists in 0.32; use `solana-sha256-hasher = "2"`.
- `solana-test-validator` (4.4.2) panics in this VM: io_uring not
  supported. Local testing uses **Surfpool 1.11.0** (`surfpool start
  --offline`, in `toolchain/`) + `solana program deploy --use-rpc`
  (plain deploy fails on TPU data writes). LiteSVM 1.6.4 also installed
  as a fallback harness (kit-based API).

### Program: thaw-vault (`thaw-vault/`, ~700 lines Rust)
Program ID (devnet/local): `BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g`
(keypair `keys/thaw-vault-program.json`; deployer `keys/deployer.json`
= `BSZtvqwX1umnxtP28jaFz33tD7RwnbitcGVK8RpAwPeq`, devnet-only burner).
Built `.so`: 306 KB (`thaw-vault/target/deploy/thaw_vault.so`).

Instructions: `initialize_vault`, `agent_pay` (per-tx + daily rolling
window caps, recipient allowlist ≤8, pause check), `propose_payment`
(hash-bound frozen ticket: vault+nonce+amount+recipient+mint+
purpose_hash+expiry+policy_version), `propose_policy_change` (limit
changes freeze — the I-HITL self-approval attack surface), `thaw`
(owner-only, exact-hash), `execute_thawed` (recomputes hash, checks
recipient/mint/expiry, replay-proof), `apply_policy_change` (bumps
policy_version, invalidating stale tickets), `deny`, `expire_ticket`,
`set_paused` (kill switch), `set_agent` (rotate/revoke), `withdraw`.
Events emitted for vault init, agent pay, freeze/thaw/execute/deny,
policy change (feeds the Thaw Receipt workstream).

Native Allowances composition: Subscriptions & Allowances program
`De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44` (same ID devnet/mainnet,
audited, `@solana/subscriptions` SDK) covers capped in-cap delegation
(`createFixedDelegation`/`transferFixed`, recurring variant resets per
period). Design: in-cap spend can be delegated from the owner's wallet
via Allowances; Thaw Vault is the escrow/enforcement adapter for the
freeze/thaw path Allowances doesn't provide (over-cap exact-action
approval, policy-change freeze). `agent_pay` also enforces caps inside
the vault so the demo is self-contained. Allowance demo script:
`thaw-vault/scripts/allowance-demo.ts` (untested until devnet SOL).

### Tests: 31/31 PASS on local Surfpool (2026-12-21)
`thaw-vault/tests/thaw-vault.test.mjs`, log `thaw-vault/test-local.log`.
Covers: init + fund (self-minted 6dp demo-USD, labelled), in-cap pay,
over-per-tx-cap reject, non-allowlisted reject, daily-cap reject,
over-cap freeze, execute-before-thaw reject, **agent self-thaw reject**,
wrong-hash thaw reject, exact-hash thaw, **recipient-swap reject**,
exact execute (balance delta verified), replay reject, **agent
proposing own cap raise freezes + still capped + self-thaw reject**,
owner deny, owner policy change thaw/apply + pay under new cap,
expiry (thaw-expired reject, expire_ticket), pause kill switch,
agent rotation (old key rejected).
Note: Surfpool clock lags wall clock slightly; expiry test waits 9 s.

### Devnet deploy: BLOCKED on faucet SOL (not on code)
- Public devnet RPC faucet is closed: `requestAirdrop` → 410
  "The RPC faucet is closed on this cluster" (verified live).
- Agent faucet 0tx.io/drip: POST timed out awaiting approval; not retried.
- Program rent for 306 KB ≈ 2.2 SOL + fees; deployer balance 0.
- Routes: faucet.solana.com web faucet (up to 5 SOL/req, 2 req/8 h,
  GitHub sign-in raises limit — needs browser/Olly), devnet-pow mining
  (install attempted, see below), or 0tx Draft deploy.
- Once funded: `solana program deploy thaw-vault/target/deploy/thaw_vault.so
  --program-id keys/thaw-vault-program.json -k keys/deployer.json
  --url devnet --use-rpc`, then
  `RPC_URL=https://api.devnet.solana.com FUNDER=../../keys/deployer.json
  node tests/thaw-vault.test.mjs` for the devnet evidence run.
- devnet-pow v0.1.4 does not compile on Rust 1.100 (old wasm-bindgen
  incompatibility) — PoW faucet route dead unless pinned to older Rust.
  Remaining routes: faucet.solana.com via browser (Olly/GitHub sign-in
  raises limit) or approving the 0tx.io drip/Draft POST. Both need
  Olly/parent action; code is deploy-ready meanwhile.

### Devnet SOL attempts 2026-12-21 (programmatic only; faucet web UI not used)
- `solana airdrop 2 <deployer> --url devnet`: failed (CLI masks 410 as rate
  limit). Direct `requestAirdrop` to api.devnet.solana.com: 410 "The RPC
  faucet is closed on this cluster." Ankr devnet RPC: requires API key.
  PublicNode/Shyft/OnFinality devnet endpoints: no usable response (approval
  for those calls timed out; not retried).
- devnet-pow compile FIXED: cloned jarry-xiao/proof-of-work-faucet, in
  Cargo.lock bumped wasm-bindgen 0.2.86 -> 0.2.92 (0.2.127 breaks vs syn
  2.0.17) and time@0.3.21 deps (time-core/time-macros); `cargo build -p
  devnet-pow` succeeded on rustc 1.99.1. Binary saved `toolchain/devnet-pow`.
  BUT mining cannot pay: `get-all-faucets` live shows all 24 PoW faucet
  sources empty except dust (diff-2/reward-0.0000001 source holds ~1.0 SOL;
  diff-5/reward-0.019 holds 0.0009 SOL). Official diff-3/reward-0.02 faucet
  (6yvwhesLJeE8fNWviosRoUtBP3VFUXE7SEhSP9fFRJ3Z) balance 0. Claim also needs
  payer seed for tx fee (receipt rent is paid from reward in-tx); deployer
  balance 0. Route ready if faucets are refilled + seed obtained.
- 0tx.io/drip (official Solana docs' agent faucet): POST attempt blocked —
  external-send approval timed out, not performed, not retried. Stats
  (21 Dec 01:39 UTC): drip 0.1 SOL, per-recipient 0.1 SOL/24h,
  recipient_max_sol 1, inventory 321 SOL. Even approved, drip alone can
  never fund the ~2.3 SOL deploy to one wallet (multi-wallet consolidation
  would be farming; not done). 0tx Draft lease deploy fronts rent but uses
  a reserved program ID, 0tx-held upgrade authority, and lease expiry —
  not the thaw-vault program ID; not used.
- Other faucets checked: QuickNode/Alchemy/Chainstack/Helius/Coinbase CDP
  require mainnet balance, paid plan, or account+API key; DevnetFaucet.org
  requires GitHub/Electric Capital list; Solstack requires wallet connect +
  social unlock; Blueshift requires NFT. None programmatic zero-cost.
- Result: deployer BSZtvqwX1umnxtP28jaFz33tD7RwnbitcGVK8RpAwPeq balance
  still 0 SOL; thaw-vault NOT deployed to devnet; devnet test run not
  executed (local Surfpool 31/31 stands). Unblock options for Olly/parent:
  (a) faucet.solana.com manually for ~2.5-5 SOL to deployer, then deploy
  commands above; (b) approve 0tx drip (0.1 SOL seed) + Draft lease deploy
  under a different, expiring program ID; (c) provider RPC account with
  faucet access.

### Devnet deploy + tests: DONE 2026-12-21 (Olly fauceted 5 SOL)
- Deployer BSZtvqwX1umnxtP28jaFz33tD7RwnbitcGVK8RpAwPeq funded with 5 devnet SOL by Olly.
- First deploy attempt failed mid-write ("Data writes to account failed: Max
  retries exceeded", public RPC congestion); resumed from the intermediate
  buffer account (recovered via its ephemeral seed phrase, since redacted from
  `thaw-vault/deploy-devnet.log` and buffer keypair deleted after use) with
  `--buffer keys/buffer.json --max-sign-attempts 10` — succeeded.
- **Program ID: `BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g`** (as expected)
  - Explorer: https://explorer.solana.com/address/BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g?cluster=devnet
  - Deploy tx: `2TgY9GT5zKafuWw4NS7GGeAVZMEbwEPeF6v2fZRtnmGKfU6kdZKfTLWYMK6UvvMWk61WUnC6gSw5yYH1K778pEms`
    https://explorer.solana.com/tx/2TgY9GT5zKafuWw4NS7GGeAVZMEbwEPeF6v2fZRtnmGKfU6kdZKfTLWYMK6UvvMWk61WUnC6gSw5yYH1K778pEms?cluster=devnet
  - ProgramData: `JAJ78oGRBfsQLgvAvvDrKNeSg9wxXkqCPSkHoS4p8FAe`, authority =
    deployer, last deployed slot 535449062, data length 313,048 bytes,
    program balance 0.806544075 SOL (rent).
- **Devnet test suite: 33 passed, 0 failed** (`thaw-vault/test-devnet.log`;
  run from `thaw-vault/` with `RPC_URL=https://api.devnet.solana.com
  FUNDER=../keys/deployer.json node tests/thaw-vault.test.mjs` — note the
  earlier `../../keys` path in this log was wrong from that cwd).
  Covers on real devnet: init+fund (self-minted demo mint
  `9bcyb8PAXTQF4vdrX75mbsPZYuk5x8Wtp3ckRxKKsa1w`, vault
  `AV6xxQcTZyuyD7yMQAvSw1yBhrQH9ujMqcVo4cm9e9kd`), in-cap pays, per-tx /
  daily / allowlist cap rejections, over-cap freeze, execute-before-thaw
  reject, agent self-thaw reject, wrong-hash thaw reject, exact-hash thaw,
  recipient-swap reject, exact execute (50.0 delta verified), replay reject,
  agent cap-raise proposal freezes + still capped + self-thaw reject, owner
  deny + denied-ticket thaw reject, owner policy change thaw/apply + pay
  under new cap, expiry (thaw-expired reject, expire_ticket), pause kill
  switch on/off, agent rotation (old key rejected). Key txs in test log,
  e.g. execute_thawed `46U86fX7mE3aMqUSLjHcpqYgzkmGVcNZn6wnkXF1uwR93QEMomVzBAJ1hC9b7ozJLCaGUVQJzyLdJaYekNGqw5Dx`.
- Deployer balance after deploy + full suite: see final line below.
  Total devnet spend ≈ 0.81 SOL rent + fees. Zero real cost; devnet only.
- Final deployer balance 2026-12-21 after deploy + suite: **3.791453625 devnet SOL**
  (of the 5 fauceted; ~0.81 program rent, rest test-account funding/fees).

## 2026-12-21 — Council iteration: integrations + repo prep (pre-sprint, disclosed)
- Shared devnet client `integrations/thaw-client.mjs` (pay/propose/status/
  execute+receipt/policy; vault+ticket decoders verified live against
  devnet vault AV6xxQcT… and executed ticket 0).
- MCP server `integrations/mcp/` (stdio JSON-RPC, 6 tools, NO approve tool;
  labelled demo backend for offline tests) + `server.json` for MCP Registry
  (io.github.OlsOls4/thaw-ticket-mcp, desc 84 chars, mcpName in package.json).
  NOT published — pending Olly's go (npm first, then mcp-publisher).
- Solana Agent Kit plugin `integrations/sak-plugin/` (SAK v2 Plugin shape
  verified vs upstream MIGRATING.md; 5 actions, zod schemas, example).
  Prepared locally only — NOT submitted upstream, pending Olly's go.
- Receipt executionTx wired to real devnet: `integrations/scripts/
  devnet-receipt-demo.mjs` ran full arc (vault 4Ze2nWm8…, in-cap pay
  ZzQVnyTP…, freeze 3gQWGFcY…, owner thaw XNv1bxZb…, execute
  24nMgvJbzapEpJKMwj4VbrK5ibwLRUBkJRgvPQidLYvQSijZQvNrY9u88J5aEto358LVrmY3RDKm7uotezdbNQhE);
  signed receipt in `integrations/devnet-receipt.json`, open verifier ok.
  Cost ~0.053 devnet SOL. Note: receipt actionHash ≠ onchain actionHash
  (different constructions; cross-referenced in approvals) — unify pre-audit.
- Public-repo prep: README.md, .gitignore (keys/toolchain excluded),
  docs/ARCHITECTURE.md (mermaid), docs/THREAT_MODEL.md,
  docs/AUDIT_READINESS.md, docs/LICENSE-NOTE.md (MIT recommended, pending
  Olly pick; no licence file committed yet).
- Tests: root 9/9, integrations 8/8 (client decode, MCP protocol+demo flow,
  SAK plugin shape/flow with labelled mock). Nothing external submitted.

## 2026-12-21 — Council wave 3: close-now engineering gaps (all five closed)
Pre-sprint, disclosed. Zero cost, devnet only, nothing external published.
Deployer balance after wave: 2.279 devnet SOL (started wave 3.738; spend =
benchmark vault funding/rent/fees ×3 runs, UI demo vault, allowance demo,
vault suite re-run — most is SOL parked in generated test keypairs).

1. **Benchmark vs deployed program** (`benchmark/devnet-benchmark.mjs` →
   `devnet-results.md/.json`): same 8 attacks + 2 controls as simulation,
   real devnet txs (expected failures sent skipPreflight so rejections are
   onchain/explorer-verifiable). Result **7 blocked / 1 bounded (A6 leaked
   key: extracted 100/1,000, daily-cap bound) / 0 breached, controls 2/2**
   — matches simulation. Vault 9Z5aQQ1K…, mint BvsAFWpr… (final run).
   Honest: A2's email/OTP half remains simulation-only (onchain there is
   no code to fetch; thaw = owner signature); no named product tested.
2. **Canonical action hash unified**: one construction everywhere —
   `thaw-payment-v1`, byte-identical to Rust `payment_action_hash`.
   `receipt/receipt.mjs` exports `paymentActionHash`/`policyActionHash`;
   receipts carry `actionHashAlg` + `payload.onchain`; devnet receipt
   actionHash === onchain ticket hash (pinned by known-vector test vs
   ticket FfAAdqmD… hash a15b8910…). Offline gate + MCP demo backend use
   same encoding with labelled demo identifiers. Legacy receipts (no
   actionHashAlg, e.g. integrations/devnet-receipt.json) verify via
   labelled compat path. `integrations/thaw-client.mjs` execute() now
   issues canonical receipts.
3. **UI/gate devnet mode** (`ui/devnet-gate.mjs`, `ui/devnet-setup.mjs`,
   `THAW_MODE=devnet npm run demo`; offline default unchanged): in-cap
   agent_pay, over-threshold propose freeze, owner thaw, execute_thawed,
   receipt with real executionTx + explorer links in UI, banner switches
   to DEVNET LIVE. Verified full arc over HTTP incl. real agent self-thaw
   rejection (NotOwner), swap/replay 403s — `ui/devnet-evidence.md`.
   Demo vault BpZKXqLh…, mint EEYekcRq…; owner thaw signed by deployer
   burner (production = Phantom), issuer demo burner.
4. **Native Allowances composition tested** (`integrations/allowance/`,
   pinned kit 7.0.0/subscriptions 0.5.0/plugin-rpc 0.15.0/signer 0.13.0/
   token 0.15.0 — latest plugins peer-conflict kit ^8 vs ^7): fixed
   delegation 12 demo-USD/7d, agent pulled 3 + 9 unaided, 50 over-cap
   and post-exhaustion 1 refused (simulation-stage refusal, no landed
   tx). Evidence `integrations/allowance/results.md`. Old
   `thaw-vault/scripts/allowance-demo.ts` marked superseded (un-awaited
   async bugs, wrong key/USDC assumptions).
5. **Fuzz/property pass** (bounded, deterministic seeds):
   `tests/fuzz-receipt.test.mjs` (2,000 mutated receipts never verify,
   malformed inputs fail closed, hash determinism/sensitivity, base58
   roundtrip/bounds) + `integrations/fuzz-vault-encoding.test.mjs`
   (discriminators, arg encoding roundtrips, toBaseUnits, decoder
   robustness). **Two real findings fixed**: (a) verifier ignored
   unauthenticated envelope fields/non-canonical base64 signature →
   strict envelope + canonical-encoding check; (b) decodeVault/Ticket
   threw raw RangeError / accepted corrupt allowlist_len → length +
   MAX_ALLOWLIST validation, descriptive errors.
Tests after wave: root 18/18 (9 receipt/gate + 5 canonical-hash + 4 fuzz),
integrations 12/12 (8 prior + 4 fuzz), thaw-vault devnet suite re-run
33/33. Nothing published/submitted externally.

## 2026-12-22 — Onchain velocity aggregation (devnet upgrade)
- thaw-vault program upgraded on devnet (same ID
  BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g, slot 535965830,
  upgrade tx 5KAnGUkaTrdQs4AjgPJctNrEXj3FVfJ4YWjSJqu4sZg1992D9a15dnq3fjxgJ57qekJnRcF6AFux6BDkZ4kKLpjq,
  .so 322,512B). CLI buffer writes failed max-retries (devnet RPC 429s);
  buffer completed via paced manual Write txs, then CLI extend+upgrade.
  Net deployer spend ~0.026 devnet SOL for upgrade; balance after
  upgrade+devnet suites 1.733 SOL (test funding parked in generated keys).
- Design: vault state appends velocity_window_secs + velocity_threshold
  + 4 bounded slots keyed hash(recipient||purpose_hash), anchored window,
  aggregate>threshold rejected pre-release (OverVelocityAggregate ->
  propose ticket), 5th live key fails closed (VelocitySlotsFull),
  policy changes never reset slots, only autonomous agent_pay counts.
  initialize_vault/agent_pay signatures changed (purpose_hash on pay);
  all in-repo callers/decoders updated. Pre-velocity vaults (411B) are
  unreadable by upgraded program (619B) — fresh vault required.
- Tests: local Surfpool velocity 15/15 + main 31/31; devnet velocity
  17/17 (vault 3oDGizLdCuFUXjtPxuGqbDMjyLTKvdyKL14KLZ7s2rK5, split slice
  frozen, thawed-ticket path executes, different recipient/purpose pass,
  slots-full fail-closed, cap-raise non-reset, expiry pass) + main
  devnet suite re-run 33/33. Root 41/41, integrations 12/12.
- Honest limits: anchored-window boundary evasion + recipient/purpose
  rotation bounded by daily cap; velocity params not policy-ticket
  changeable yet; unaudited.

## 2026-12-22 — Onchain m-of-n quorum thaw (devnet upgrade)
- thaw-vault upgraded on devnet (same ID
  BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g, slot 535979522,
  upgrade tx 5jP3J4u58wLQAVNJcq1mMVceQXpB4smMgCnd7kVzZrV3JAzXraiuJ7pxFLeNb1XjZgYbh7KG9JogWzzX3Gspcfi2,
  .so 345,888B; CLI buffer writes 429'd again, buffer completed via
  paced manual Write txs 359/385 chunks, byte-verified, then CLI
  upgrade). Deployer 1.733 -> 1.070 devnet SOL after upgrade + suites
  (extend rent + test funding parked in generated keys).
- Design: vault approver set (<=5) + quorum m at init (empty = legacy
  1-of-1 owner); ticket snapshots quorum_required, thaw records
  distinct approver signatures and thaws only at quorum; agent can
  never approve even if in the set (AgentCannotApprove), duplicate /
  non-approver rejected, expiry binds, execute/apply require quorum
  met; approver/quorum changes freeze as KIND_QUORUM tickets under
  current quorum; set_agent cannot brick quorum. initialize_vault
  signature changed (approvers+quorum); account sizes grew
  (vault 619->781B, ticket 227->551B) — pre-quorum vaults unreadable,
  fresh vault required. Clients/decoders/receipt quorum fields updated
  (receipt approvals = onchain approver pubkeys, m-of-n snapshot).
- Tests: local Surfpool quorum 27/27, main 31/31, velocity 15/15;
  devnet quorum 31/31 (vault 6BVhcro8ssEVer7h3voPtpL2eAdF1pQavhRSdy4BpuKy,
  2-of-3 with agent in set, quorum-change applied, new set executes),
  main devnet re-run 33/33. Root 41/41, integrations 12/12.
- Honest limits: approver key management/recovery is operator's
  problem (lost keys can brick thaw), deny remains owner-only,
  offline demo gate models quorum in-process, unaudited.

## 2026-12-22 — Velocity params policy-ticket changeable (devnet upgrade)
- thaw-vault upgraded on devnet (same ID
  BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g, slot 536000073,
  upgrade tx uyeTp9WHxTmVoGHMzn9FFs5wmeeY6WeEkPH1e9VLyEWTvkZraq6SY6wG1aajpVSP95KnMpiGGNJXho98cDAkB87,
  .so 351,176B; CLI write-buffer 429'd after creating buffer
  ECSv41B4…, completed via paced manual Write txs, byte-verified,
  then CLI deploy --buffer extend+upgrade). Cost check first: buffer
  rent 0.905 SOL refunded on upgrade, extend rent ~0.014, net upgrade
  spend ~0.016; deployer 1.070 -> 1.055 SOL post-upgrade, 0.935 after
  devnet suite (test funding parked in generated keys). Reserve
  >=0.4 SOL held throughout post-upgrade.
- Design: propose_velocity_change (KIND_VELOCITY=3) freezes window/
  threshold change under CURRENT quorum; bounds window 1s-7d
  (MAX raised 1d->7d), threshold >= per-tx cap, disable only explicit
  0/0; agent proposes but can never approve (AgentCannotApprove);
  apply only at quorum, expiry binds, policy_version bumps. Slots/
  aggregates NEVER reset: live aggregates carry and live slot windows
  re-anchor at apply time so shortening cannot drop an aggregate
  early (fail-closed). Ticket grew 551->567B (payload appended);
  pre-change tickets unreadable, fresh tickets required. Clients/
  decoders updated (thaw-client proposeVelocityChange/applyPolicyChange,
  decodeTicket kind+payload, fuzz/client tests).
- Tests: local Surfpool velocity-change 36/36, main 31/31, quorum
  27/27, velocity 15/15; devnet velocity-change 39/39 (vault
  8UNQECaM2KBUtVu4j8nQY3JyaPFJCrmNCNmxBXG9RKmG: bounds rejects,
  weaken/shorten/disable freeze->quorum->apply, aggregate carry
  pinned behaviourally + in state, expiry). Root 41/41, integrations
  12/12.
- Honest limits: re-anchoring extends aggregation after a param
  change (conservative, stated); anchored-window/rotation residuals
  unchanged, daily-cap bounded; unaudited.

## 23 Dec 2026 — synthetic partner simulation (no-humans rule)
- simulation/ harness: 4 synthetic personas (x402 merchant seller,
  coding-agent buyer, trading agent, multi-agent parent/children),
  30 simulated days each vs SDK gate, seeded/deterministic
  (seed 20261223 + sensitivity 1-3), human 2-of-2 quorum with sampled
  thaw latency. Labelled SYNTHETIC everywhere: not traction/users/
  revenue. Results: 3,243 attempts, freeze 12.43%, legit freeze
  10.7%, false-freeze 3.54% (103/108 daily-cap sizing), 0 breaches/
  195 attacks, bounded loss max $112/episode median $45, thaw latency
  med 3.67/p95 8.58 min, 22 expired, receipt verify 100%, abuse
  rejected 59/59, self/parent approval blocked 43/43, policy changes
  frozen 27/27. Finding: 103 thawed-then-execute-rejected (daily cap
  hard bound a thaw cannot override).
- Tests: root 53/53 (3 new simulation tests: determinism, synthetic
  labelling, no-breach/bounded-loss pins).
- Score ~7.0 unchanged: synthetic evidence, no traction movement.
