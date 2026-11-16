import {
  Address,
  encodeAbiParameters,
  getAddress,
  Hex,
  keccak256,
  parseAbi,
  PublicClient,
  zeroAddress,
} from "viem";
import { POLYGON_NATIVE_TOKEN } from "../datasources/AmirXFeeCensus";

/**
 * Values a fee paid in an arbitrary token as the TEL it was worth at a given block.
 *
 * The value is the TEL a buyback would have bought at the pool's spot price, without its slippage or
 * pool fee. It is computed in two legs:
 *
 * 1. The fee is converted to its USDC equivalent. A USDC fee is already USDC. Any other token goes
 *    through its USD price over the USDC price, both from Chainlink. A token with no Chainlink feed is
 *    priced from its deepest Uniswap V3 or V2-style pool against a quote token that has one, where
 *    depth is the USD value of the quote token the pool holds.
 * 2. The USDC equivalent is converted to TEL through the two Uniswap V4 pools the TelcoinSwapX buyback
 *    routes through, USDC to eUSD and eUSD to TEL, at their spot prices.
 *
 * Every price is read at `atBlock`, so callers pass the block before a swap to value it at the state
 * the swap executed against rather than at a price the swap itself moved. All arithmetic is exact
 * integer arithmetic, with one floor at the end.
 */
export class TelValuer {
  private readonly tokenMeta = new Map<Address, { symbol: string; decimals: bigint }>();

  constructor(
    private readonly client: PublicClient,
    private readonly sources: PriceSources,
  ) {}

  async valueInTel(
    token: Address,
    amount: bigint,
    atBlock: bigint,
  ): Promise<TelValuation> {
    const { symbol, decimals } = await this.metadata(token);
    const usdc = await this.toUsdc(token, decimals, amount, atBlock);
    const telPerUsdc = await this.telPerUsdc(atBlock);
    const tel = mul(usdc.value, telPerUsdc.value);

    return {
      symbol,
      decimals,
      telValue: tel.num / tel.den,
      usdcValue: usdc.value.num / usdc.value.den,
      telPerWholeUsdc: formatRatio(
        mul(telPerUsdc.value, {
          num: 10n ** this.sources.usdc.decimals,
          den: 10n ** this.sources.rewardTokenDecimals,
        }),
      ),
      sources: [...usdc.sources, ...telPerUsdc.sources],
    };
  }

  /** The token's symbol and decimals, read once per token. Native POL is not an ERC20. */
  async metadata(token: Address): Promise<{ symbol: string; decimals: bigint }> {
    const cached = this.tokenMeta.get(token);
    if (cached) return cached;
    const meta =
      token === POLYGON_NATIVE_TOKEN
        ? { symbol: "POL", decimals: 18n }
        : {
            symbol: await this.client.readContract({
              address: token,
              abi: ERC20_META,
              functionName: "symbol",
            }),
            decimals: BigInt(
              await this.client.readContract({
                address: token,
                abi: ERC20_META,
                functionName: "decimals",
              }),
            ),
          };
    this.tokenMeta.set(token, meta);

    return meta;
  }

  /** `amount` of `token` as USDC base units, with the sources the conversion read. */
  private async toUsdc(
    token: Address,
    decimals: bigint,
    amount: bigint,
    atBlock: bigint,
  ): Promise<{ value: Ratio; sources: string[] }> {
    const { usdc } = this.sources;
    if (token === usdc.address) {
      return { value: { num: amount, den: 1n }, sources: [] };
    }

    const usdcUsd = await this.chainlinkUsd(usdc.feed, atBlock);
    const feed = this.sources.usdFeeds[token];
    let tokenUsd: { perWholeToken: Ratio; source: string };
    if (feed !== undefined) {
      const price = await this.chainlinkUsd(feed, atBlock);
      tokenUsd = { perWholeToken: price.value, source: price.source };
    } else {
      tokenUsd = await this.dexUsd(token, decimals, atBlock);
    }

    // amount / 10^decimals whole tokens, times USD per token, over USD per USDC, in USDC base units
    const value = mul(
      { num: amount * 10n ** usdc.decimals, den: 10n ** decimals },
      div(tokenUsd.perWholeToken, usdcUsd.value),
    );

    return { value, sources: [tokenUsd.source, usdcUsd.source] };
  }

  /** TEL base units per USDC base unit, through the USDC/eUSD and eUSD/TEL V4 pools. */
  private async telPerUsdc(
    atBlock: bigint,
  ): Promise<{ value: Ratio; sources: string[] }> {
    const { stable, tel } = this.sources.v4;
    const [stableSqrt, telSqrt] = await Promise.all([
      this.v4SqrtPrice(stable.poolId, atBlock),
      this.v4SqrtPrice(tel.poolId, atBlock),
    ]);

    // a pool's sqrtPriceX96 squared over 2^192 is currency1 per currency0 in base units
    const q192 = 1n << 192n;
    const stablePrice = { num: stableSqrt * stableSqrt, den: q192 };
    const telPrice = { num: telSqrt * telSqrt, den: q192 };
    const eusdPerUsdc = stable.eusdIsCurrency0 ? inv(stablePrice) : stablePrice;
    const telPerEusd = tel.eusdIsCurrency0 ? telPrice : inv(telPrice);

    return {
      value: mul(eusdPerUsdc, telPerEusd),
      sources: [
        `uniswap-v4 USDC/eUSD ${stable.poolId} sqrtPriceX96=${stableSqrt}`,
        `uniswap-v4 eUSD/TEL ${tel.poolId} sqrtPriceX96=${telSqrt}`,
      ],
    };
  }

  /** A Uniswap V4 pool's `sqrtPriceX96`, read from the PoolManager's storage through `extsload`. */
  private async v4SqrtPrice(poolId: Hex, atBlock: bigint): Promise<bigint> {
    // StateLibrary: pool state lives at keccak256(poolId, POOLS_SLOT) with POOLS_SLOT = 6, and slot0
    // packs sqrtPriceX96 into its low 160 bits
    const slot = keccak256(
      encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [poolId, 6n]),
    );
    const word = await this.client.readContract({
      address: this.sources.v4.poolManager,
      abi: POOL_MANAGER,
      functionName: "extsload",
      args: [slot],
      blockNumber: atBlock,
    });
    const sqrtPrice = BigInt(word) & ((1n << 160n) - 1n);
    if (sqrtPrice === 0n) {
      throw new Error(`Uniswap V4 pool ${poolId} is not initialized at block ${atBlock}`);
    }

    return sqrtPrice;
  }

  /** USD per whole token from a Chainlink feed at `atBlock`, refusing a stale or non-positive answer. */
  private async chainlinkUsd(
    feed: Address,
    atBlock: bigint,
  ): Promise<{ value: Ratio; source: string }> {
    const [round, feedDecimals, block] = await Promise.all([
      this.client.readContract({
        address: feed,
        abi: CHAINLINK,
        functionName: "latestRoundData",
        blockNumber: atBlock,
      }),
      this.client.readContract({
        address: feed,
        abi: CHAINLINK,
        functionName: "decimals",
        blockNumber: atBlock,
      }),
      this.client.getBlock({ blockNumber: atBlock }),
    ]);
    const [, answer, , updatedAt] = round;
    if (answer <= 0n) {
      throw new Error(`Chainlink feed ${feed} answered ${answer} at block ${atBlock}`);
    }
    const age = block.timestamp - updatedAt;
    if (age > this.sources.maxFeedAgeSeconds) {
      throw new Error(
        `Chainlink feed ${feed} was last updated ${age}s before block ${atBlock}, past the ` +
          `${this.sources.maxFeedAgeSeconds}s limit`,
      );
    }

    return {
      value: { num: answer, den: 10n ** BigInt(feedDecimals) },
      source: `chainlink ${feed} answer=${answer} decimals=${feedDecimals} updatedAt=${updatedAt}`,
    };
  }

  /**
   * USD per whole token for a token with no Chainlink feed, from its deepest pool against one of the
   * quote tokens. Depth is the USD value of the quote token the pool trades against, which passes over
   * pools that hold plenty of the token but little of anything it trades against. A V2 pair's depth is
   * its synced reserve, so tokens sent to the pair without a trade do not count, and a V3 pool's is its
   * quote token balance.
   *
   * A single-block spot price is only as trustworthy as the pool behind it, so the valuation refuses a
   * token whose deepest pool is below `dex.minDepthUsd` rather than price it from a pool that is cheap
   * to move. Such a fee is left for a person to value.
   */
  private async dexUsd(
    token: Address,
    decimals: bigint,
    atBlock: bigint,
  ): Promise<{ perWholeToken: Ratio; source: string }> {
    const { dex } = this.sources;
    type Candidate = { kind: "v3" | "v2"; pool: Address; quote: QuoteToken; label: string };
    const candidates: Candidate[] = [];

    for (const quote of dex.quotes) {
      for (const fee of dex.uniswapV3FeeTiers) {
        const pool = await this.client.readContract({
          address: dex.uniswapV3Factory,
          abi: V3_FACTORY,
          functionName: "getPool",
          args: [token, quote.address, fee],
          blockNumber: atBlock,
        });
        if (pool !== zeroAddress) {
          candidates.push({ kind: "v3", pool, quote, label: `uniswap-v3 fee=${fee}` });
        }
      }
      for (const factory of dex.v2Factories) {
        const pool = await this.client.readContract({
          address: factory.address,
          abi: V2_FACTORY,
          functionName: "getPair",
          args: [token, quote.address],
          blockNumber: atBlock,
        });
        if (pool !== zeroAddress) {
          candidates.push({ kind: "v2", pool, quote, label: factory.name });
        }
      }
    }

    let best: { candidate: Candidate; depthUsd: Ratio; quoteUsd: Ratio; quoteSource: string } | undefined;
    for (const candidate of candidates) {
      const [quoteBalance, quoteUsd] = await Promise.all([
        this.quoteDepth(candidate.kind, candidate.pool, candidate.quote.address, atBlock),
        this.chainlinkUsd(candidate.quote.feed, atBlock),
      ]);
      const depthUsd = mul(
        { num: quoteBalance, den: 10n ** candidate.quote.decimals },
        quoteUsd.value,
      );
      if (best === undefined || greater(depthUsd, best.depthUsd)) {
        best = { candidate, depthUsd, quoteUsd: quoteUsd.value, quoteSource: quoteUsd.source };
      }
    }
    if (best === undefined) {
      throw new Error(`No pool prices ${token} against a quote token at block ${atBlock}`);
    }
    if (greater({ num: dex.minDepthUsd, den: 1n }, best.depthUsd)) {
      throw new Error(
        `The deepest pool for ${token} at block ${atBlock}, ${best.candidate.pool}, holds only ` +
          `$${formatRatio(best.depthUsd)} of ${best.candidate.quote.symbol}, below the ` +
          `$${dex.minDepthUsd} needed to trust its spot price. Value this fee by hand.`,
      );
    }

    const { candidate } = best;
    const quotePerToken = await this.poolSpot(candidate.kind, candidate.pool, token, atBlock);
    // quote base units per token base unit, scaled to whole units on both sides, times USD per quote
    const perWholeToken = mul(
      mul(quotePerToken.value, {
        num: 10n ** decimals,
        den: 10n ** candidate.quote.decimals,
      }),
      best.quoteUsd,
    );

    return {
      perWholeToken,
      source:
        `${candidate.label} ${candidate.pool} against ${candidate.quote.symbol} ${quotePerToken.detail} ` +
        `depthUsd=${formatRatio(best.depthUsd)}; ${best.quoteSource}`,
    };
  }

  /** How much of `quote` a pool trades against, in the quote token's base units. */
  private async quoteDepth(
    kind: "v3" | "v2",
    pool: Address,
    quote: Address,
    atBlock: bigint,
  ): Promise<bigint> {
    if (kind === "v3") {
      return await this.client.readContract({
        address: quote,
        abi: ERC20_META,
        functionName: "balanceOf",
        args: [pool],
        blockNumber: atBlock,
      });
    }

    const [token0, [reserve0, reserve1]] = await Promise.all([
      this.client.readContract({
        address: pool,
        abi: V2_PAIR,
        functionName: "token0",
        blockNumber: atBlock,
      }),
      this.client.readContract({
        address: pool,
        abi: V2_PAIR,
        functionName: "getReserves",
        blockNumber: atBlock,
      }),
    ]);

    return getAddress(token0) === quote ? reserve0 : reserve1;
  }

  /** Quote base units per `token` base unit at a pool's current price. */
  private async poolSpot(
    kind: "v3" | "v2",
    pool: Address,
    token: Address,
    atBlock: bigint,
  ): Promise<{ value: Ratio; detail: string }> {
    const token0 = getAddress(
      await this.client.readContract({
        address: pool,
        abi: kind === "v3" ? V3_POOL : V2_PAIR,
        functionName: "token0",
        blockNumber: atBlock,
      }),
    );

    // token1 per token0 in base units
    let price: Ratio;
    let detail: string;
    if (kind === "v3") {
      const [sqrtPriceX96] = await this.client.readContract({
        address: pool,
        abi: V3_POOL,
        functionName: "slot0",
        blockNumber: atBlock,
      });
      price = { num: sqrtPriceX96 * sqrtPriceX96, den: 1n << 192n };
      detail = `sqrtPriceX96=${sqrtPriceX96}`;
    } else {
      const [reserve0, reserve1] = await this.client.readContract({
        address: pool,
        abi: V2_PAIR,
        functionName: "getReserves",
        blockNumber: atBlock,
      });
      price = { num: reserve1, den: reserve0 };
      detail = `reserve0=${reserve0} reserve1=${reserve1}`;
    }
    if (price.num === 0n || price.den === 0n) {
      throw new Error(`Pool ${pool} has no price at block ${atBlock}`);
    }

    return { value: token0 === token ? price : inv(price), detail };
  }
}

/** The result of valuing one fee. */
export type TelValuation = {
  symbol: string;
  decimals: bigint;
  /** The fee's worth in reward-token base units. */
  telValue: bigint;
  /** The fee's worth in USDC base units, for reference. */
  usdcValue: bigint;
  /** TEL per whole USDC at the block the fee was valued at. */
  telPerWholeUsdc: string;
  /** Every price read the valuation used, with its raw inputs. */
  sources: string[];
};

export type QuoteToken = {
  address: Address;
  symbol: string;
  decimals: bigint;
  /** Chainlink USD feed for the quote token */
  feed: Address;
};

export type PriceSources = {
  rewardTokenDecimals: bigint;
  usdc: { address: Address; decimals: bigint; feed: Address };
  /** Chainlink USD feed per fee token. Tokens missing here are priced from DEX pools. */
  usdFeeds: Record<Address, Address>;
  maxFeedAgeSeconds: bigint;
  v4: {
    poolManager: Address;
    stable: { poolId: Hex; eusdIsCurrency0: boolean };
    tel: { poolId: Hex; eusdIsCurrency0: boolean };
  };
  dex: {
    quotes: QuoteToken[];
    uniswapV3Factory: Address;
    uniswapV3FeeTiers: number[];
    v2Factories: { name: string; address: Address }[];
    /** Least quote-side depth, in whole USD, a pool needs before its spot price values a fee. */
    minDepthUsd: bigint;
  };
};

type Ratio = { num: bigint; den: bigint };
const mul = (a: Ratio, b: Ratio): Ratio => ({ num: a.num * b.num, den: a.den * b.den });
const inv = (a: Ratio): Ratio => ({ num: a.den, den: a.num });
const div = (a: Ratio, b: Ratio): Ratio => mul(a, inv(b));
const greater = (a: Ratio, b: Ratio) => a.num * b.den > b.num * a.den;
/** A ratio as a decimal string with six places, for the human-readable parts of the output. */
function formatRatio(a: Ratio): string {
  const scaled = (a.num * 1_000_000n) / a.den;
  const whole = scaled / 1_000_000n;
  const fraction = (scaled % 1_000_000n).toString().padStart(6, "0");
  return `${whole}.${fraction}`;
}

const ERC20_META = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
]);
const CHAINLINK = parseAbi([
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
const POOL_MANAGER = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);
const V3_FACTORY = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
]);
const V2_FACTORY = parseAbi([
  "function getPair(address tokenA, address tokenB) view returns (address)",
]);
const V3_POOL = parseAbi([
  "function token0() view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
]);
const V2_PAIR = parseAbi([
  "function token0() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
]);

