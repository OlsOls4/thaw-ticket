# Demo UI devnet mode — evidence run 21 Dec 2026 (council wave 3, gap 3)

Setup: `node ui/devnet-setup.mjs` → vault `BpZKXqLhmbVdtWBDEERnq3Z11FgzhALoFR4mgB1W6D3F`,
self-minted demo-USD mint `EEYekcRqwg2pNWDcZrDnrQNGBvCv5fv9kRKd73Sw2ZnY`,
per-tx cap 5 / daily cap 12 demo-USD, allowlist = demo merchant.
Init tx `2kTZtk9wGq5k7jyLCwwdasuaJNaHGCMFwArHhJW8mDWeYuaeHU5WByiryJx6gt22cduAvocsFhbh4AS8G3pvcqYV`.
Run: `THAW_MODE=devnet npm run demo` (banner switches to DEVNET LIVE with vault explorer link;
offline default unchanged, simulated settlement).

Verified arc over HTTP against the devnet-mode server:
1. In-cap ping 0.50 → `agent_pay` tx `5AspkXZQf9vUXNsKpjKwwX5VfMEapdywJSKM6onFLP74JmSHbZDYHoCru4qjEi6MpZFKdKbwGoU66W3MsYbKv2RG`, released with explorer link.
2. Deep dataset 25.00 → 402 freeze, `propose_payment` tx `zmc8kPcWT7FGKA83LYfqb5bWojgVXtJSeG9suWPmskCWyKVksZj7EEuw5d3XznQG8LatH5P1ar889F4YJbPx9Dq`,
   ticket `5JLpzbPAhDTDqAm4g7kfJywVsokBSYUA1o5Gh4Hgs3CL`, action hash `389cd4c6…a4fc8a`.
3. Agent self-thaw attempt → program rejected `NotOwner` (real tx signed by agent key), 403.
4. Human thaw (owner burner) tx `3HKPoByZsaCs2Yse14nCuERpU9iTZVMFSg54Gbuf1uHyAsvaWWzJA6yqeJQqmnSDj3M7omC9EAg9NwXXnbSNPdaX`,
   then `execute_thawed` tx `3HnjxpsAF7juMPyQmtzcfbTpxSLEJneTDNMGUBMGbLDy18EYLj51GbrsfS4Bqs4gBVEGNU6BJnNnrrbjwEkse24j`.
   Receipt issued with `actionHashAlg: thaw-payment-v1`, payload.actionHash === onchain ticket
   hash `389cd4c68aeabfd4adad917f8f0ab56cf5b7ae93aed164ea0d0936afc8a4fc8a`, executionTx = execute tx.
5. Swap receipt to 80.00 compute → 403. Redeem for dataset → 200 + explorer link. Replay → 403.

Honest limits: owner thaw is signed server-side by the devnet deployer burner
(standing in for the human wallet; production = Phantom), receipt issuer is a
demo burner key, merchant catalog is a demo, daily cap (12) means repeated
in-cap pings eventually reject until the window rolls — reset clears local
state only, not onchain spend. No real funds anywhere.
