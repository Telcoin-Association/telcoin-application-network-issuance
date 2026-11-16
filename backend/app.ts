import * as dotenv from "dotenv";
dotenv.config();

import { existsSync } from "fs";
import { LocalFileExecutorRegistry } from "./datasources/ExecutorRegistry";
import { BlocksDatabase } from "./datasources/persistent/BlocksDatabase";
import {
  assertTelTokensConfigured,
  chainIdForNetwork,
  config,
  feeTokensFor,
  telTokenFor,
} from "./config";
import {
  assertHistorySettlesInRewardToken,
  parseAndSanitizeCLIArgs,
  validateStartAndEndBlocks,
  writeIncentivesToExcel,
  writeIncentivesToFile,
} from "./helpers";
import {
  FeeTransferSource,
  TokenTransferHistory,
} from "./datasources/TokenTransferHistory";
import { fetchExecutorFeeSwaps } from "./datasources/AmirXFeeCensus";
import {
  assertFeeCoverage,
  NonTelFeeHistory,
  nonTelFeeValuationPath,
  readNonTelFeeValuations,
} from "./datasources/NonTelFeeValuations";
import { StakerIncentivesCalculator } from "./calculators/StakerIncentivesCalculator";
import { amirXs } from "./data/amirXs";
import { stakingModules } from "./data/stakingModules";
import { tanIssuanceHistories } from "./data/tanIssuanceHistories";
import { createPublicClient, http, PublicClient } from "viem";
import { UserRewardEntry } from "calculators/ICalculator";

// Track active database connections
let activeBlocksDatabases: BlocksDatabase[] = [];

/**
 * @notice This is the main entrypoint for the application.
 * @dev We initialize datasources and pass them to calculators.
 * @dev Then run the calculators.
 */
async function main() {
  const { period, rerun, networkArgs } = parseAppCLIArgs(
    process.argv.slice(2),
  );
  // Build output path early so we can fail fast before doing any RPC work
  // if the period would clobber an already-published rewards file.
  const rewardsFilePath = `./rewards/staker_rewards_period_${period}${
    rerun ? ".rerun" : ""
  }.json`;
  if (!rerun && existsSync(rewardsFilePath)) {
    console.error(
      `Aborting: ${rewardsFilePath} already exists.\n` +
        `  - Pass --rerun to write to ${rewardsFilePath.replace(
          ".json",
          ".rerun.json",
        )} instead.\n` +
        `  - Or use a different --period if you meant a different week.`,
    );
    process.exit(1);
  }

  const networks = parseAndSanitizeCLIArgs(networkArgs);

  // a period settles against one history contract, and that contract bounds its settlement block by
  // the block number of its own chain, so a run cannot straddle two chains
  if (networks.length !== 1) {
    console.error(
      `Expected exactly one network, got ${networks.length}. ` +
        `A period settles on a single chain.`,
    );
    process.exit(1);
  }
  const targetNetwork = networks[0]!;
  const targetChain = chainIdForNetwork(targetNetwork.network);
  if (targetChain === undefined) {
    console.error(`Unsupported network: ${targetNetwork.network}`);
    process.exit(1);
  }

  // fail before any RPC work if the reward token address is still unpopulated, since an unset
  // address would match no transfers and quietly yield an empty reward set
  assertTelTokensConfigured([targetChain]);
  // and fail before any RPC-heavy work if the history would read caps in a different token
  await assertHistorySettlesInRewardToken(targetChain);

  await validateStartAndEndBlocks(networks);

  const viemChain = config.chains.find((chain) => chain.id === targetChain);
  if (!viemChain) {
    console.error(`No viem chain is configured for ${targetNetwork.network}`);
    process.exit(1);
  }

  /**
   * @dev Initialize Datasources
   */

  // the executor registry keeps track of each developer's executors
  console.log("Initializing executor registry...");
  const executorRegistry = new LocalFileExecutorRegistry();

  // TokenTransferHistory fetches and stores ERC20 transfer events
  console.log("Initializing token transfer history...");
  // `viemChain` is a union across the supported chains, so the inferred client type is a union too;
  // the datasources take the chain-agnostic `PublicClient`
  const optimizededPublicClient = createPublicClient({
    batch: { multicall: true },
    chain: viemChain,
    transport: http(config.rpcUrls[targetChain], { batch: true }),
  }) as PublicClient;
  // fee volume is every TEL token AmirX receives fees in, one history per token
  const feeTokens = feeTokensFor(targetChain);
  const tokenTransferHistories = feeTokens.map(
    (feeToken) =>
      new TokenTransferHistory(
        feeToken,
        targetNetwork.startBlock,
        targetNetwork.endBlock,
        optimizededPublicClient
      )
  );

  console.log("Fetching token transfers...");
  await Promise.all(tokenTransferHistories.map((history) => history.init()));

  // fees AmirX received in other tokens count at their TEL valuation, committed per period
  const valuationPath = nonTelFeeValuationPath(period);
  const valuationFile = readNonTelFeeValuations(valuationPath);
  const feeSources: FeeTransferSource[] = [...tokenTransferHistories];
  if (valuationFile !== undefined) {
    console.log(`Reading non-TEL fee valuations from ${valuationPath}...`);
    feeSources.push(
      new NonTelFeeHistory(
        telTokenFor(targetChain),
        optimizededPublicClient,
        valuationFile,
        targetNetwork.startBlock,
        targetNetwork.endBlock
      )
    );
  }

  // every fee-paying swap must reach the calculator exactly once, through TEL or a valuation
  console.log("Checking that every fee-paying swap is counted...");
  const feeSwaps = await fetchExecutorFeeSwaps(
    optimizededPublicClient,
    amirXs
      .filter((amirX) => amirX.chain === targetChain)
      .map((amirX) => amirX.address),
    new Set(executorRegistry.executors.map((executor) => executor.address)),
    targetNetwork.startBlock,
    targetNetwork.endBlock
  );
  assertFeeCoverage(
    feeSwaps,
    feeTokens.map((token) => token.address),
    valuationFile
  );

  /**
   * @dev Initialize Calculators
   */

  // StakerIncentivesCalculator
  // This calculator calculates the referrals incentives for each staker
  console.log("Initializing stakers incentives calculator...");
  const stakerIncentivesCalculator = new StakerIncentivesCalculator(
    feeSources,
    stakingModules,
    tanIssuanceHistories,
    amirXs,
    executorRegistry,
    config.incentivesAmounts.stakerIncentivesAmount,
    {
      [targetChain]: targetNetwork.startBlock,
    },
    {
      [targetChain]: targetNetwork.endBlock,
    }
  );

  /**
   * @dev Run Calculators
   */

  console.log("Calculating staker referrals incentives...");
  const stakerIncentives = await stakerIncentivesCalculator.calculate();

  const totalIssuance = Array.from(stakerIncentives.values()).reduce(
    (accumulator: bigint, currentEntry: UserRewardEntry) => {
      return accumulator + currentEntry.reward;
    },
    0n
  );
  console.log(
    `Total issuance amount for this period after applying rewards caps: ${totalIssuance}`
  );

  // write incentives to `./rewards/staker_rewards_period_<n>.json`
  await writeIncentivesToFile(stakerIncentives, networks, rewardsFilePath);

  // write incentives to `./staker_incentives.xlsx` (sheet keyed by block range)
  writeIncentivesToExcel(stakerIncentives, networks, "staker_incentives.xlsx");
}

/**
 * Splits CLI args into the staker-calculator's flags (`--period`, `--rerun`)
 * and the remaining `network=start:end` args consumed by `parseAndSanitizeCLIArgs`.
 */
function parseAppCLIArgs(args: string[]): {
  period: number;
  rerun: boolean;
  networkArgs: string[];
} {
  let period: number | undefined;
  let rerun = false;
  const networkArgs: string[] = [];

  for (const arg of args) {
    if (arg.startsWith("--period=")) {
      const value = arg.slice("--period=".length);
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0) {
        console.error(`Invalid --period value: '${value}'`);
        process.exit(1);
      }
      period = parsed;
    } else if (arg === "--rerun") {
      rerun = true;
    } else {
      networkArgs.push(arg);
    }
  }

  if (period === undefined) {
    console.error(
      "Missing required --period=<n> flag.\n" +
        "Example: `yarn start polygon=85847979:86150378 --period=29`",
    );
    process.exit(1);
  }

  return { period, rerun, networkArgs };
}

/**
 * Not currently used but kept for future use of BlocksDBs
 * Handles graceful shutdown of the application
 * Ensures all database connections are closed
 * and pending operations are complete
 */
async function gracefulShutdown(signal: string) {
  console.log(`\nReceived ${signal}. Starting graceful shutdown...`);

  try {
    // Close all BlocksDatabase connections
    if (activeBlocksDatabases.length > 0) {
      console.log("Closing blocks databases...");
      await Promise.all(activeBlocksDatabases.map((db) => db.close()));
      console.log("Successfully closed blocks databases");
    }

    console.log("Shutdown complete. Exiting...");
    process.exit(0);
  } catch (error) {
    console.error("Error during shutdown:", error);
    process.exit(1);
  }
}

// Register shutdown handlers
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

main().catch(async (error) => {
  console.error("error:", error);
  await gracefulShutdown("ERROR");
});
