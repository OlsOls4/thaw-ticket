# Demo assets

39-second real-UI demo (devnet demo, simulated settlement, demo burner
wallet, no real funds): in-cap pay -> freeze -> self-thaw blocked ->
human thaw -> signed receipt + release -> swap/replay rejected.
Captions burned in.

Binary files are stored base64-encoded (`*.b64`) because this repo is
maintained via a UTF-8 snapshot push. Decode with:

```bash
base64 -d thaw-demo-60s.mp4.b64 > thaw-demo-60s.mp4   # 1280x720
base64 -d thaw-demo-60s.gif.b64 > thaw-demo-60s.gif   # 800px wide
```

Hosted copies: https://thaw-ticket-ols-ols4.vercel.app/assets/thaw-demo-60s.mp4
and https://thaw-ticket-ols-ols4.vercel.app/assets/thaw-demo-60s.gif
(the landing deployment decodes these files at build time).
