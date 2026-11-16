import * as dotenv from "dotenv";
dotenv.config();

import { existsSync } from "fs";
import { writeFile } from "fs/promises";
import { createPublicClient, http, PublicClient } from "viem";
import {
  chainIdForNetwork,
  config,
  feeTokensFor,
  telTokenFor,
} from "./config";
import { amirXs } from "./data/amirXs";
import { executors } from "./data/executors";
import { parseAndSanitizeCLIArgs } from "./helpers";
import {
  classifyFeeSwaps,
  fetchExecutorFeeSwaps,
} from "./datasources/AmirXFeeCensus";
import {
  NonTelFeeValuation,
  NonTelFeeValuationFile,
  nonTelFeeValuationPath,
} from "./datasources/NonTelFeeValuations";
import { TelValuer } from "./valuation/TelValuer";
import { priceSources } from "./valuation/priceSources";

/**
 * Values, in TEL, every fee AmirX received in a token other than TEL over one period, and writes the
 * result to `rewards/non_tel_fee_valuations_period_<n>.json` for the period run to read.
 *
 * A fee counts towards TAN issuance by the TEL it delivers to AmirX. While the app sent swaps with no
 * fee token for AmirX to buy back, fees paid in USDC, POL and other tokens stayed in those tokens and
 * delivered no TEL at all. This script restores them at what the buyback would have bought: each fee
 * is valued at the block before its swap, using the method `TelValuer` describes.
 *
 * Only swaps that delivered no TEL are valued. A swap that delivered TEL, paid directly or bought back,
 * is already counted through the fee-token histories.
 *
 * Usage:
 *   yarn ts-node backend/valueNonTelFees.ts polygon=<startBlock>:<endBlock> --period=<n> [--overwrite]
 */
async function main() {
  const args = process.argv.slice(2);
  const periodArg = args.find((arg) => arg.startsWith("--period="));
  const overwrite = args.includes("--overwrite");
  const networkArgs = args.filter((arg) => !arg.startsWith("--"));
  if (periodArg === undefined) {
    throw new Error("Missing --period=<n>");
  }
  const period = Number(periodArg.slice("--period=".length));
  if (!Number.isInteger(period) || period < 0) {
    throw new Error(`Invalid --period: ${periodArg}`);
  }

  const networks = parseAndSanitizeCLIArgs(networkArgs);
  if (networks.length !== 1) {
    throw new Error("A valuation covers exactly one network");
  }
  const { network, startBlock, endBlock } = networks[0]!;
  const chain = chainIdForNetwork(network)!;
  const sources = priceSources[chain];
  const viemChain = config.chains.find((candidate) => candidate.id === chain);
  if (sources === undefined || viemChain === undefined) {
    throw new Error(`No price sources are configured for ${network}`);
  }

  const outPath = nonTelFeeValuationPath(period);
  if (existsSync(outPath) && !overwrite) {
    throw new Error(`${outPath} already exists; pass --overwrite to replace it`);
  }

  const client = createPublicClient({
    batch: { multicall: true },
    chain: viemChain,
    transport: http(config.rpcUrls[chain], { batch: true, retryCount: 6 }),
  }) as PublicClient;

  console.log(`Scanning AmirX deposits on ${network} ${startBlock}:${endBlock}...`);
  const swaps = await fetchExecutorFeeSwaps(
    client,
    amirXs.filter((amirX) => amirX.chain === chain).map((amirX) => amirX.address),
    new Set(executors.map((executor) => executor.address)),
    startBlock,
    endBlock,
  );
  const { counted, unconverted } = classifyFeeSwaps(
    swaps,
    feeTokensFor(chain).map((token) => token.address),
  );
  console.log(
    `${swaps.length} executor defiSwaps: ${counted.length} delivered TEL, ` +
      `${unconverted.length} delivered only other tokens`,
  );

  const valuer = new TelValuer(client, sources);
  const deposits = unconverted.flatMap((swap) =>
    swap.deposits.map((deposit) => ({ swap, deposit })),
  );
  const valuations: NonTelFeeValuation[] = new Array(deposits.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < deposits.length) {
      const index = next++;
      const { swap, deposit } = deposits[index]!;
      const pricedAtBlock = swap.blockNumber - 1n;
      const valued = await valuer.valueInTel(
        deposit.token,
        deposit.amount,
        pricedAtBlock,
      );
      valuations[index] = {
        txHash: swap.txHash,
        blockNumber: swap.blockNumber.toString(),
        pricedAtBlock: pricedAtBlock.toString(),
        amirX: deposit.to,
        wallet: swap.wallet,
        referrer: swap.referrer,
        payer: deposit.from,
        token: deposit.token,
        symbol: valued.symbol,
        decimals: Number(valued.decimals),
        amount: deposit.amount.toString(),
        usdcValue: valued.usdcValue.toString(),
        telValue: valued.telValue.toString(),
        telPerWholeUsdc: valued.telPerWholeUsdc,
        sources: valued.sources,
      };
      if (++done % 100 === 0) console.log(`valued ${done}/${deposits.length}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));

  const byToken: NonTelFeeValuationFile["totals"]["byToken"] = {};
  let telTotal = 0n;
  let usdcTotal = 0n;
  for (const valuation of valuations) {
    // keyed by address, since two tokens can share a symbol (USDC and bridged USDC.e both say USDC)
    const entry = byToken[valuation.token] ?? {
      symbol: valuation.symbol,
      deposits: 0,
      amount: "0",
      telValue: "0",
    };
    entry.deposits += 1;
    entry.amount = (BigInt(entry.amount) + BigInt(valuation.amount)).toString();
    entry.telValue = (BigInt(entry.telValue) + BigInt(valuation.telValue)).toString();
    byToken[valuation.token] = entry;
    telTotal += BigInt(valuation.telValue);
    usdcTotal += BigInt(valuation.usdcValue);
  }

  const rewardToken = telTokenFor(chain);
  const file: NonTelFeeValuationFile = {
    period,
    chain,
    startBlock: startBlock.toString(),
    endBlock: endBlock.toString(),
    rewardToken: {
      address: rewardToken.address,
      decimals: Number(rewardToken.decimals),
    },
    method:
      "Each fee is valued at the block before its swap as the TEL a buyback would have bought at " +
      "spot, before slippage and pool fees. USDC is converted through the Uniswap V4 USDC/eUSD and " +
      "eUSD/TEL pools that the TelcoinSwapX buyback routes through. Other tokens are first converted " +
      "to USDC through Chainlink USD feeds, or, for a token with no feed, through its deepest " +
      "Uniswap V3 or V2-style pool against a quote token that has one. Every price read is listed " +
      "in the valuation's sources. Amounts are base units; telValue is in the reward token.",
    totals: {
      swaps: unconverted.length,
      deposits: valuations.length,
      usdcValue: usdcTotal.toString(),
      telValue: telTotal.toString(),
      byToken,
    },
    valuations,
  };

  await writeFile(outPath, JSON.stringify(file, null, 2) + "\n", "utf8");
  console.log(
    `Wrote ${outPath}: ${valuations.length} fees across ${unconverted.length} swaps, ` +
      `${formatUnits(usdcTotal, 6)} USDC worth ${formatUnits(telTotal, 18)} TEL`,
  );
}

function formatUnits(value: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  return `${value / base}.${(value % base).toString().padStart(decimals, "0").slice(0, 2)}`;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
