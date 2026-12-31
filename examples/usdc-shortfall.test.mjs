import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { createX402Client } from "../dist/client/index.mjs";
import { MAINNET, USDC, usdcGuard } from "./usdc-shortfall.mjs";

const resourceUrl = "https://example.invalid/paid";
const context = {
  protocolVersion: 2,
  requestUrl: resourceUrl,
  responseUrl: resourceUrl,
};
const seller = "7cVfgArCheMR6Cs4t6vz5rfnqd56vZq4ndaBrY5xkxXy";
const feePayer = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2";
const [programAddress] = PublicKey.findProgramAddressSync(
  [Buffer.from("shortfall-test")],
  PublicKey.default,
);
const offCurve = programAddress.toBase58();
const offer = {
  scheme: "exact",
  network: MAINNET,
  asset: USDC,
  amount: "250000",
  payTo: seller,
  maxTimeoutSeconds: 60,
  extra: { feePayer },
};

function scenario(
  readBalance,
  selected = offer,
  trustedSeller = seller,
  resource,
) {
  let signatures = 0;
  let requests = 0;
  let review;
  const challenge = { x402Version: 2, accepts: [selected], resource };
  const client = createX402Client({
    network: "solana",
    wallet: {
      address: "DemoBuyerWallet111111111111111111111111111111",
      signTransaction: async () => {
        signatures++;
        throw new Error("unexpected signing request");
      },
    },
    customFetch: async () => {
      requests++;
      return new Response(null, {
        status: 402,
        headers: {
          "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(challenge)).toString(
            "base64",
          ),
        },
      });
    },
    beforePayment: usdcGuard({
      resourceUrl,
      seller: trustedSeller,
      feePayer,
      maxAmount: 250000n,
      readBalance,
      onShortfall: (options) => {
        review = options;
      },
    }),
  });
  return {
    async expectAbort(reason, signal) {
      await assert.rejects(client.fetch(resourceUrl, { signal }), reason);
      assert.equal(requests, 1);
      assert.equal(signatures, 0);
      return review;
    },
  };
}

test("a shortfall aborts the real client before signing or retrying", async () => {
  const request = scenario(async () => 100000n);
  const review = await request.expectAbort(/insufficient_usdc/);
  assert.equal(review.missing, 150000n);
  assert.equal(review.swapSOL, "https://www.bitpont.com/swap/sol/usdc/");
  assert.equal(
    review.bridgeFromBase,
    "https://www.bitpont.com/bridge/base/usdc/solana/usdc/",
  );
  const urls = review.additionalBridges.map(({ url }) => url);
  assert.deepEqual(urls, [
    "https://www.bitpont.com/bridge/ethereum/usdc/solana/usdc/",
    "https://www.bitpont.com/bridge/arbitrum/usdc/solana/usdc/",
    "https://www.bitpont.com/bridge/optimism/usdc/solana/usdc/",
    "https://www.bitpont.com/bridge/polygon/usdc/solana/usdc/",
    "https://www.bitpont.com/bridge/avalanche/usdc/solana/usdc/",
    "https://www.bitpont.com/bridge/evm-56/usdc/solana/usdc/",
  ]);
  assert.equal(new Set([review.bridgeFromBase, ...urls]).size, 7);
  assert.match(review.notice, /fee/);
});

test("a different or malformed declared resource stops the client before any balance read", async () => {
  for (const resource of [
    { url: "/other" },
    { url: "//other.invalid/paid" },
    {},
    null,
    { url: " " },
  ]) {
    let reads = 0;
    const request = scenario(
      async () => {
        reads++;
        return 0n;
      },
      offer,
      seller,
      resource,
    );
    assert.equal(await request.expectAbort(/unexpected_offer/), undefined);
    assert.equal(reads, 0);
  }
  const request = scenario(async () => 0n, offer, seller, { url: "/paid" });
  assert.equal(
    (await request.expectAbort(/insufficient_usdc/)).missing,
    250000n,
  );
});

test("rejects a changed request or redirect even with an approved seller", async () => {
  const guard = usdcGuard({
    resourceUrl,
    seller,
    feePayer,
    maxAmount: 250000n,
    readBalance: () => assert.fail("unexpected balance read"),
    onShortfall: () => assert.fail("unexpected funding prompt"),
  });
  for (const changed of [
    { requestUrl: resourceUrl + "?item=2" },
    { responseUrl: "https://other.invalid/paid" },
    { responseUrl: "https://example.invalid/other" },
    { responseUrl: "invalid" },
  ]) {
    assert.equal(
      (await guard(offer, { ...context, ...changed })).reason,
      "unexpected_offer",
    );
  }
});

test("a matching but invalid seller stops before checking the wallet", async () => {
  for (const payTo of ["bad", " ", "0".repeat(44), "x".repeat(45), offCurve]) {
    let reads = 0;
    const request = scenario(
      async () => {
        reads++;
        return 0n;
      },
      { ...offer, payTo },
      payTo,
    );
    assert.equal(await request.expectAbort(/unexpected_offer/), undefined);
    assert.equal(reads, 0);
  }
});

test("an invalid or changed fee payer stops before any wallet lookup", async () => {
  for (const extra of [
    undefined,
    {},
    { feePayer: 1 },
    { feePayer: "bad" },
    { feePayer: offCurve },
    // A valid key is insufficient if the approved sponsor changed.
    { feePayer: seller },
  ]) {
    let reads = 0;
    const request = scenario(
      async () => {
        reads++;
        return 0n;
      },
      { ...offer, extra },
    );
    assert.equal(await request.expectAbort(/unexpected_offer/), undefined);
    assert.equal(reads, 0);
  }
});

test("the system program cannot act as the seller or fee payer", async () => {
  const system = PublicKey.default.toBase58();
  for (const invalid of [
    { ...offer, payTo: system },
    { ...offer, extra: { feePayer: system } },
  ]) {
    let reads = 0;
    const request = scenario(
      () => {
        reads++;
        return 0n;
      },
      invalid,
      invalid.payTo,
    );
    assert.equal(await request.expectAbort(/unexpected_offer/), undefined);
    assert.equal(reads, 0);
  }
});

test("a balance outside the SPL token range cannot authorize payment", async () => {
  let balance = 1n << 64n;
  const guard = usdcGuard({
    resourceUrl,
    seller,
    feePayer,
    maxAmount: 250000n,
    readBalance: () => balance,
    onShortfall: () => assert.fail("unexpected funding prompt"),
  });
  assert.deepEqual(await guard(offer, context), {
    abort: true,
    reason: "balance_unavailable",
  });
  balance -= 1n;
  assert.equal(await guard(offer, context), undefined);
});

test("only an eligible shortfall presents routes", async () => {
  let balance = 250000n;
  const guard = usdcGuard({
    resourceUrl,
    seller,
    feePayer,
    maxAmount: balance,
    readBalance: async () => balance,
    onShortfall: () => assert.fail("unexpected funding prompt"),
  });
  assert.equal(await guard(offer, context), undefined);
  balance = null;
  assert.equal((await guard(offer, context)).reason, "balance_unavailable");
  balance = 0n;
  for (const change of [
    { network: "solana-devnet" },
    { asset: "USDC" },
    { payTo: "other" },
    { payTo: offer.extra.feePayer },
    { amount: "250001" },
    { amount: "0" },
    { scheme: "other" },
  ]) {
    assert.equal((await guard({ ...offer, ...change }, context)).abort, true);
  }
  assert.equal(
    (await guard(offer, { ...context, protocolVersion: 1 })).abort,
    true,
  );
  const cancelled = AbortSignal.abort();
  await assert.rejects(guard(offer, { ...context, signal: cancelled }), {
    name: "AbortError",
  });
});

test("a failed balance read stops the client without offering funding", async () => {
  const request = scenario(async () => {
    throw new Error("wallet RPC unavailable");
  });
  const review = await request.expectAbort(/balance_unavailable/);
  assert.equal(review, undefined);
});

test("cancellation during the balance read suppresses a late shortfall", async () => {
  const controller = new AbortController();
  const request = scenario(async (signal) => {
    assert.equal(signal, controller.signal);
    controller.abort();
    return 0n;
  });
  const review = await request.expectAbort(
    { name: "AbortError" },
    controller.signal,
  );
  assert.equal(review, undefined);
});

test("cancellation remains visible if the wallet read also rejects", async () => {
  const controller = new AbortController();
  const request = scenario(async () => {
    controller.abort();
    throw new Error("balance request stopped");
  });
  const review = await request.expectAbort(
    { name: "AbortError" },
    controller.signal,
  );
  assert.equal(review, undefined);
});

test("aborting does not wait for a wallet that ignores the signal", async () => {
  const controller = new AbortController();
  let start;
  let finish;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  const request = scenario(() => {
    start();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const aborted = request.expectAbort(
    { name: "AbortError" },
    controller.signal,
  );
  await started;
  controller.abort();
  try {
    // All abort handlers should finish before the next task. Keep the wallet
    // pending until then so a late result cannot accidentally satisfy the test.
    const result = await Promise.race([
      aborted,
      new Promise((resolve) => setImmediate(() => resolve("still waiting"))),
    ]);
    assert.equal(result, undefined);
  } finally {
    finish(0n);
    await aborted;
  }
});

test("reusing a request signal does not accumulate wallet listeners", async () => {
  const { signal } = new AbortController();
  for (const balance of [250000n, 0n, null]) {
    const guard = usdcGuard({
      resourceUrl,
      seller,
      feePayer,
      maxAmount: 250000n,
      readBalance: async () => balance,
      onShortfall: () => {},
    });
    await guard(offer, { ...context, signal });
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
});
