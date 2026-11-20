/**
 * x402 Bazaar Discovery Endpoint
 *
 * This endpoint enables AI agents and automated clients to discover
 * what paid endpoints are available and their pricing.
 *
 * Best practice from top x402 facilitators like Dexter (432k+ txns)
 *
 * @see https://docs.x402.org/bazaar
 */

import { NextResponse } from 'next/server';
import {
  PAYMENT_ADDRESS,
  API_PRICING,
  CURRENT_NETWORK,
  FACILITATOR_URL,
  IS_PRODUCTION,
  IS_TESTNET,
  getNetworkDisplayName,
} from '@/lib/x402';

export const dynamic = 'force-dynamic'; // Dynamic to reflect current config
export const revalidate = 60; // Revalidate every minute

type PricedEndpoint = keyof typeof API_PRICING;

// Discovery is derived from API_PRICING so advertised prices always match what hybridAuthMiddleware charges.
const ENDPOINT_DOCS: Record<PricedEndpoint, { path: string; description: string; category: string }> = {
  '/api/v1/coins': { path: '/api/v1/coins', description: 'All cryptocurrency data', category: 'Market Data' },
  '/api/v1/coin': { path: '/api/v1/coin/:coinId', description: 'Single coin details', category: 'Market Data' },
  '/api/v1/market-data': { path: '/api/v1/market-data', description: 'Market overview', category: 'Market Data' },
  '/api/v1/trending': { path: '/api/v1/trending', description: 'Trending coins', category: 'Market Data' },
  '/api/v1/gas': { path: '/api/v1/gas', description: 'Gas prices', category: 'Market Data' },
  '/api/v1/exchanges': { path: '/api/v1/exchanges', description: 'Exchange data', category: 'Market Data' },
  '/api/v1/search': { path: '/api/v1/search', description: 'Coin search', category: 'Market Data' },
  '/api/v1/defi': { path: '/api/v1/defi', description: 'DeFi protocols data', category: 'DeFi' },
  '/api/v1/export': { path: '/api/v1/export', description: 'Bulk data export', category: 'Export' },
  '/api/v1/historical': {
    path: '/api/v1/historical/:coinId',
    description: 'Historical price data',
    category: 'Export',
  },
  '/api/v1/alerts': { path: '/api/v1/alerts', description: 'Price alerts', category: 'Alerts' },
};

const CATEGORY_ICONS: Record<string, string> = {
  'Market Data': '📊',
  DeFi: '🔗',
  Export: '📦',
  Alerts: '🔔',
};

const PRICED_ENDPOINTS = Object.keys(API_PRICING) as PricedEndpoint[];

export async function GET() {
  // Check if payment is properly configured
  const isConfigured =
    PAYMENT_ADDRESS && PAYMENT_ADDRESS !== '0x40252CFDF8B20Ed757D61ff157719F33Ec332402';

  const resources = PRICED_ENDPOINTS.map((endpoint) => ({
    method: 'GET',
    path: ENDPOINT_DOCS[endpoint].path,
    price: API_PRICING[endpoint],
    description: ENDPOINT_DOCS[endpoint].description,
    category: ENDPOINT_DOCS[endpoint].category,
    network: CURRENT_NETWORK,
    payTo: PAYMENT_ADDRESS,
    mimeType: 'application/json',
  }));

  const prices = PRICED_ENDPOINTS.map((endpoint) => Number(API_PRICING[endpoint].slice(1)));

  // Categorize endpoints for AI agent discoverability
  const categories = Object.entries(CATEGORY_ICONS).map(([name, icon]) => ({
    name,
    icon,
    endpoints: resources.filter((r) => r.category === name),
  }));

  return NextResponse.json(
    {
      // x402 Bazaar discovery format
      x402Version: 2,
      provider: {
        name: 'Free Crypto News API',
        description:
          'Real-time cryptocurrency news, prices, and market data via x402 micropayments',
        url: 'https://cryptocurrency.cv',
        docs: 'https://cryptocurrency.cv/docs',
        github: 'https://github.com/nirholas/free-crypto-news',
      },

      // Payment configuration
      payment: {
        payTo: PAYMENT_ADDRESS,
        configured: isConfigured,
        networks: [CURRENT_NETWORK],
        activeNetwork: CURRENT_NETWORK,
        activeNetworkName: getNetworkDisplayName(CURRENT_NETWORK),
        preferredNetwork: CURRENT_NETWORK,
        asset: 'USDC',
        facilitator: FACILITATOR_URL,
      },

      // Environment info (helpful for clients)
      environment: {
        production: IS_PRODUCTION,
        testnet: IS_TESTNET,
        mode: IS_PRODUCTION ? (IS_TESTNET ? 'production-testnet' : 'production-mainnet') : 'development',
      },

      // Pricing summary
      pricing: {
        currency: 'USD',
        priceRange: {
          min: `$${Math.min(...prices)}`,
          max: `$${Math.max(...prices)}`,
        },
        totalEndpoints: resources.length,
        payPerRequest: true,
        subscriptionsAvailable: true,
        subscriptionUrl: '/pricing',
      },

      // All discoverable resources
      resources,

      // Categorized view (easier for AI agents)
      categories,

      // Usage examples for AI agents
      examples: {
        curl: `curl -i https://cryptocurrency.cv/api/v1/coins # 402 with PAYMENT-REQUIRED requirements`,
        javascript: `import { wrapFetchWithPayment } from '@x402/fetch';
import { x402Client } from '@x402/core/client';
import { registerExactEvmScheme } from '@x402/evm/exact/client';
import { privateKeyToAccount } from 'viem/accounts';

const client = registerExactEvmScheme(new x402Client(), { signer: privateKeyToAccount(PRIVATE_KEY) });
const fetchWithPayment = wrapFetchWithPayment(fetch, client);
const response = await fetchWithPayment('https://cryptocurrency.cv/api/v1/coins');`,
      },

      // SDK links
      sdks: {
        npm: '@x402/fetch',
        go: 'github.com/coinbase/x402/go',
        python: 'pip install x402',
      },

      // Metadata
      _meta: {
        generatedAt: new Date().toISOString(),
        cacheSeconds: 60,
      },
    },
    {
      headers: {
        'Cache-Control': 'public, max-age=60, s-maxage=60',
        'Content-Type': 'application/json',
        'X-X402-Version': '2',
        'X-X402-Network': CURRENT_NETWORK,
        'X-X402-Environment': IS_PRODUCTION ? 'production' : 'development',
      },
    }
  );
}
