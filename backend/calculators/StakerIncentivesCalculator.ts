import {
  Address,
  decodeAbiParameters,
  decodeFunctionData,
  getAddress,
  Hex,
  PublicClient,
  toEventSelector,
  zeroAddress,
} from "viem";
import { ICalculator, UserMetadata, UserRewardEntry } from "./ICalculator";
import { BaseExecutorRegistry } from "../datasources/ExecutorRegistry";
import { ChainId, telTokenFor } from "../config";
import { scaleDecimals } from "../helpers";
import {
  FeeTransferSource,
  TokenTransfer,
  TokenTransferWithCalldata,
} from "../datasources/TokenTransferHistory";
import { getLogsInChunks, RawLog } from "../datasources/chunkedLogs";
import { AmirX } from "../data/amirXs";
import { StakingModule } from "../data/stakingModules";
import {
  AmirXAbi,
  LegacyStakingModuleAbi,
  TanIssuanceHistoryAbi,
} from "../abi/abi";
import { TanIssuanceHistory } from "../data/tanIssuanceHistories";

const TRANSFER_TOPIC = toEventSelector(
  "Transfer(address,address,uint256)",
);
const STAKE_CHANGED_TOPIC = toEventSelector(
  "StakeChanged(address,uint256,uint256)",
);

/**
 * This class calculates TAN stakers' referrals incentives.
 *
 * `Stakers` are Telcoin mobile app users who have posted nonzero TEL stake
 * to the Telcoin `StakingModule` contract, extended by a `SimplePlugin`
 * `Referees` are users who have supplied a referral code from another TAN user
 * `Referrers` are users who have referred one or more `Referees`
 * `Stakers'` who are also `Referees` are eligible for rewards based on their own user fees
 * `Stakers` who are both `Referees` AND `Referrers` are also eligible for rewards
 * based on their `Referees` user fees. This is in addition to the eligibility
 * of their own user fees.
 *
 * This class works across multiple chains.
 */

type UserFeeSwap = {
  txHash: `0x${string}`;
  userAddress: `0x${string}`;
  userFee: bigint;
  isRefereeSwap: boolean; // true for `UserFeeSwap`s associated with a referrer, false for a wallet
};

type OnchainRewardData = {
  chain: ChainId;
  userStake: bigint;
  prevCumulativeRewards: bigint;
};

/**
 * A single entry of an account's stake history on one staking module.
 *
 * `stake` is the account's stake, in reward-token units, from `blockNumber` onward until the next
 * entry. Several entries can share a block when the stake moves more than once in it, and `logIndex`
 * orders them, so the last one in a block is the stake the block closes with. An entry read from
 * contract state rather than from a log carries `logIndex` -1, which sorts it ahead of that block's
 * events.
 */
export type StakeCheckpoint = {
  blockNumber: bigint;
  logIndex: number;
  stake: bigint;
};

export class StakerIncentivesCalculator implements ICalculator<UserRewardEntry> {
  constructor(
    private readonly _tokenTransferHistories: FeeTransferSource[],
    private readonly _stakingModules: StakingModule[],
    private readonly _tanIssuanceHistories: TanIssuanceHistory[],
    private readonly _amirXs: AmirX[],
    private readonly _executorRegistry: BaseExecutorRegistry,
    private readonly _totalIncentiveAmount: bigint,
    private readonly _startBlocks: Partial<{ [chain in ChainId]: bigint }>,
    private readonly _endBlocks: Partial<{ [chain in ChainId]: bigint }>,
  ) {
    // The address books under `data/` are global registries spanning every chain this repo knows
    // about, while a run covers only the chains its transfer histories cover. Narrow the books to
    // that set so an entry for an unrelated chain neither widens the run nor is mistaken for a
    // misconfiguration.
    // a chain carries one history per fee token, so collapse the histories to their chains
    const transfersChains = [
      ...new Set(_tokenTransferHistories.map((db) => db.token.chain)),
    ];
    this._stakingModules = _stakingModules.filter((stakingModule) =>
      transfersChains.includes(stakingModule.chain),
    );
    this._tanIssuanceHistories = _tanIssuanceHistories.filter((history) =>
      transfersChains.includes(history.chain),
    );
    this._amirXs = _amirXs.filter((amirX) =>
      transfersChains.includes(amirX.chain),
    );

    // the reward cap is read from both contracts, so a chain missing either would silently cap
    // every account on it at zero
    for (const chain of transfersChains) {
      if (!this._stakingModules.some((module) => module.chain === chain)) {
        throw new Error(
          `No StakingModule is configured for chain ${chain}, update backend/data/stakingModules.ts`,
        );
      }
      if (!this._tanIssuanceHistories.some((h) => h.chain === chain)) {
        throw new Error(
          `No TanIssuanceHistory is configured for chain ${chain}, update backend/data/tanIssuanceHistories.ts`,
        );
      }
    }

    // Ensure start and end blocks are specified for each chain
    if (
      ![...transfersChains].every((chain) => {
        const chainId: ChainId = chain;
        return (
          _startBlocks[chainId] !== undefined &&
          _endBlocks[chainId] !== undefined
        );
      })
    ) {
      throw new Error("Start and end blocks must be specified for each chain.");
    }
  }

  /**
   * @dev First identifies multichain user fees over the period, ie transfer events to AmirX
   * @dev Then ensures all txs were initiated by executors so nobody can falsify user fees
   * @returns An array of user fee payments, represented as `TokenTransfer`s
   */
  async fetchUserFeeTransfers(): Promise<TokenTransferWithCalldata[]> {
    const amirXs = new Set(this._amirXs.map((amirX) => amirX.address));
    const executors = new Set<Address>(
      this._executorRegistry.executors.map((executor) => executor.address),
    );

    const filteredTransfers: TokenTransfer[] = [];
    let executorTxHashToCalldata = new Map<`0x${string}`, `0x${string}`>();
    // a swap can deliver fees in more than one fee token, so each transaction is fetched once
    const txCache = new Map<Hex, { from: Address; input: Hex }>();
    for (const history of this._tokenTransferHistories) {
      const client = history.client;
      // search all transfers in TokenTransferHistorys for transfers to AmirX
      for (const transfer of history.transfers) {
        if (amirXs.has(transfer.to)) {
          let tx = txCache.get(transfer.txHash);
          if (tx === undefined) {
            const fetched = await client.getTransaction({
              hash: transfer.txHash,
            });
            tx = { from: getAddress(fetched.from), input: fetched.input };
            txCache.set(transfer.txHash, tx);
          }

          // select txs originating from executors and extract tx hash => calldata into map
          if (executors.has(tx.from)) {
            filteredTransfers.push(transfer as TokenTransfer);
            executorTxHashToCalldata.set(transfer.txHash, tx.input);
          }
        }
      }
    }

    // append calldata to `TokenTransfer`s to construct `TokenTransferWithCalldata`s
    const userFeeTransfers: TokenTransferWithCalldata[] = filteredTransfers.map(
      (transfer) => {
        return {
          ...transfer,
          calldata: executorTxHashToCalldata.get(transfer.txHash)!,
        };
      },
    );

    return userFeeTransfers;
  }

  /**
   * @notice A user who is staked is eligible for rewards equal to their pro-rata share of total eligible user fee volume
   * A user who is staked is *ALSO* eligible for rewards equal to the total sum of their referred users' fees (in addition to their own)
   * @returns A map of staker addresses eligible for issuance rewards to their issuance reward amount for the [startBlock:endBlock] period
   */
  async calculateRewardsPerStaker(): Promise<Map<Address, UserRewardEntry>> {
    console.log("Fetching UserFeeTransfers...");
    const userFeeTransfers = await this.fetchUserFeeTransfers();

    // A settled period always has user fees. Finding none means the inputs are wrong rather than
    // the week being quiet: a fee token is missing from config.feeTokens, the period's non-TEL fee
    // valuation is missing, the AmirX set is stale, or the block range is. Left unchecked this
    // publishes an empty reward file with no error, so refuse to produce a distribution off it.
    if (userFeeTransfers.length === 0) {
      throw new Error(
        "No user fee transfers found for this period. Check that config.feeTokens lists every TEL " +
          "token AmirX receives fees in, that any non-TEL fees have a valuation file, that " +
          "data/amirXs.ts is current, and that the block range is correct.",
      );
    }

    console.log("Fetching onchain data for eligible (staked) users");
    const [eligibleStakerSwaps, addressToRewardDatas] =
      await this.fetchOnchainData(userFeeTransfers);

    // calculate volume of total fee eligibility per user by summing user fees along protocol rules
    const stakerToStakerFeeTotals = new Map<Address, UserMetadata>();
    console.log("Calculating volume of total fee eligibility per user...");
    // ordered processing bc `updateStakerFeeTotals()` writes to shared state
    for (const eligibleSwap of eligibleStakerSwaps) {
      // user collisions are expected and summed agnostically provided they are staked
      // because userFees for staked Referees are double counted: once for themselves and again for their referrer (if staked)
      this.updateStakerFeeTotals(
        stakerToStakerFeeTotals,
        addressToRewardDatas,
        eligibleSwap.userAddress,
        eligibleSwap.userFee,
        eligibleSwap.isRefereeSwap,
      );
    }

    // derive reward caps
    const addressToRewardCap = new Map<Address, bigint>();
    console.log("Deriving rewards caps...");
    Array.from(addressToRewardDatas.keys()).forEach((address) => {
      const onchainDatas = addressToRewardDatas.get(address);

      // accrue rewards cap over multichain context
      let rewardCapAcrossChains: bigint = 0n;
      for (const onchainData of onchainDatas!) {
        const currentChainRewardCap =
          onchainData.userStake - onchainData.prevCumulativeRewards;
        // users who have removed their stake on one chain should not be penalized by their previous rewards
        if (currentChainRewardCap > 0)
          rewardCapAcrossChains += currentChainRewardCap;
      }

      // set map of address to its reward cap
      addressToRewardCap.set(address, rewardCapAcrossChains);
    });

    // sum total user fees for pro-rata calculation
    const totalFees = eligibleStakerSwaps.reduce(
      (accumulator: bigint, currentSwap: UserFeeSwap) => {
        return accumulator + currentSwap.userFee;
      },
      0n,
    );

    // perform calculation: the ratio of a user's total fees to the total of all fees for the period is equal to the ratio of a user's reward amount to the period's issuance amount
    const stakerToReward = new Map<Address, UserRewardEntry>();
    const decimalScale = 1_000_000_000_000_000n;
    console.log("Calculating rewards and applying caps if appropriate...");
    for (const [staker, feeTotals] of stakerToStakerFeeTotals) {
      const stakerFeeTotal = feeTotals.fees + feeTotals.refereeFees;

      // address rounding and precision loss for cases where vars are unbalanced
      const scaledIncentive =
        (stakerFeeTotal * this._totalIncentiveAmount * decimalScale) /
        totalFees;
      const uncappedAmount = scaledIncentive / decimalScale;

      // addressToRewardCap will contain all relevant stakers since fetching is required for eligibility
      const stakerRewardCap = addressToRewardCap.get(staker);
      if (stakerRewardCap === undefined) {
        throw new Error(`Missing reward cap for staker ${staker}`);
      }

      const userMetadata = {
        uncappedAmount: uncappedAmount,
        stakeCapAmount: stakerRewardCap,
        fees: feeTotals.fees,
        refereeFees: feeTotals.refereeFees,
      };
      // determine if reward cap is applicable; if so it results in a remainder for the period's issuance
      let stakerReward = 0n;
      if (uncappedAmount < stakerRewardCap) {
        stakerReward = uncappedAmount;
      } else {
        stakerReward = stakerRewardCap;
      }

      // Apply fee-based rebate cap: wallet cannot receive more than its own fees paid (xref TANIP: Trading Fee Rebate Program)
      if (stakerReward > feeTotals.fees) {
        stakerReward = feeTotals.fees;
      }

      const rewardEntry = {
        userAddress: staker,
        reward: stakerReward,
        metadata: userMetadata,
      };

      stakerToReward.set(staker, rewardEntry);
    }

    return stakerToReward;
  }

  /**
   * @dev Fetches required onchain data from all chains provided to the `StakerIncentivesCalculator`
   * @returns An array of `UserFeeSwap`s comprising all eligible trades by TEL stakers & referrers
   * and a second map containing all eligible users for the period and their multichain reward datas
   */
  async fetchOnchainData(
    userFeeTransfers: TokenTransferWithCalldata[],
  ): Promise<[UserFeeSwap[], Map<Address, OnchainRewardData[]>]> {
    const addressToOnchainRewardDatas = new Map<Address, OnchainRewardData[]>();

    // One pass per chain, not per staking module. A chain can list several modules, and a pass per
    // module would admit every eligible swap once per module and count its fee that many times.
    const chains = [
      ...new Set(this._stakingModules.map((module) => module.chain)),
    ];

    let eligibleUserFeeSwaps: UserFeeSwap[][] = await Promise.all(
      chains.map(async (currentChain) => {
        // parse user and referrer addresses from `defiSwap()` calldata to construct userFee swaps,
        // from this chain's fees only, since eligibility is read against this chain's stake
        const userFeeSwaps = this.parseToUserFeeSwaps(
          userFeeTransfers.filter(
            (transfer) => transfer.token.chain === currentChain,
          ),
        );

        // fetch the existing client from the TokenTransferHistory
        const currentChainTransferHistory = this._tokenTransferHistories.find(
          (tokenHistory) => tokenHistory.token.chain === currentChain,
        );
        const client = currentChainTransferHistory!.client;

        const currentChainTanIssuanceHistory = this._tanIssuanceHistories.find(
          (issuanceHistory) => issuanceHistory.chain === currentChain,
        );

        // every account that appears in a swap, as either the wallet or the referrer
        const accountsOfInterest = new Set<Address>();
        userFeeSwaps.map((swap) => {
          accountsOfInterest.add(swap.userAddress);
        });
        accountsOfInterest.delete(zeroAddress);

        const accountToAverageStake = await this.calculateAvgStakedAmountsPerAccount(
          client,
          this._stakingModules.filter((module) => module.chain === currentChain),
          Array.from(accountsOfInterest),
          this._startBlocks[currentChain]!,
          this._endBlocks[currentChain]!,
        );

        return await this.processUserFeeSwaps(
          userFeeSwaps,
          client,
          currentChainTanIssuanceHistory!.address,
          addressToOnchainRewardDatas,
          accountToAverageStake,
        );
      }),
    );

    return [eligibleUserFeeSwaps.flat(), addressToOnchainRewardDatas];
  }

  /**
   * @dev Reads each account's stake history from every staking module on one chain and reduces the
   * combined stake to a duration-weighted average over `[fromBlock, toBlock]`.
   *
   * Each module's history is weighted on its own and the weighted totals are summed before the one
   * division, so an account that moves its stake from one module to another inside the period
   * averages exactly as if it had held the combined amount in a single module.
   *
   * @returns A map of account to its duration-weighted average stake in reward-token units. Accounts
   * that held nothing across the whole period map to `0n`.
   */
  async calculateAvgStakedAmountsPerAccount(
    client: PublicClient,
    stakingModules: StakingModule[],
    accounts: Address[],
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<Map<Address, bigint>> {
    const totals = new Map<Address, { opening: bigint; weighted: bigint }>(
      accounts.map((account) => [account, { opening: 0n, weighted: 0n }]),
    );

    for (const stakingModule of stakingModules) {
      const histories = await this.fetchStakeHistories(
        client,
        stakingModule,
        accounts,
        fromBlock,
        toBlock,
      );
      for (const account of accounts) {
        const { opening, weighted } = this.weightStake(
          histories.get(account) ?? [],
          fromBlock,
          toBlock,
        );
        const total = totals.get(account)!;
        total.opening += opening;
        total.weighted += weighted;
      }
    }

    const totalBlocks = toBlock - fromBlock;
    const accountToAverageStake = new Map<Address, bigint>();
    for (const [account, { opening, weighted }] of totals) {
      // a single-block period has no duration to weight by, so the opening stake is the answer
      accountToAverageStake.set(
        account,
        totalBlocks <= 0n ? opening : weighted / totalBlocks,
      );
    }

    return accountToAverageStake;
  }

  /**
   * @dev Reduces a stake history to the average stake held across `[fromBlock, toBlock]`, weighting
   * each stake level by the number of blocks it was in effect for.
   *
   * A checkpoint at block `k` with value `v` means the account held `v` from block `k` onward, so the
   * opening stake is the newest checkpoint at or before `fromBlock`, and checkpoints after `toBlock`
   * are ignored. Checkpoints sharing a block resolve to the one with the highest `logIndex`.
   */
  durationWeightedStake(
    checkpoints: StakeCheckpoint[],
    fromBlock: bigint,
    toBlock: bigint,
  ): bigint {
    const { opening, weighted } = this.weightStake(
      checkpoints,
      fromBlock,
      toBlock,
    );
    const totalBlocks = toBlock - fromBlock;

    return totalBlocks <= 0n ? opening : weighted / totalBlocks;
  }

  /**
   * @returns The stake in effect at `fromBlock` and the sum of stake times blocks held over
   * `[fromBlock, toBlock]`, the numerator of the duration-weighted average.
   */
  private weightStake(
    checkpoints: StakeCheckpoint[],
    fromBlock: bigint,
    toBlock: bigint,
  ): { opening: bigint; weighted: bigint } {
    const ordered = [...checkpoints].sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? a.logIndex - b.logIndex
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    );

    // stake in effect at the start of the period
    let currentStake = 0n;
    for (const checkpoint of ordered) {
      if (checkpoint.blockNumber > fromBlock) break;
      currentStake = checkpoint.stake;
    }
    const opening = currentStake;

    let weighted = 0n;
    let cursor = fromBlock;
    for (const checkpoint of ordered) {
      if (checkpoint.blockNumber <= fromBlock) continue;
      if (checkpoint.blockNumber > toBlock) break;

      weighted += currentStake * (checkpoint.blockNumber - cursor);
      currentStake = checkpoint.stake;
      cursor = checkpoint.blockNumber;
    }
    if (toBlock > cursor) weighted += currentStake * (toBlock - cursor);

    return { opening, weighted };
  }

  /**
   * @dev Reads the stake history of each of `accounts` on one staking module, covering at least
   * `[fromBlock, toBlock]`, in reward-token units.
   *
   * A failed read must not be reported as "no stake". That would silently drop the account's reward
   * cap to zero and pay it nothing, so every read error propagates and aborts the period.
   */
  async fetchStakeHistories(
    client: PublicClient,
    stakingModule: StakingModule,
    accounts: Address[],
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<Map<Address, StakeCheckpoint[]>> {
    const rewardDecimals = telTokenFor(stakingModule.chain).decimals;
    const toRewardUnits = (stake: bigint) =>
      scaleDecimals(stake, stakingModule.decimals, rewardDecimals);

    if (stakingModule.kind === "sTEL") {
      const logs = await getLogsInChunks(
        client,
        { address: stakingModule.address, topics: [TRANSFER_TOPIC] },
        stakingModule.deployBlock,
        toBlock,
        { chunkSize: 500_000n },
      );

      return this.balanceHistoriesFromTransfers(logs, accounts, toRewardUnits);
    }

    return await this.fetchLegacyStakeHistories(
      client,
      stakingModule,
      accounts,
      fromBlock,
      toBlock,
      toRewardUnits,
    );
  }

  /**
   * @dev Rebuilds each account's token balance from the token's complete `Transfer` log, which must
   * start at the token's deployment so that every balance starts from zero.
   *
   * A mint has `from` zero and a burn has `to` zero, so staking, withdrawing and plain transfers all
   * move the balance the same way. Logs are applied in `(blockNumber, logIndex)` order.
   */
  balanceHistoriesFromTransfers(
    logs: RawLog[],
    accounts: Address[],
    toRewardUnits: (amount: bigint) => bigint = (amount) => amount,
  ): Map<Address, StakeCheckpoint[]> {
    const tracked = new Set(accounts);
    const balances = new Map<Address, bigint>();
    const histories = new Map<Address, StakeCheckpoint[]>(
      accounts.map((account) => [account, []]),
    );

    const ordered = [...logs].sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? a.logIndex - b.logIndex
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    );
    for (const log of ordered) {
      if (log.topics[0] !== TRANSFER_TOPIC || log.topics.length < 3) continue;
      const from = getAddress(`0x${log.topics[1]!.slice(26)}`);
      const to = getAddress(`0x${log.topics[2]!.slice(26)}`);
      const value = BigInt(log.data);

      for (const [account, delta] of [
        [from, -value],
        [to, value],
      ] as const) {
        if (!tracked.has(account)) continue;
        const balance = (balances.get(account) ?? 0n) + delta;
        balances.set(account, balance);
        histories.get(account)!.push({
          blockNumber: log.blockNumber,
          logIndex: log.logIndex,
          stake: toRewardUnits(balance),
        });
      }
    }

    return histories;
  }

  /**
   * @dev Reads V2 stake: `stakedByAt` at `fromBlock` gives the stake the period opens with, and each
   * `StakeChanged` event after it gives the account's new stake from that block on.
   *
   * `stakedByAt(account, block)` returns the stake as of the end of `block`, so it already reflects
   * every event in `fromBlock` itself and the event scan starts one block later.
   */
  async fetchLegacyStakeHistories(
    client: PublicClient,
    stakingModule: StakingModule,
    accounts: Address[],
    fromBlock: bigint,
    toBlock: bigint,
    toRewardUnits: (amount: bigint) => bigint,
  ): Promise<Map<Address, StakeCheckpoint[]>> {
    const openings = await Promise.all(
      accounts.map((account) =>
        client.readContract({
          address: stakingModule.address,
          abi: LegacyStakingModuleAbi,
          functionName: "stakedByAt",
          args: [account, fromBlock],
        }),
      ),
    );

    const histories = new Map<Address, StakeCheckpoint[]>(
      accounts.map((account, i) => [
        account,
        [
          {
            blockNumber: fromBlock,
            logIndex: -1,
            stake: toRewardUnits(openings[i]!),
          },
        ],
      ]),
    );

    const logs = await getLogsInChunks(
      client,
      { address: stakingModule.address, topics: [STAKE_CHANGED_TOPIC] },
      fromBlock + 1n,
      toBlock,
      { chunkSize: 500_000n },
    );
    for (const log of logs) {
      const account = getAddress(`0x${log.topics[1]!.slice(26)}`);
      const history = histories.get(account);
      if (history === undefined) continue;

      const [, newStake] = decodeAbiParameters(
        [{ type: "uint256" }, { type: "uint256" }],
        log.data,
      );
      history.push({
        blockNumber: log.blockNumber,
        logIndex: log.logIndex,
        stake: toRewardUnits(newStake),
      });
    }

    return histories;
  }

  /**
   * @dev Processes an array of `UserFeeSwaps` by fetching onchain stake and previous cumulative rewards, filtering out unstaked users,
   * and updating the map of user addresses to their `OnchainRewardData`s while handling multichain context
   * as well as potential collisions across iterations between `user` addresses
   */
  private async processUserFeeSwaps(
    userFeeSwaps: UserFeeSwap[],
    client: PublicClient,
    tanIssuanceHistory: Address,
    addressToOnchainRewardDatas: Map<Address, OnchainRewardData[]>,
    accountToAverageStake: Map<Address, bigint>,
  ): Promise<UserFeeSwap[]> {
    const eligibleFeeSwaps: UserFeeSwap[] = [];
    // fetch onchain data for each fee swap to filter out unstaked users and set reward data
    await Promise.all(
      userFeeSwaps.map(async (userFeeSwap) => {
        // TEL token allows 0 transfer amounts and an empty `referrer` address in calldata is encoded as `address(0x0)`
        // skip these cases as they are not relevant for issuance rewards
        if (
          userFeeSwap.userFee === 0n ||
          userFeeSwap.userAddress === zeroAddress
        )
          return;

        // `processAddress` populates `addressToOnchainRewardDatas` with fetched stake, prev rewards
        const userEligible = await this.processAddress(
          userFeeSwap.userAddress,
          client,
          tanIssuanceHistory,
          addressToOnchainRewardDatas,
          accountToAverageStake,
        );
        // if `userFeeSwap` user is eligible for rewards, ie staked, push to return array
        if (userEligible) eligibleFeeSwaps.push(userFeeSwap);
      }),
    );

    return eligibleFeeSwaps;
  }

  /**
   * @returns True if the `UserFeeSwap` user is eligible for rewards and was successfully processed; else false
   * @dev An account is eligible when it held stake at some point during the period, which is exactly
   * when its duration-weighted average stake is nonzero. That average is already known for every
   * account of interest, so the only remaining read is the account's prior cumulative rewards.
   */
  private async processAddress(
    address: Address,
    client: PublicClient,
    tanIssuanceHistory: Address,
    addressToOnchainRewardDatas: Map<Address, OnchainRewardData[]>,
    accountToAverageStake: Map<Address, bigint>,
  ): Promise<boolean> {
    // check if the top level map already contains the user address, ie from another swap iteration or different chain
    const chainId = client.chain!.id as ChainId;
    if (
      this.onchainDataAlreadyFetched(
        address,
        chainId,
        addressToOnchainRewardDatas,
      )
    ) {
      // return true if the address's data has already been fetched,
      // because this function is being invoked for a `UserFeeSwap` which should be processed
      return true;
    }

    const averageStake = accountToAverageStake.get(address) ?? 0n;
    // ignore addresses that are not staked; they are not eligible so their cumulative rewards are irrelevant
    if (averageStake === 0n) return false;

    // query `TANIssuanceHistory` one block before the period ends so that re-running a settled period
    // returns this period's pre-settlement value rather than the next period's
    const currentChainEndBlock = this._endBlocks[chainId]! - 1n;
    const prevCumulativeRewards = await this.fetchCumulativeRewardsAtBlock(
      client,
      address,
      currentChainEndBlock,
      tanIssuanceHistory,
    );
    addressToOnchainRewardDatas.set(address, [
      {
        chain: chainId,
        userStake: averageStake,
        prevCumulativeRewards: prevCumulativeRewards,
      },
    ]);

    // address is eligible (ie staked) and has been processed (ie added to `addressToOnchainRewardDatas`)
    return true;
  }

  /**
   * @dev Checks whether onchain data, ie stake and cumulative rewards, has already been fetched for given `address`
   */
  private onchainDataAlreadyFetched(
    address: Address,
    chainId: ChainId,
    addressToOnchainRewardDatas: Map<Address, OnchainRewardData[]>,
  ): boolean {
    // if the key is not present, stake and cumulative rewards definitely have not yet been fetched
    if (!addressToOnchainRewardDatas.has(address)) return false;

    // check whether `addressToOnchainRewardDatas` already has an entry for the current chain
    const chainDatas = addressToOnchainRewardDatas.get(address);
    return (
      chainDatas!.some((chainData) => chainData.chain === chainId) ?? false
    );
  }

  /**
   * @returns Two `UserFeeSwap`s per `tokenTransfer`, one for each the `wallet` and `referrer` within calldata
   * This duplication abstracts wallets and referrers to users so that `UserFeeSwap`s can be processed agnostically
   */
  private parseToUserFeeSwaps(
    tokenTransfers: TokenTransferWithCalldata[],
  ): UserFeeSwap[] {
    const defiSwapSelector = "0x9a249c41";

    return tokenTransfers
      .filter((transfer) => {
        // include only transactions where `transfer.calldata[0:4] == AmirX.defiSwap.selector`
        return transfer.calldata.startsWith(defiSwapSelector);
      })
      .map((transfer) => {
        const { args } = decodeFunctionData({
          abi: AmirXAbi,
          data: transfer.calldata,
        });
        const defiSwap = args[1] as { referrer: `0x${string}` };

        // Fees are compared directly against rewards by the rebate cap, so carry them in reward-token
        // units. The fee token can differ from the reward token, with different decimals, while AmirX
        // collects a token other than the one rewards settle in.
        const userFee = scaleDecimals(
          transfer.amount,
          transfer.token.decimals,
          telTokenFor(transfer.token.chain).decimals,
        );

        // return populated UserFeeSwaps
        return [
          {
            txHash: transfer.txHash,
            userAddress: args[0]!,
            userFee,
            isRefereeSwap: false,
          },
          {
            txHash: transfer.txHash,
            userAddress: defiSwap.referrer,
            userFee,
            isRefereeSwap: true,
          },
        ];
      })
      .flat();
  }

  private updateStakerFeeTotals(
    stakerFeeTotalsMap: Map<Address, UserMetadata>,
    stakerMap: Map<Address, OnchainRewardData[]>,
    address: Address,
    amount: bigint,
    isRefereeSwap: boolean,
  ) {
    // skip zero address & nonstakers; handled earlier in execution but reiterates `UserFeeSwap` values can be 0
    if (address === zeroAddress || !stakerMap.has(address)) return;

    // get existing map entry if it exists, else initialize a new default one
    const feeTotals = stakerFeeTotalsMap.get(address) || {
      fees: 0n,
      refereeFees: 0n,
    };
    // update relevant member based on `isRefereeSwap`
    if (isRefereeSwap) {
      feeTotals.refereeFees += amount;
    } else {
      feeTotals.fees += amount;
    }

    // overwrite map entry with the incremented value
    stakerFeeTotalsMap.set(address, feeTotals);
  }

  async fetchCumulativeRewardsAtBlock(
    client: PublicClient,
    userAddress: Address,
    endBlock: bigint,
    tanIssuanceHistory: Address,
  ): Promise<bigint> {
    // A failed read must not be reported as zero prior rewards. That would lift the account's reward
    // cap to its full stake and overpay it, so let the error abort the period instead.
    return await client.readContract({
      address: tanIssuanceHistory,
      abi: TanIssuanceHistoryAbi,
      functionName: "cumulativeRewardsAtBlock",
      args: [userAddress, endBlock],
    });
  }

  /**
   * @returns A map of developer addresses to the amount of incentives they should receive
   */
  async calculate(): Promise<Map<Address, UserRewardEntry>> {
    return await this.calculateRewardsPerStaker();
  }
}
