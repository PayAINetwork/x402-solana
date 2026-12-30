---
"x402-solana": patch
---

fix(server): `create402Response` now also returns `headers` with the base64-encoded `PAYMENT-REQUIRED` header. Without it, the client fell back to v1 and sent `X-PAYMENT`, which the server does not read, so a signed payment was answered with another 402. The README server examples send the header and no longer return the paid result when settlement is not confirmed.
