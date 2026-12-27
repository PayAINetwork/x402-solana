import assert from "node:assert/strict";
import { test } from "node:test";
import { createX402Client } from "../dist/client/index.mjs";
import { MAINNET, USDC, usdcGuard } from "./usdc-shortfall.mjs";

const seller = "7cVfgArCheMR6Cs4t6vz5rfnqd56vZq4ndaBrY5xkxXy";
const offer = {
  scheme: "exact",
  network: MAINNET,
  asset: USDC,
  amount: "250000",
  payTo: seller,
  maxTimeoutSeconds: 60,
  extra: {},
};

test("a shortfall aborts the real client before signing or retrying", async () => {
  let signatures = 0;
  let requests = 0;
  let review;
  const challenge = { x402Version: 2, accepts: [offer] };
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
      seller,
      maxAmount: 250000n,
      readBalance: async () => 100000n,
      onShortfall: (options) => {
        review = options;
      },
    }),
  });
  await assert.rejects(
    client.fetch("https://example.invalid/paid"),
    /insufficient_usdc/,
  );
  assert.equal(requests, 1);
  assert.equal(signatures, 0);
  assert.equal(review.missing, 150000n);
  assert.equal(review.swapSOL, "https://www.bitpont.com/swap/sol/usdc/");
  assert.equal(
    review.bridgeFromBase,
    "https://www.bitpont.com/bridge/base/usdc/solana/usdc/",
  );
  assert.match(review.notice, /fee/);
});

test("only an eligible shortfall presents routes", async () => {
  let balance = 250000n;
  const guard = usdcGuard({
    seller,
    maxAmount: balance,
    readBalance: async () => balance,
    onShortfall: () => assert.fail("unexpected funding prompt"),
  });
  const context = { protocolVersion: 2 };
  assert.equal(await guard(offer, context), undefined);
  balance = null;
  assert.equal((await guard(offer, context)).reason, "balance_unavailable");
  balance = 0n;
  for (const change of [
    { network: "solana-devnet" },
    { asset: "USDC" },
    { payTo: "other" },
    { amount: "250001" },
    { amount: "0" },
    { scheme: "other" },
  ]) {
    assert.equal((await guard({ ...offer, ...change }, context)).abort, true);
  }
  assert.equal((await guard(offer, { protocolVersion: 1 })).abort, true);
  const cancelled = AbortSignal.abort();
  await assert.rejects(guard(offer, { ...context, signal: cancelled }), {
    name: "AbortError",
  });
});
