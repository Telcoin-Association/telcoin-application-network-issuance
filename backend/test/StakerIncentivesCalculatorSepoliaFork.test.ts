import {
  Address,
  createPublicClient,
  getAddress,
  http,
  PublicClient,
} from "viem";
import { sepolia } from "viem/chains";
import { ChainId, config } from "../config";
import {
  StakeCheckpoint,
  StakerIncentivesCalculator,
} from "../calculators/StakerIncentivesCalculator";
import StakingModuleAbi from "../abi/StakingModuleAbi";
import { stakingModules, StakingModule } from "../data/stakingModules";

/**
 * Exercises the sTEL balance reader against the live StakingModule on Ethereum Sepolia.
 *
 * Stake is each account's sTEL balance, rebuilt from the token's `Transfer` log since deployment. That
 * rebuild is only meaningful against real staking activity: accounts that staked in several tranches,
 * accounts that burned sTEL by requesting a withdrawal, and accounts that left entirely. Sepolia has
 * all three, which no mock reproduces faithfully, and an archive node can check every rebuilt balance
 * against `balanceOf` at the block it claims.
 *
 * Reads run against the chain head rather than a pinned block, so the assertions are differential
 * and structural rather than hardcoded totals. New staking activity changes the numbers but not
 * whether the reader agrees with the chain.
 *
 * Requires `ETH_SEPOLIA_RPC_URL`, and is skipped without it.
 */

/** Accounts known to have staked on the Sepolia module. */
const KNOWN_STAKERS: Address[] = [
  getAddress("0xdCe4Ef7679E8A81EEE8c71917b21EbbCef45B5BA"),
  getAddress("0xe1f34e19baA32e320f44dF1325A23a5EB75609c7"),
  getAddress("0xbf0F8a8b779F16887e1497bC796292e97677488d"),
  getAddress("0x91cF188c372E0324183f24Bd0AAd7ecFD3760b8e"),
];

const NEVER_STAKED: Address = getAddress(
  "0x000000000000000000000000000000000000dEaD",
);

const rpcUrl = config.rpcUrls[ChainId.EthSepolia];
const sepoliaModule = stakingModules.find(
  (module) => module.chain === ChainId.EthSepolia,
);
const describeOrSkip = rpcUrl && sepoliaModule ? describe : describe.skip;

describeOrSkip("StakerIncentivesCalculator on the Sepolia V3 StakingModule", () => {
  let client: PublicClient;
  let calculator: StakerIncentivesCalculator;
  let stakingModule: StakingModule;
  let head: bigint;
  let histories: Map<Address, StakeCheckpoint[]>;

  /**
   * The same quantity `durationWeightedStake` produces, computed the naive way: walk every block in
   * the window and look up the stake in effect. Obviously correct and obviously slow, which is what
   * makes it a useful check on the segment-weighted version.
   */
  function bruteForceAverage(
    checkpoints: StakeCheckpoint[],
    fromBlock: bigint,
    toBlock: bigint,
  ): bigint {
    if (toBlock <= fromBlock) return stakeAt(checkpoints, fromBlock);

    let total = 0n;
    for (let block = fromBlock; block < toBlock; block++) {
      total += stakeAt(checkpoints, block);
    }

    return total / (toBlock - fromBlock);
  }

  /** The stake in effect at the end of `block`, or zero before the first checkpoint. */
  function stakeAt(checkpoints: StakeCheckpoint[], block: bigint): bigint {
    let stake = 0n;
    for (const checkpoint of checkpoints) {
      if (checkpoint.blockNumber > block) break;
      stake = checkpoint.stake;
    }
    return stake;
  }

  beforeAll(async () => {
    client = createPublicClient({
      batch: { multicall: true },
      chain: sepolia,
      transport: http(rpcUrl, { batch: true }),
    }) as PublicClient;
    stakingModule = sepoliaModule!;

    // only the stake reader is under test here, so the rest of the constructor is given the minimum
    // it validates: one chain, with the contracts that chain's reward cap is read from
    calculator = new StakerIncentivesCalculator(
      [{ token: config.telToken[ChainId.EthSepolia] } as any],
      [stakingModule],
      [
        {
          chain: ChainId.EthSepolia,
          address: stakingModule.address,
          abi: StakingModuleAbi,
        } as any,
      ],
      [],
      { executors: [] } as any,
      config.incentivesAmounts.stakerIncentivesAmount,
      { [ChainId.EthSepolia]: 0n },
      { [ChainId.EthSepolia]: 1n },
    );

    head = await client.getBlockNumber();
    histories = await calculator.fetchStakeHistories(
      client,
      stakingModule,
      [...KNOWN_STAKERS, NEVER_STAKED],
      stakingModule.deployBlock,
      head,
    );
  }, 120_000);

  it("rebuilds a history in chain order for every known staker", () => {
    // an environment where nobody has staked would let every assertion below pass vacuously
    const total = KNOWN_STAKERS.reduce(
      (sum, account) => sum + histories.get(account)!.length,
      0,
    );
    expect(total).toBeGreaterThan(0);

    for (const account of KNOWN_STAKERS) {
      const history = histories.get(account)!;
      for (let i = 1; i < history.length; i++) {
        const [previous, current] = [history[i - 1]!, history[i]!];
        expect(
          current.blockNumber > previous.blockNumber ||
            (current.blockNumber === previous.blockNumber &&
              current.logIndex > previous.logIndex),
        ).toBe(true);
      }
      for (const checkpoint of history) {
        expect(checkpoint.blockNumber).toBeLessThanOrEqual(head);
        expect(checkpoint.stake).toBeGreaterThanOrEqual(0n);
      }
    }
  });

  it("agrees with balanceOf at the end of every block the balance moved in", async () => {
    const account = KNOWN_STAKERS[2]!;
    const history = histories.get(account)!;
    expect(history.length).toBeGreaterThan(1);

    const blocks = [...new Set(history.map((checkpoint) => checkpoint.blockNumber))];
    for (const block of blocks) {
      const [atBlock, justBefore] = await Promise.all([
        client.readContract({
          address: stakingModule.address,
          abi: StakingModuleAbi,
          functionName: "balanceOf",
          args: [account],
          blockNumber: block,
        }),
        client.readContract({
          address: stakingModule.address,
          abi: StakingModuleAbi,
          functionName: "balanceOf",
          args: [account],
          blockNumber: block - 1n,
        }),
      ]);

      expect(atBlock).toBe(stakeAt(history, block));
      expect(justBefore).toBe(stakeAt(history, block - 1n));
    }
  }, 120_000);

  it("ends every history at the account's current sTEL balance", async () => {
    for (const account of KNOWN_STAKERS) {
      const history = histories.get(account)!;
      const balance = await client.readContract({
        address: stakingModule.address,
        abi: StakingModuleAbi,
        functionName: "balanceOf",
        args: [account],
        blockNumber: head,
      });

      const latest =
        history.length === 0 ? 0n : history[history.length - 1]!.stake;
      expect(latest).toBe(balance);
    }
  }, 60_000);

  it("weights stake by the blocks it was held for", () => {
    const history = histories.get(KNOWN_STAKERS[2]!)!;
    expect(history.length).toBeGreaterThan(1);

    // a window straddling the account's real activity, so the average has something to average over
    const fromBlock = history[0]!.blockNumber - 50n;
    const toBlock = history[history.length - 1]!.blockNumber + 50n;

    const average = calculator.durationWeightedStake(history, fromBlock, toBlock);
    expect(average).toBe(bruteForceAverage(history, fromBlock, toBlock));

    // the average has to sit inside the range of levels actually held
    const levels = [0n, ...history.map((checkpoint) => checkpoint.stake)];
    expect(average).toBeGreaterThanOrEqual(
      levels.reduce((min, level) => (level < min ? level : min)),
    );
    expect(average).toBeLessThanOrEqual(
      levels.reduce((max, level) => (level > max ? level : max)),
    );
  });

  it("carries the opening balance through a window with no transfer in it", () => {
    const history = histories.get(KNOWN_STAKERS[2]!)!;
    expect(history.length).toBeGreaterThan(0);

    const last = history[history.length - 1]!;
    const fromBlock = last.blockNumber + 1n;
    const toBlock = fromBlock + 500n;

    // nothing moved in this window, so the weighted average collapses to the level held throughout
    expect(calculator.durationWeightedStake(history, fromBlock, toBlock)).toBe(
      last.stake,
    );
  });

  it("reports zero for an account that never staked", () => {
    const history = histories.get(NEVER_STAKED)!;

    expect(history).toEqual([]);
    expect(calculator.durationWeightedStake(history, 0n, 1000n)).toBe(0n);
  });

  it("batches every account into one average-stake map", async () => {
    const accounts = [...KNOWN_STAKERS, NEVER_STAKED];
    const withHistory = accounts
      .map((account) => histories.get(account)!)
      .filter((history) => history.length > 0);
    expect(withHistory.length).toBeGreaterThan(0);
    const fromBlock =
      withHistory.reduce(
        (min, history) =>
          history[0]!.blockNumber < min ? history[0]!.blockNumber : min,
        withHistory[0]![0]!.blockNumber,
      ) - 10n;

    const averages = await calculator.calculateAvgStakedAmountsPerAccount(
      client,
      [stakingModule],
      accounts,
      fromBlock,
      head,
    );

    expect(averages.size).toBe(accounts.length);
    for (const account of accounts) {
      expect(averages.get(account)).toBe(
        calculator.durationWeightedStake(histories.get(account)!, fromBlock, head),
      );
    }
    expect(averages.get(NEVER_STAKED)).toBe(0n);
  }, 120_000);
});
