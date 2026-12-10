import { Address, getAddress } from "viem";
import { ChainId } from "../config";
import { POLYGON_NATIVE_TOKEN } from "../datasources/AmirXFeeCensus";
import { PriceSources } from "./TelValuer";

const POLYGON_USDC = getAddress("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359");
const POLYGON_USDC_E = getAddress("0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174");
const POLYGON_USDT0 = getAddress("0xc2132D05D31c914a87C6611C10748AEb04B58e8F");
const POLYGON_WETH = getAddress("0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619");
const POLYGON_WPOL = getAddress("0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270");
const POLYGON_WBTC = getAddress("0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6");

/** Chainlink USD feeds on Polygon, checked against each feed's `description()`. */
const FEED = {
  USDC: getAddress("0xfE4A8cc5b5B2366C1B58Bea3858e81843581b2F7"),
  USDT: getAddress("0x0A6513e40db6EB1b165753AD52E80663aeA50545"),
  ETH: getAddress("0xF9680D99D6C9589e2a93a78A04A279e509205945"),
  // labelled "MATIC / USD", it prices POL
  POL: getAddress("0xAB594600376Ec9fD91F8e885dADF0CE036862dE0"),
  WBTC: getAddress("0xDE31F8bFBD8c84b5360CFACCa3539B938dd78ae6"),
  LINK: getAddress("0xd9FFdb71EbE7496cC440152d43986Aae0AB76665"),
  UNI: getAddress("0xdf0Fb4e4F928d2dCB76f438575fDD8682386e13C"),
  CRV: getAddress("0x336584C8E6Dc19637A5b36206B1c79923111b405"),
  MANA: getAddress("0xA1CbF3Fe43BC3501e3Fc4b573e822c70e76A7512"),
  SHIB: getAddress("0x3710abeb1A0Fc7C2EC59C26c8DAA7a448ff6125A"),
} as const;

/**
 * Where non-TEL fees are priced, per chain.
 *
 * Polygon's TEL leg is the route the TelcoinSwapX buyback takes: USDC into eUSD through the fee-free
 * eUSD/USDC Uniswap V4 pool, then eUSD into TelcoinV3 through the 0.3% eUSD/TEL pool, the deepest
 * TelcoinV3 market. Both pools hold eUSD as currency0.
 */
export const priceSources: Partial<Record<ChainId, PriceSources>> = {
  [ChainId.Polygon]: {
    rewardTokenDecimals: 18n,
    usdc: { address: POLYGON_USDC, decimals: 6n, feed: FEED.USDC },
    usdFeeds: {
      [POLYGON_USDC_E]: FEED.USDC,
      [POLYGON_USDT0]: FEED.USDT,
      [POLYGON_WETH]: FEED.ETH,
      [POLYGON_WPOL]: FEED.POL,
      [POLYGON_NATIVE_TOKEN]: FEED.POL,
      [POLYGON_WBTC]: FEED.WBTC,
      [getAddress("0x53E0bca35eC356BD5ddDFebbD1Fc0fD03FaBad39")]: FEED.LINK,
      [getAddress("0xb33EaAd8d922B1083446DC23f610c2567fB5180f")]: FEED.UNI,
      [getAddress("0x172370d5Cd63279eFa6d502DAB29171933a610AF")]: FEED.CRV,
      [getAddress("0xA1c57f48F0Deb89f569dFbE6E2B7f46D33606fD4")]: FEED.MANA,
      [getAddress("0x6f8a06447Ff6FcF75d803135a7de15CE88C1d4ec")]: FEED.SHIB,
    } as Record<Address, Address>,
    maxFeedAgeSeconds: 86_400n,
    v4: {
      poolManager: getAddress("0x67366782805870060151383F4BbFF9daB53e5cD6"),
      stable: {
        poolId:
          "0xc618f0252d0919520a9a0f0087b2886e10eb70cd271b51b3ed529790cb473e52",
        eusdIsCurrency0: true,
      },
      tel: {
        poolId:
          "0x1266df876a41a4f4250dbfa9887e70f20a40a3ccd802c8d75b51b7fd4eb36982",
        eusdIsCurrency0: true,
      },
    },
    dex: {
      quotes: [
        { address: POLYGON_WPOL, symbol: "WPOL", decimals: 18n, feed: FEED.POL },
        { address: POLYGON_USDC, symbol: "USDC", decimals: 6n, feed: FEED.USDC },
        { address: POLYGON_USDC_E, symbol: "USDC.e", decimals: 6n, feed: FEED.USDC },
        { address: POLYGON_WETH, symbol: "WETH", decimals: 18n, feed: FEED.ETH },
        { address: POLYGON_USDT0, symbol: "USDT0", decimals: 6n, feed: FEED.USDT },
      ],
      uniswapV3Factory: getAddress("0x1F98431c8aD98523631AE4a59f267346ea31F984"),
      uniswapV3FeeTiers: [100, 500, 3000, 10000],
      minDepthUsd: 500n,
      v2Factories: [
        {
          name: "quickswap-v2",
          address: getAddress("0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32"),
        },
        {
          name: "sushiswap-v2",
          address: getAddress("0xc35DADB65012eC5796536bD9864eD8773aBc74C4"),
        },
      ],
    },
  },
};
