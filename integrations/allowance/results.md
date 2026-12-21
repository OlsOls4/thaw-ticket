# Native Allowances composition — devnet evidence

Run 2026-12-21T09:26:08.966Z. Subscriptions program `De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44`, self-minted demo-USD mint `9GbXrB3LcV6NsyZhyVyyBDSZKeN1pN3kTfUnCc8e7JCC` (labelled, no real funds).
Owner `BSZtvqwX1umnxtP28jaFz33tD7RwnbitcGVK8RpAwPeq` → agent `BLUTWf3ywiAMpWDRRSq2fkiGLstVgLP5MkLAu2SYaUuT` fixed delegation 12 demo-USD/7d, delegation PDA `4NhsDbRSqp3XHzkn21E8XrUS8Y1ioBxLw98AaUcqQEP1`.
Merchant final balance 12 demo-USD (3 + 9 pulled; 50 over-cap and post-exhaustion 1 refused).
Owner devnet SOL spent (rent+fees): 0.0027389.

- ✅ **initSubscriptionAuthority** — per-mint authority PDA + SPL delegate approval ([tx](https://explorer.solana.com/tx/2F1APE7DhQD3GVRMqGkMMT64h1DALHEMdbWKn7rw3wXeCPd3py1Sz41GDYGyPL9CgFb2MxwRdLMFSTWKHYmLnxpv?cluster=devnet))
- ✅ **createFixedDelegation 12 demo-USD / 7d** — agent may pull up to 12 total, no per-pull owner signature ([tx](https://explorer.solana.com/tx/3ApSQcbraHDPKKicCBBtuugW26qsx3EpUwSD3dWowD1tcXpyz2uESoVCfMK3HvFTogHw4MNsaS2y4G5k5kBP94EJ?cluster=devnet))
- ✅ **transferFixed 3 in-cap (agent unaided)** — merchant received 3 demo-USD ([tx](https://explorer.solana.com/tx/abthdtAbDSFvjb4psrK6cwTBLxkgWhu5ndYyvVnRArVPy9oQZq2nY6xcKo4hbsLAgf67t2PtDtsaUAzyjktLwuV?cluster=devnet))
- ✅ **transferFixed 50 over-cap refused** — program refused (Failed to send transaction: Transaction failed when it was simulated in order to estimate its resource limits. The resource limit estimates ); in product, propose_payment freezes a Thaw ticket for human thaw
- ✅ **transferFixed 9 (remaining allowance)** — allowance now exhausted (12/12) ([tx](https://explorer.solana.com/tx/252Gt32D98s4QofNGZHLcuR9pD5WdxZsi1Tr3Fynd1ncWxt1epMR1WqwXYo1FsyjqykaVoiXzx8Nwtoeu5gQmHvJ?cluster=devnet))
- ✅ **transferFixed 1 after exhaustion refused** — program refused (Failed to send transaction: Transaction failed when it was simulated in order to estimate its resource limits. The resource limit estimates )

Composition story: Allowances covers capped in-cap delegation from the owner wallet;
Thaw Vault is the freeze/thaw adapter for over-cap exact-action approval and policy-change
freeze, which Allowances does not provide. Reproduce: `cd integrations/allowance && npm i && npm run demo`.
