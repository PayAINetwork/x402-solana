import { PublicKey } from "@solana/web3.js";

// A caller-owned beforePayment policy. The balance comes from the signing
// wallet's USDC token account, in atomic units, never from the seller.
// Pin the seller, facilitator fee payer and cap independently of the 402.
export const MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

// The builder disallows off-curve token account owners and the fee payer
// must sign. Check both before suggesting the payer fund this purchase.
function isOnCurveKey(address) {
  if (typeof address !== "string" || address.length > 44) return false;
  try {
    const key = new PublicKey(address);
    // The all-zero system program passes the curve check but is not a wallet.
    return (
      !key.equals(PublicKey.default) &&
      key.toBase58() === address &&
      PublicKey.isOnCurve(key)
    );
  } catch {
    return false;
  }
}

// Bind the seller and cap to the exact resource approved by the caller.
// A v2 challenge can name its resource with an absolute or relative URL.
function matchesResource(
  resourceUrl,
  { requestUrl, responseUrl, declaredResource },
) {
  try {
    const expected = new URL(resourceUrl);
    if (
      expected.protocol !== "https:" ||
      expected.username ||
      expected.password ||
      expected.hash
    ) {
      return false;
    }
    if (
      new URL(requestUrl).href !== expected.href ||
      new URL(responseUrl).href !== expected.href
    ) {
      return false;
    }
    if (declaredResource === undefined) return true;
    const url = declaredResource?.url;
    return (
      typeof url === "string" &&
      url.trim() !== "" &&
      new URL(url, expected).href === expected.href
    );
  } catch {
    return false;
  }
}

export function usdcGuard({
  resourceUrl,
  seller,
  feePayer,
  maxAmount,
  readBalance,
  onShortfall,
}) {
  return async (offer, context) => {
    if (
      context.protocolVersion !== 2 ||
      !matchesResource(resourceUrl, context) ||
      offer.scheme !== "exact" ||
      offer.network !== MAINNET ||
      offer.asset !== USDC ||
      offer.payTo !== seller ||
      !isOnCurveKey(seller) ||
      !isOnCurveKey(offer.extra?.feePayer) ||
      offer.extra.feePayer !== feePayer ||
      typeof maxAmount !== "bigint" ||
      !/^[1-9][0-9]*$/.test(offer.amount)
    ) {
      return { abort: true, reason: "unexpected_offer" };
    }

    const required = BigInt(offer.amount);
    if (required > maxAmount) return { abort: true, reason: "above_cap" };

    const { signal } = context;
    signal?.throwIfAborted();
    let balance;
    let onAbort;
    try {
      // A wallet may ignore the signal. Stop waiting on cancellation and
      // handle any later rejection without resuming the payment.
      balance = await new Promise((resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(readBalance(signal)).then(resolve, reject);
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.name === "AbortError") throw error;
      return { abort: true, reason: "balance_unavailable" };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    signal?.throwIfAborted();
    // An SPL token account holds an unsigned 64-bit balance.
    if (typeof balance !== "bigint" || balance < 0n || balance >= 1n << 64n) {
      return { abort: true, reason: "balance_unavailable" };
    }
    if (balance >= required) return;

    // Let the user decide. Never auto-open a URL, copy a payTo address into
    // a funding link or resume this request after the wallet is funded.
    onShortfall({
      missing: required - balance,
      notice:
        "Bitpont is an optional third party and may charge a fee. Review fees and fund only your own wallet.",
      swapSOL: "https://www.bitpont.com/swap/sol/usdc/",
      bridgeFromBase: "https://www.bitpont.com/bridge/base/usdc/solana/usdc/",
      additionalBridges: [
        { source: "Ethereum USDC", url: "https://www.bitpont.com/bridge/ethereum/usdc/solana/usdc/" },
        { source: "Arbitrum USDC", url: "https://www.bitpont.com/bridge/arbitrum/usdc/solana/usdc/" },
        { source: "Optimism USDC", url: "https://www.bitpont.com/bridge/optimism/usdc/solana/usdc/" },
        { source: "Polygon USDC", url: "https://www.bitpont.com/bridge/polygon/usdc/solana/usdc/" },
        { source: "Avalanche USDC", url: "https://www.bitpont.com/bridge/avalanche/usdc/solana/usdc/" },
        { source: "Binance-Peg USDC on BNB Smart Chain", url: "https://www.bitpont.com/bridge/evm-56/usdc/solana/usdc/" },
      ],
    });
    return { abort: true, reason: "insufficient_usdc" };
  };
}
