/**
 * Round trip between this package's client and its own server handler.
 *
 * Regression coverage: create402Response returned no PAYMENT-REQUIRED header,
 * so the client fell back to v1 and sent X-PAYMENT, which extractPayment does
 * not read. The buyer signed and got another 402.
 *
 * The facilitator and the transaction builder are stand-ins.
 */

import { decodePaymentRequiredHeader } from '@x402/core/http';
import { createX402Client } from '../src/client';
import { createSolanaPaymentTransaction } from '../src/client/transaction-builder';
import { X402PaymentHandler } from '../src/server';
import { mockWallet, decodePaymentHeader } from './fixtures';

jest.mock('../src/client/transaction-builder', () => ({
  createSolanaPaymentTransaction: jest.fn().mockResolvedValue({
    serialize: () => new Uint8Array([1, 2, 3]),
  }),
}));

const FACILITATOR_URL = 'https://facilitator.test';
const RESOURCE_URL = 'https://api.example.com/paid';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const facilitatorResponses: Record<string, object> = {
  '/supported': {
    kinds: [
      {
        x402Version: 2,
        scheme: 'exact',
        network: DEVNET,
        extra: { feePayer: 'FeePayerWalletAddress12345678901234567890123' },
      },
    ],
    extensions: [],
  },
  '/verify': { isValid: true },
  '/settle': { success: true, transaction: 'TestTransactionSignature', network: DEVNET },
};

describe('client and server round trip', () => {
  let facilitatorCalls: string[];
  let x402: X402PaymentHandler;

  beforeEach(() => {
    facilitatorCalls = [];
    jest.spyOn(global, 'fetch').mockImplementation(async input => {
      const path = String(input).replace(FACILITATOR_URL, '');
      const body = facilitatorResponses[path];
      if (!body) throw new Error(`Unexpected network call: ${String(input)}`);
      facilitatorCalls.push(path);
      return json(body);
    });
    x402 = new X402PaymentHandler({
      network: 'solana-devnet',
      treasuryAddress: 'RecipientWalletAddress123456789012345678901',
      facilitatorUrl: FACILITATOR_URL,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const createRequirements = () =>
    x402.createPaymentRequirements(
      {
        amount: '10000',
        asset: { address: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', decimals: 6 },
        description: 'Café 日本',
      },
      RESOURCE_URL
    );

  it('returns the body in a PAYMENT-REQUIRED header that upstream can decode', async () => {
    const response = x402.create402Response(await createRequirements(), RESOURCE_URL);

    expect(decodePaymentRequiredHeader(response.headers['PAYMENT-REQUIRED'])).toEqual(
      response.body
    );
  });

  it('pays once and gets the resource', async () => {
    const requests: Headers[] = [];

    const server = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      requests.push(headers);

      const requirements = await createRequirements();
      const paymentHeader = x402.extractPayment(headers);
      if (!paymentHeader) {
        const response = x402.create402Response(requirements, RESOURCE_URL);
        return json(response.body, response.status, response.headers);
      }

      const verified = await x402.verifyPayment(paymentHeader, requirements);
      const settlement = await x402.settlePayment(paymentHeader, requirements);
      return json({ paid: verified.isValid && settlement.success });
    };

    const client = createX402Client({
      wallet: mockWallet,
      network: 'solana-devnet',
      customFetch: server,
    });
    const response = await client.fetch(RESOURCE_URL);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ paid: true });
    expect(createSolanaPaymentTransaction).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.has('X-PAYMENT')).toBe(false);
    expect(decodePaymentHeader(requests[1]?.get('PAYMENT-SIGNATURE') ?? '')).toMatchObject({
      x402Version: 2,
      accepted: await createRequirements(),
    });
    expect(facilitatorCalls.filter(path => path !== '/supported')).toEqual(['/verify', '/settle']);
  });
});
