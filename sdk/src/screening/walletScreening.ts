import { createPublicClient, http } from 'viem';
import { mainnet } from 'viem/chains';

// Chainalysis stopped updating this public oracle contract in March 2026.
// For post-March 2026 updates, configure `sanctionsApiUrl` (e.g.
// https://eaglevirtual.com) or pass another maintained contract via `oracleAddress`.
const CHAINALYSIS_ORACLE_ADDRESS = '0x40C57923924B5c5c5455c48D93317139ADDaC8fb' as const;
const SANCTIONS_API_TIMEOUT_MS = 5_000;

const SANCTIONS_ORACLE_ABI = [
  {
    name: 'isSanctioned',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'addr', type: 'address' }],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

export interface ScreeningResult {
  allowed: boolean;
  source?: 'blacklist' | 'chainalysis-oracle' | 'sanctions-api' | 'screening-url';
}

export interface WalletScreeningConfig {
  /** Master toggle. Default: true (screening enabled). Set false to disable all checks. */
  enabled?: boolean;
  /** Use the legacy Chainalysis Sanctions Oracle on Ethereum mainnet (stopped updating March 2026). Default: true. */
  useChainalysisOracle?: boolean;
  /** Optional override for the on-chain `isSanctioned(address)` contract queried on Ethereum mainnet. */
  oracleAddress?: `0x${string}`;
  /**
   * Optional HTTPS base URL for a sanctions check endpoint implementing
   * `GET {base}/v1/check/{address}?only=sanctions` (e.g. `https://eaglevirtual.com`,
   * keyless GET with wildcard CORS across 10 government sanctions lists).
   * Fails closed (throws) on HTTP, timeout, or incomplete coverage errors.
   */
  sanctionsApiUrl?: string;
  /** URL of an integrator-provided screening endpoint. SDK sends GET ?address=0x... and expects { allowed: boolean }. */
  screeningUrl?: string;
  /** Static array of addresses or async function. Checked before Chainalysis / screeningUrl. */
  blacklist?: string[] | ((address: string) => boolean | Promise<boolean>);
  /** Optional RPC URL override for the Ethereum mainnet client used to query the Chainalysis Oracle. */
  ethereumRpcUrl?: string;
}

async function checkChainalysisOracle(
  address: string,
  rpcUrl?: string,
  oracleAddress: `0x${string}` = CHAINALYSIS_ORACLE_ADDRESS,
): Promise<boolean> {
  const client = createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl),
  });

  try {
    const result = await client.readContract({
      address: oracleAddress,
      abi: SANCTIONS_ORACLE_ABI,
      functionName: 'isSanctioned',
      args: [address as `0x${string}`],
    });
    return Boolean(result);
  } catch {
    // Fail open on RPC errors — don't block users due to infrastructure issues.
    return false;
  }
}

async function checkSanctionsApi(
  sanctionsApiUrl: string,
  address: string,
): Promise<boolean> {
  let base: URL;
  try {
    base = new URL(sanctionsApiUrl.trim());
  } catch {
    throw new Error('sanctionsApiUrl must be a valid https:// URL');
  }
  if (base.protocol !== 'https:' || base.username || base.password) {
    throw new Error('sanctionsApiUrl must use an https:// origin without credentials');
  }
  const basePath = base.pathname.replace(/\/+$/, '');
  const endpoint = new URL(base.origin);
  endpoint.pathname = `${basePath}/v1/check/${encodeURIComponent(address)}`;
  endpoint.searchParams.set('only', 'sanctions');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SANCTIONS_API_TIMEOUT_MS);
  try {
    const res = await fetch(
      endpoint,
      {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      },
    );
    if (!res.ok) {
      throw new Error(`Sanctions API returned HTTP ${res.status}`);
    }
    const payload = (await res.json()) as {
      sanctions?: { complete?: unknown; status?: unknown };
    };
    if (payload.sanctions?.complete !== true) {
      throw new Error('Sanctions API coverage was incomplete');
    }
    if (payload.sanctions.status === 'SANCTIONED') return true;
    if (payload.sanctions.status === 'NONE' || payload.sanctions.status === 'UNSANCTIONED') {
      return false;
    }
    throw new Error(`Unexpected sanctions API status: ${String(payload.sanctions.status)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function checkScreeningUrl(
  screeningUrl: string,
  address: string,
): Promise<boolean> {
  try {
    const separator = screeningUrl.includes('?') ? '&' : '?';
    const res = await fetch(`${screeningUrl}${separator}address=${address}`);
    if (!res.ok) return true;
    const data: { allowed?: boolean } = await res.json();
    return data.allowed !== false;
  } catch {
    return true;
  }
}

async function checkBlacklist(
  blacklist: NonNullable<WalletScreeningConfig['blacklist']>,
  address: string,
): Promise<boolean> {
  try {
    if (Array.isArray(blacklist)) {
      return blacklist.some((a) => a.toLowerCase() === address.toLowerCase());
    }
    return await blacklist(address);
  } catch {
    return false;
  }
}

/**
 * Run all configured screening checks against a wallet address.
 * Blacklist runs first, then Chainalysis Oracle (unless disabled), then optional
 * sanctionsApiUrl, then the integrator screening URL.
 * Returns { allowed: false, source } if any check flags the address.
 */
export async function screenWallet(
  address: string,
  config?: WalletScreeningConfig,
): Promise<ScreeningResult> {
  if (config?.enabled === false) return { allowed: true };

  if (config?.blacklist) {
    const isBlacklisted = await checkBlacklist(config.blacklist, address);
    if (isBlacklisted) {
      return { allowed: false, source: 'blacklist' };
    }
  }

  if (config?.useChainalysisOracle !== false) {
    const isSanctioned = await checkChainalysisOracle(
      address,
      config?.ethereumRpcUrl,
      config?.oracleAddress,
    );
    if (isSanctioned) {
      return { allowed: false, source: 'chainalysis-oracle' };
    }
  }

  if (config?.sanctionsApiUrl) {
    const isSanctioned = await checkSanctionsApi(config.sanctionsApiUrl, address);
    if (isSanctioned) {
      return { allowed: false, source: 'sanctions-api' };
    }
  }

  if (config?.screeningUrl) {
    const allowed = await checkScreeningUrl(config.screeningUrl, address);
    if (!allowed) {
      return { allowed: false, source: 'screening-url' };
    }
  }

  return { allowed: true };
}
