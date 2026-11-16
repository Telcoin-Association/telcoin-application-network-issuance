import * as dotenv from "dotenv";
dotenv.config();

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { Address, createPublicClient, getAddress, http, PublicClient } from "viem";
import { polygon } from "viem/chains";
import {
  ChainId,
  config,
  feeTokensFor,
  telTokenFor,
  Token,
} from "../config";
import { StakerIncentivesCalculator } from "../calculators/StakerIncentivesCalculator";
import { UserRewardEntry } from "../calculators/ICalculator";
import { amirXs } from "../data/amirXs";
import { executors } from "../data/executors";
import { StakingModule, stakingModules } from "../data/stakingModules";
import { TanIssuanceHistoryAbi } from "../abi/abi";
import {
  FeeTransferSource,
  TokenTransferHistory,
} from "../datasources/TokenTransferHistory";
import {
  classifyFeeSwaps,
  fetchExecutorFeeSwaps,
} from "../datasources/AmirXFeeCensus";
import {
  assertFeeCoverage,
  NonTelFeeHistory,
  nonTelFeeValuationPath,
  readNonTelFeeValuations,
} from "../datasources/NonTelFeeValuations";

/**
 * Simulates the Polygon TAN periods that follow the Tel V3 cutover, against live chain data, before
 * the V3 `TANIssuanceHistory` exists.
 *
 * Each period runs the production `StakerIncentivesCalculator` twice over the same blocks:
 *
 * - **current**: fees in legacy TEL and TelcoinV3 plus the period's committed non-TEL valuation, and
 *   stake summed over sTEL balances and the V2 `StakingModule`, after the same fee coverage check a
 *   period run makes.
 * - **legacy fee token only**: fees in legacy TEL alone and stake in sTEL alone, which is how the
 *   branch counted the cutover periods before fees and stake were read from both sides of it.
 *
 * The one input the chain cannot supply yet is each account's cumulative rewards, which the V3 history
 * would hold. Both runs start from the backfill seeds `backend/buildBackfill.ts` writes to
 * `backend/temp/` and add each simulated period's rewards before the next, exactly as settling the
 * periods in order would.
 *
 * Usage:
 *   yarn ts-node backend/sim/v3CutoverSimulation.ts [--from=51] [--to=57]
 *
 * Writes `backend/sim/output/v3-cutover/`: one reward file per period in the shape `app.ts` writes,
 * and `summary.json`.
 */

const FIRST_V3_PERIOD = 51;
const FIRST_V3_PERIOD_START = 94_277_663n;
const PERIOD_LENGTH = 403_200n;
/** Any address: the history is never read, since prior rewards come from the simulation itself. */
const SIMULATED_HISTORY: Address = getAddress(
  "0x00000000000000000000000000000000000071a5",
);
const OUT_DIR = join(__dirname, "output", "v3-cutover");
const SEED_DIR = join(__dirname, "..", "temp");

/** Reads prior cumulative rewards from the simulation instead of from a deployed history. */
class SimulatedCalculator extends StakerIncentivesCalculator {
  constructor(
    sources: FeeTransferSource[],
    modules: StakingModule[],
    private readonly priorRewards: Map<Address, bigint>,
    startBlock: bigint,
    endBlock: bigint,
  ) {
    super(
      sources,
      modules,
      [
        {
          chain: ChainId.Polygon,
          address: SIMULATED_HISTORY,
          abi: TanIssuanceHistoryAbi,
        },
      ],
      amirXs,
      { executors } as any,
      config.incentivesAmounts.stakerIncentivesAmount,
      { [ChainId.Polygon]: startBlock },
      { [ChainId.Polygon]: endBlock },
    );
  }

  override async fetchCumulativeRewardsAtBlock(
    _client: PublicClient,
    userAddress: Address,
  ): Promise<bigint> {
    return this.priorRewards.get(userAddress) ?? 0n;
  }
}

type RunSummary = {
  /** Why the run produced no distribution, when it refused to. */
  stopped?: string;
  issued: string;
  rewardedAccounts: number;
  cappedByStake: number;
  cappedByOwnFees: number;
};

function readSeeds(): Map<Address, bigint> {
  const manifestPath = join(SEED_DIR, "safe_param_backfill_manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(
      `${manifestPath} is missing. Run backend/buildBackfill.ts first to read the seeds.`,
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    chunks: { file: string }[];
  };
  const seeds = new Map<Address, bigint>();
  for (const { file } of manifest.chunks) {
    const [accounts, amounts] = JSON.parse(
      readFileSync(join(SEED_DIR, file), "utf8"),
    ) as [string[], string[]];
    accounts.forEach((account, i) => {
      seeds.set(getAddress(account), BigInt(amounts[i]!));
    });
  }

  return seeds;
}

function summarize(rewards: Map<Address, UserRewardEntry>): RunSummary {
  let issued = 0n;
  let rewardedAccounts = 0;
  let cappedByStake = 0;
  let cappedByOwnFees = 0;
  for (const entry of rewards.values()) {
    issued += entry.reward;
    if (entry.reward > 0n) rewardedAccounts++;
    const uncapped = entry.metadata.uncappedAmount ?? 0n;
    if (entry.reward < uncapped) {
      if (entry.reward === entry.metadata.fees) cappedByOwnFees++;
      else cappedByStake++;
    }
  }

  return {
    issued: issued.toString(),
    rewardedAccounts,
    cappedByStake,
    cappedByOwnFees,
  };
}

function writeRewards(
  path: string,
  rewards: Map<Address, UserRewardEntry>,
  startBlock: bigint,
  endBlock: bigint,
) {
  const data = {
    blockRanges: [
      { network: "polygon", startBlock: startBlock.toString(), endBlock: endBlock.toString() },
    ],
    stakerIncentives: [...rewards.entries()].map(([address, entry]) => ({
      address,
      reward: entry.reward.toString(),
      metadata: {
        uncappedAmount: entry.metadata.uncappedAmount!.toString(),
        stakeCapAmount: entry.metadata.stakeCapAmount?.toString(),
        fees: entry.metadata.fees.toString(),
        refereeFees: entry.metadata.refereeFees.toString(),
      },
    })),
  };
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}

function addRewards(cumulative: Map<Address, bigint>, rewards: Map<Address, UserRewardEntry>) {
  for (const [address, entry] of rewards) {
    cumulative.set(address, (cumulative.get(address) ?? 0n) + entry.reward);
  }
}

async function main() {
  const argValue = (name: string, fallback: number) => {
    const arg = process.argv.find((candidate) => candidate.startsWith(`--${name}=`));
    return arg ? Number(arg.slice(name.length + 3)) : fallback;
  };
  const fromPeriod = argValue("from", FIRST_V3_PERIOD);
  const toPeriod = argValue("to", 57);
  if (fromPeriod !== FIRST_V3_PERIOD) {
    throw new Error(
      `The simulation starts from the backfill seeds, so it must begin at period ${FIRST_V3_PERIOD}`,
    );
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const client = createPublicClient({
    batch: { multicall: true },
    chain: polygon,
    transport: http(config.rpcUrls[ChainId.Polygon], { batch: true, retryCount: 6 }),
  }) as PublicClient;

  const [legacyTel, telV3] = feeTokensFor(ChainId.Polygon) as [Token, Token];
  const polygonModules = stakingModules.filter((module) => module.chain === ChainId.Polygon);
  const stelOnly = polygonModules.filter((module) => module.kind === "sTEL");
  const seeds = readSeeds();
  const cumulative = {
    current: new Map(seeds),
    legacyOnly: new Map(seeds),
  };
  const periods: unknown[] = [];

  for (let period = fromPeriod; period <= toPeriod; period++) {
    const startBlock = FIRST_V3_PERIOD_START + BigInt(period - FIRST_V3_PERIOD) * PERIOD_LENGTH;
    const endBlock = startBlock + PERIOD_LENGTH - 1n;
    console.log(`\n=== period ${period}: ${startBlock}:${endBlock}`);

    const [legacyHistory, v3History] = [legacyTel, telV3].map(
      (token) => new TokenTransferHistory(token, startBlock, endBlock, client),
    ) as [TokenTransferHistory, TokenTransferHistory];
    await Promise.all([legacyHistory.init(), v3History.init()]);

    const valuationFile = readNonTelFeeValuations(nonTelFeeValuationPath(period));
    const swaps = await fetchExecutorFeeSwaps(
      client,
      amirXs.filter((amirX) => amirX.chain === ChainId.Polygon).map((amirX) => amirX.address),
      new Set(executors.map((executor) => executor.address)),
      startBlock,
      endBlock,
    );
    assertFeeCoverage(swaps, [legacyTel.address, telV3.address], valuationFile);
    const { counted, unconverted } = classifyFeeSwaps(swaps, [legacyTel.address, telV3.address]);

    // TEL delivered into AmirX by executor swaps, before eligibility and caps, in reward-token units
    const feeVolume = (token: Token) =>
      swaps
        .flatMap((swap) => swap.deposits)
        .filter((deposit) => deposit.token === token.address)
        .reduce((sum, deposit) => sum + deposit.amount * 10n ** (18n - token.decimals), 0n);

    const currentSources: FeeTransferSource[] = [legacyHistory, v3History];
    if (valuationFile !== undefined) {
      currentSources.push(
        new NonTelFeeHistory(telTokenFor(ChainId.Polygon), client, valuationFile, startBlock, endBlock),
      );
    }

    const runs = {
      current: new SimulatedCalculator(
        currentSources,
        polygonModules,
        cumulative.current,
        startBlock,
        endBlock,
      ),
      legacyOnly: new SimulatedCalculator(
        [legacyHistory],
        stelOnly,
        cumulative.legacyOnly,
        startBlock,
        endBlock,
      ),
    };

    const results: Record<string, RunSummary> = {};
    for (const [name, calculator] of Object.entries(runs)) {
      let rewards = new Map<Address, UserRewardEntry>();
      let stopped: string | undefined;
      try {
        rewards = await calculator.calculateRewardsPerStaker();
      } catch (error) {
        // the zero-fee guard refuses a period with no counted fees, which is a result worth reporting
        stopped = (error as Error).message;
      }
      results[name] = { ...(stopped ? { stopped } : {}), ...summarize(rewards) };
      addRewards(cumulative[name as keyof typeof cumulative], rewards);
      if (name === "current") {
        writeRewards(join(OUT_DIR, `staker_rewards_period_${period}.json`), rewards, startBlock, endBlock);
      }
    }

    periods.push({
      period,
      startBlock: startBlock.toString(),
      endBlock: endBlock.toString(),
      feeSwaps: {
        total: swaps.length,
        deliveredTel: counted.length,
        valued: unconverted.length,
      },
      feeVolume: {
        legacyTel: feeVolume(legacyTel).toString(),
        telV3: feeVolume(telV3).toString(),
        valuedNonTel: valuationFile?.totals.telValue ?? "0",
        valuedNonTelUsdc: valuationFile?.totals.usdcValue ?? "0",
      },
      current: results.current,
      legacyFeeTokenOnly: results.legacyOnly,
    });
    writeFileSync(
      join(OUT_DIR, "summary.json"),
      JSON.stringify(
        {
          incentivePerPeriod: config.incentivesAmounts.stakerIncentivesAmount.toString(),
          seededAccounts: seeds.size,
          periods,
        },
        null,
        2,
      ) + "\n",
    );
  }

  console.log(`\nWrote ${OUT_DIR}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
