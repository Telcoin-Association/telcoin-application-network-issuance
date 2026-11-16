import {
  TokenTransferHistory,
  TokenTransferWithCalldata,
} from "../datasources/TokenTransferHistory";
import {
  BaseExecutorRegistry,
  LocalFileExecutorRegistry,
} from "../datasources/ExecutorRegistry";
import { ChainId, config } from "../config";
import { executors } from "../data/executors";
import { amirXs } from "../data/amirXs";
import { stakingModules } from "../data/stakingModules";
import {
  StakeCheckpoint,
  StakerIncentivesCalculator,
} from "../calculators/StakerIncentivesCalculator";
import { StakingModule } from "../data/stakingModules";
import {
  mockToken,
  mockTelTransfers,
  expectedUserFeeTransfers,
  executorTxHashes,
} from "./dummydata/mockTransfers";
import {
  transactionTemplate,
  mockTransferTransactions,
} from "./dummydata/transactionTemplate";
import {
  Address,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  PublicActions,
  PublicClient,
  Transaction,
  zeroAddress,
} from "viem";
import { TanIssuanceHistory } from "../data/tanIssuanceHistories";
import { TanIssuanceHistoryAbi } from "../abi/abi";
import AmirXAbi from "../abi/AmirXAbi";
import {
  mockDefiSwap,
  getRandomBigInt,
  generateMockHex,
  generateRandomReferralRelationships,
} from "../helpers";
import { polygon } from "viem/chains";
import { TransformStreamDefaultController } from "stream/web";
import { entryPoint06Address } from "viem/_types/constants/address";

/**
 * Config
 */

// use arbitrary block with actual pulled transfers from 388 blocks in `mockTransfers.ts`
const arbitraryStartBlock = 66660433n;
const arbitraryEndBlock = 66660821n;

// use prod executor
const executor1 = executors[0].address;

// signals for simplified asserts
const stakerSignal = "0x11111111";
const nonstakerSignal = "0x00000000";

/**
 * A Polygon history for the calculator to bind to. The production book only lists the V3 history once
 * it is deployed, and every onchain read these tests depend on is stubbed, so the address is a
 * placeholder rather than a live contract.
 */
const testTanIssuanceHistories: TanIssuanceHistory[] = [
  {
    chain: ChainId.Polygon,
    address: getAddress("0x00000000000000000000000000000000000071a5"),
    abi: TanIssuanceHistoryAbi,
  },
];

/**
 * Helpers
 */

function generateTestTokenTransfer(
  iterator: number,
  referrer: Address,
  referee: Address,
): TokenTransferWithCalldata {
  const testDefiSwap = {
    ...mockDefiSwap,
    referrer: referrer,
  };
  const calldata: `0x${string}` = encodeFunctionData({
    abi: AmirXAbi,
    functionName: "defiSwap",
    args: [referee, testDefiSwap],
  });

  return {
    token: mockToken,
    from: executor1,
    to: amirXs[0].address,
    amount: BigInt((iterator + 1) * 100), // incremental amounts for simplicity
    txHash: generateMockHex(64, iterator, false), // enumerated pretty tx hash
    blockNumber: getRandomBigInt(1, 300000), // Random block number
    calldata: calldata,
  };
}

function createTestTransfers(
  relationships: Map<Address, Address[]>,
): TokenTransferWithCalldata[] {
  const transfers: TokenTransferWithCalldata[] = [];

  let index = 0;
  for (const [referrer, referees] of relationships.entries()) {
    referees.forEach((referee) => {
      transfers.push(generateTestTokenTransfer(index, referrer, referee));
      index++;
    });
  }
  return transfers;
}

/**
 * Mocks
 */

// mock the TokenTransferHistory with actual data to save on RPC calls to API
jest.mock("../datasources/TokenTransferHistory", () => {
  return {
    TokenTransferHistory: jest.fn().mockImplementation(() => ({
      client: createPublicClient({
        chain: polygon,
        transport: http(config.rpcUrls[polygon.id]),
      }),
      token: mockToken,
      startBlock: arbitraryStartBlock,
      endBlock: arbitraryEndBlock,
      showLogs: false,
      transfers: mockTelTransfers,
      fetchTransfers: jest.fn().mockImplementation(() => mockTelTransfers),
    })),
  };
});

/**
 * Tests
 */

describe("StakerIncentivesCalculator", () => {
  let calculator: StakerIncentivesCalculator;

  // mocked constructor args
  let mockTokenTransferHistorys: jest.Mocked<TokenTransferHistory>[];
  // prod constructor args
  let executorRegistry: LocalFileExecutorRegistry;

  beforeEach(async () => {
    // create mock data for calculator constructor
    const mockTokenTransferHistory = new TokenTransferHistory(
      mockToken,
      arbitraryStartBlock,
      arbitraryEndBlock,
    ) as jest.Mocked<TokenTransferHistory>;
    // sanity check mock TokenTransferHistory pulled the 123 expected transfers from `mockTransers.ts`
    expect((await mockTokenTransferHistory.fetchTransfers()).length).toBe(123);
    mockTokenTransferHistorys = [mockTokenTransferHistory];

    // use prod user and executor registries
    executorRegistry = new LocalFileExecutorRegistry();

    // instantiate calculator
    calculator = new StakerIncentivesCalculator(
      mockTokenTransferHistorys,
      stakingModules,
      testTanIssuanceHistories,
      amirXs,
      executorRegistry,
      1000n,
      { [ChainId.Polygon]: arbitraryStartBlock },
      { [ChainId.Polygon]: arbitraryEndBlock },
    );

    jest
      .spyOn(calculator, "fetchStakeHistories")
      .mockImplementation(
        async (
          client: PublicClient,
          stakingModule: StakingModule,
          accounts: Address[],
        ): Promise<Map<Address, StakeCheckpoint[]>> => {
          const histories = new Map<Address, StakeCheckpoint[]>();
          for (const account of accounts) {
            if (
              !account.toString().startsWith(stakerSignal) &&
              !account.toString().startsWith(nonstakerSignal)
            )
              throw new Error("Invalid test data for fetchStakeHistories");
            // Stakers hold sTEL from before the period, so the duration-weighted average is exactly
            // that amount. Nobody holds V2 stake, and an account that never staked has no history.
            histories.set(
              account,
              account.toString().startsWith(stakerSignal) &&
                stakingModule.kind === "sTEL"
                ? [
                    {
                      blockNumber: arbitraryStartBlock - 1n,
                      logIndex: 0,
                      stake: getRandomBigInt(1, 2 ** 32),
                    },
                  ]
                : [],
            );
          }
          return histories;
        },
      );

    jest
      .spyOn(calculator, "fetchCumulativeRewardsAtBlock")
      .mockImplementation(
        async (
          client: PublicClient,
          address: Address,
          endBlock: bigint,
          tanIssuanceHistory: any,
        ): Promise<bigint> => {
          if (address.toString().startsWith(stakerSignal))
            return Promise.resolve(getRandomBigInt(1, 2 ** 32));
          else if (address.toString().startsWith(nonstakerSignal)) return 0n;
          else
            throw new Error(
              "Invalid test data for fetchCumulativeRewardsAtBlock",
            );
        },
      );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  /**
   * Tests for `fetchUserFeeTransfers()`
   */

  it("should return transfers initiated by executor EOAs", async () => {
    const transfers = await calculator.fetchUserFeeTransfers();
    expect(transfers).toEqual(expectedUserFeeTransfers);
    expect(transfers.length).toBe(15);

    const executorAddrs = executorRegistry.executors.map(
      (executor) => executor.address,
    );

    const executorInitiated = transfers.every((transfer) => {
      const entry = executorTxHashes.find((entry) => {
        return entry.txHash === transfer.txHash;
      });
      const executor = entry!.executor;

      return executorAddrs.includes(getAddress(executor!));
    });
    expect(executorInitiated).toBe(true);
  }, 8_000);

  it("should return an empty array if no transfers match executor transactions", async () => {
    const impossibleExecutorRegistry = new LocalFileExecutorRegistry();
    Object.defineProperty(impossibleExecutorRegistry, "executors", {
      get: jest.fn().mockReturnValue([
        {
          developerName: "Impossible",
          developerAddress: "0x0000000000000000000000000000000000000000",
          address: "0x0000000000000000000000000000000000000000",
        },
      ]),
    });
    // instantiate new calculator with impossible executor
    const impossibleCalculator = new StakerIncentivesCalculator(
      mockTokenTransferHistorys,
      stakingModules,
      testTanIssuanceHistories,
      amirXs,
      impossibleExecutorRegistry,
      1000n,
      { [ChainId.Polygon]: arbitraryStartBlock },
      { [ChainId.Polygon]: arbitraryEndBlock },
    );

    const result = await impossibleCalculator.fetchUserFeeTransfers();
    expect(result).toEqual([]);
  });

  /**
   * Tests for `fetchOnchainData()`
   */

  it("should return UserFeeSwaps where each txHash is represented twice, once for user and once for referrer", async () => {
    const numUsers = 10;
    const referralRelationships = new Map<Address, Address[]>();
    for (let i = 0; i < numUsers; i++) {
      // for simplicity let's say half are stakers and half nonstakers
      const isStaker = i % 2 === 0;
      const referrer = generateMockHex(40, i, isStaker);
      const referee = generateMockHex(40, i + numUsers / 2, isStaker);

      referralRelationships.set(referrer, [referee]);
    }

    const testTransfers: TokenTransferWithCalldata[] = createTestTransfers(
      referralRelationships,
    );

    // half of the users are stakers and half not
    const [userFeeSwaps, _] = await calculator.fetchOnchainData(testTransfers);
    // each txHash with one referee should result in two `UserFeeSwap`s, one for referrer and one for referee
    expect(userFeeSwaps.length).toBe(10);

    // for even numbered addresses (referrers), there should be a duplicate txHash & fee but w/ diff referee addr
    userFeeSwaps.forEach((swap) => {
      const complementarySwap = userFeeSwaps.find(
        (duplicateSwap) =>
          duplicateSwap.txHash === swap.txHash &&
          duplicateSwap.userFee === swap.userFee &&
          BigInt(duplicateSwap.userAddress) !== BigInt(swap.userAddress),
      );
      expect(complementarySwap).toBeDefined();
    });

    // Ensure no duplicates by comparing set size to array length
    const uniqueSwaps = new Set(userFeeSwaps.map((swap) => swap.userAddress));
    expect(uniqueSwaps.size).toEqual(userFeeSwaps.length);
    expect(uniqueSwaps.size).toBe(userFeeSwaps.length);
  }, 8_000);

  it("should only include staked users in OnchainRewardData", async () => {
    const numUsers = 10;
    const referralRelationships = new Map<Address, Address[]>();
    for (let i = 0; i < numUsers; i++) {
      // for simplicity let's say half are stakers and half nonstakers
      const isStaker = i % 2 === 0;
      const referrer = generateMockHex(40, i, isStaker);
      const referee = generateMockHex(40, i + numUsers / 2, isStaker);

      referralRelationships.set(referrer, [referee]);
    }

    const testTransfers: TokenTransferWithCalldata[] = createTestTransfers(
      referralRelationships,
    );

    const [userFeeSwaps, addressToOnchainRewardDatas] =
      await calculator.fetchOnchainData(testTransfers);

    for (const validUserFeeSwap of userFeeSwaps) {
      // tests are structured to generate mock addresses left-padded with "1"s when signaling stakers
      const isStaker = validUserFeeSwap.userAddress.startsWith(stakerSignal);
      expect(isStaker).toBe(true);
    }

    for (const [address, onchainData] of addressToOnchainRewardDatas) {
      // ensure all onchain reward datas are populated with nonzero stake amounts
      const nonzeroStakeAmount = onchainData.every(
        (data) => data.userStake > 0n,
      );
      expect(nonzeroStakeAmount).toBe(true);

      // ensure address keys in returned onchain reward data are all stakers
      const isStaker = address.startsWith(stakerSignal);
      expect(isStaker).toBe(true);
    }
  });

  it("should return correct stake and prevCumulativeReward for each address", async () => {
    const numUsers = 10;
    const users: Address[] = [];
    for (let i = 0; i < numUsers; i++) {
      // for simplicity let's say half are stakers and half nonstakers
      const isStaker = i % 2 === 0;
      const randomUser = generateMockHex(40, i, isStaker);
      users.push(randomUser);
    }

    const referralRelationships = generateRandomReferralRelationships(users);
    const testTransfers: TokenTransferWithCalldata[] = createTestTransfers(
      referralRelationships,
    );

    const [_, addressToOnchainRewardDatas] =
      await calculator.fetchOnchainData(testTransfers);

    // todo: populate a map of address to <stakeAmount, prevRewards> in setup and read it for jest spyOn
    for (const [address, onchainDatas] of addressToOnchainRewardDatas) {
      for (const data of onchainDatas) {
        let isExpectedStake;
        let isExpectedPrevCumulativeRewards;
        if (address.toString().startsWith(stakerSignal)) {
          // if marked as staker, stake and cumulative rewards should be set to nonzero value
          isExpectedStake = data.userStake > 1 && data.userStake <= 2 ** 32;
          isExpectedPrevCumulativeRewards =
            data.prevCumulativeRewards > 1 &&
            data.prevCumulativeRewards <= 2 ** 32;

          expect(isExpectedStake).toBe(true);
          expect(isExpectedPrevCumulativeRewards).toBe(true);
        } else {
          // if marked as nonstaker, both should be 0
          isExpectedStake = data.userStake === 0n;
          isExpectedPrevCumulativeRewards = data.prevCumulativeRewards === 0n;

          expect(isExpectedStake).toBe(false);
          expect(isExpectedPrevCumulativeRewards).toBe(false);
        }
      }
    }
  });

  it("should compute the duration-weighted average stake from a stake history", () => {
    const startBlock = 10n;
    const endBlock = 30n;

    // A checkpoint at block `k` with value `v` means the account held `v` from `k` onward. The
    // opening entry sits before `startBlock` and stands for stake carried into the period.
    const cases: Array<{
      name: string;
      checkpoints: StakeCheckpoint[];
      expectedAverageStakedAmount: bigint;
    }> = [
      {
        name: "even increasing stake",
        checkpoints: [
          { blockNumber: startBlock - 9n, logIndex: 0, stake: 500n },
          { blockNumber: startBlock + 5n, logIndex: 0, stake: 1000n },
          { blockNumber: startBlock + 10n, logIndex: 0, stake: 1500n },
          { blockNumber: startBlock + 15n, logIndex: 0, stake: 2000n },
        ],
        expectedAverageStakedAmount: 1250n,
      },
      {
        name: "uneven increasing stake",
        checkpoints: [
          { blockNumber: startBlock - 9n, logIndex: 0, stake: 800n },
          { blockNumber: startBlock + 3n, logIndex: 0, stake: 1200n },
          { blockNumber: startBlock + 8n, logIndex: 0, stake: 1600n },
          { blockNumber: startBlock + 12n, logIndex: 0, stake: 2000n },
        ],
        expectedAverageStakedAmount: 1540n,
      },
      {
        name: "even decreasing stake",
        checkpoints: [
          { blockNumber: startBlock - 9n, logIndex: 0, stake: 2000n },
          { blockNumber: startBlock + 5n, logIndex: 0, stake: 1500n },
          { blockNumber: startBlock + 10n, logIndex: 0, stake: 1000n },
          { blockNumber: startBlock + 15n, logIndex: 0, stake: 500n },
        ],
        expectedAverageStakedAmount: 1250n,
      },
      {
        name: "uneven decreasing stake",
        checkpoints: [
          { blockNumber: startBlock - 9n, logIndex: 0, stake: 2000n },
          { blockNumber: startBlock + 3n, logIndex: 0, stake: 1600n },
          { blockNumber: startBlock + 8n, logIndex: 0, stake: 1200n },
          { blockNumber: startBlock + 12n, logIndex: 0, stake: 800n },
        ],
        expectedAverageStakedAmount: 1260n,
      },
    ];

    for (const { checkpoints, expectedAverageStakedAmount } of cases) {
      expect(
        calculator.durationWeightedStake(checkpoints, startBlock, endBlock),
      ).toEqual(expectedAverageStakedAmount);
    }
  });

  it("should weight stake held for only part of the period", () => {
    const startBlock = 100n;
    const endBlock = 200n;

    // no history at all: never staked
    expect(calculator.durationWeightedStake([], startBlock, endBlock)).toEqual(
      0n,
    );

    // staked at the halfway point and held to the end
    expect(
      calculator.durationWeightedStake(
        [{ blockNumber: 150n, logIndex: 0, stake: 1000n }],
        startBlock,
        endBlock,
      ),
    ).toEqual(500n);

    // held from before the period and fully unstaked at the halfway point
    expect(
      calculator.durationWeightedStake(
        [
          { blockNumber: 50n, logIndex: 0, stake: 1000n },
          { blockNumber: 150n, logIndex: 0, stake: 0n },
        ],
        startBlock,
        endBlock,
      ),
    ).toEqual(500n);

    // checkpoints after the period are not in scope
    expect(
      calculator.durationWeightedStake(
        [
          { blockNumber: 50n, logIndex: 0, stake: 1000n },
          { blockNumber: 500n, logIndex: 0, stake: 9999n },
        ],
        startBlock,
        endBlock,
      ),
    ).toEqual(1000n);

    // out-of-order input is normalized before weighting
    expect(
      calculator.durationWeightedStake(
        [
          { blockNumber: 150n, logIndex: 0, stake: 0n },
          { blockNumber: 50n, logIndex: 0, stake: 1000n },
        ],
        startBlock,
        endBlock,
      ),
    ).toEqual(500n);
  });

  describe("calculateRewardsPerStaker - fee rebate cap", () => {
    const stakerA = getAddress("0x1111111111111111111111111111111111111111");
    const stakerB = getAddress("0x1111111111111111111111111111111111111112");

    function makeRewardData(
      entries: Array<{
        address: Address;
        userStake: bigint;
        prevCumulativeRewards: bigint;
      }>,
    ): Map<
      Address,
      { chain: ChainId; userStake: bigint; prevCumulativeRewards: bigint }[]
    > {
      const map = new Map<
        Address,
        { chain: ChainId; userStake: bigint; prevCumulativeRewards: bigint }[]
      >();

      for (const entry of entries) {
        map.set(entry.address, [
          {
            chain: ChainId.Polygon,
            userStake: entry.userStake,
            prevCumulativeRewards: entry.prevCumulativeRewards,
          },
        ]);
      }

      return map;
    }

    beforeEach(() => {
      // These cases stub `fetchOnchainData`, so the transfers themselves are unused. One placeholder
      // still stands in for a real fetch, since an empty result means a misconfigured period rather
      // than a quiet one and is rejected before any reward is derived.
      jest
        .spyOn(calculator, "fetchUserFeeTransfers")
        .mockResolvedValue([generateTestTokenTransfer(0, stakerA, stakerB)]);
    });

    it("should not apply the fee rebate cap when uncapped reward is below both stake cap and own fees", async () => {
      /**
       * Setup:
       * - stakerA own fees = 500
       * - stakerA referee fees = 0
       * - stakerB own fees = 1500
       * - totalFees = 2000
       * - total incentive = 1000
       *
       * raw issuance for A = 500 / 2000 * 1000 = 250
       * existing stake cap for A = 1000
       * rebate cap for A = own fees = 500
       *
       * final reward = min(250, 1000, 500) = 250
       */
      const eligibleSwaps = [
        {
          txHash: "0xaaa1" as `0x${string}`,
          userAddress: stakerA,
          userFee: 500n,
          isRefereeSwap: false,
        },
        {
          txHash: "0xbbb1" as `0x${string}`,
          userAddress: stakerB,
          userFee: 1500n,
          isRefereeSwap: false,
        },
      ];

      const addressToRewardDatas = makeRewardData([
        { address: stakerA, userStake: 1000n, prevCumulativeRewards: 0n },
        { address: stakerB, userStake: 1000n, prevCumulativeRewards: 0n },
      ]);

      jest
        .spyOn(calculator, "fetchOnchainData")
        .mockResolvedValue([eligibleSwaps as any, addressToRewardDatas as any]);

      const result = await calculator.calculateRewardsPerStaker();
      const rewardA = result.get(stakerA);

      expect(rewardA).toBeDefined();
      expect(rewardA!.reward).toBe(250n);
      expect(rewardA!.metadata).toEqual({
        uncappedAmount: 250n,
        stakeCapAmount: 1000n,
        fees: 500n,
        refereeFees: 0n,
      });
    });

    it("should apply the existing stake cap before the rebate cap when stake cap is lower", async () => {
      /**
       * Setup:
       * - stakerA own fees = 400
       * - stakerB own fees = 600
       * - totalFees = 1000
       * - raw issuance for A = 400
       * - existing stake cap for A = 250
       * - rebate cap for A = 400
       *
       * final reward = min(400, 250, 400) = 250
       */
      const eligibleSwaps = [
        {
          txHash: "0xaaa2" as `0x${string}`,
          userAddress: stakerA,
          userFee: 400n,
          isRefereeSwap: false,
        },
        {
          txHash: "0xbbb2" as `0x${string}`,
          userAddress: stakerB,
          userFee: 600n,
          isRefereeSwap: false,
        },
      ];

      const addressToRewardDatas = makeRewardData([
        { address: stakerA, userStake: 300n, prevCumulativeRewards: 50n }, // cap = 250
        { address: stakerB, userStake: 1000n, prevCumulativeRewards: 0n },
      ]);

      jest
        .spyOn(calculator, "fetchOnchainData")
        .mockResolvedValue([eligibleSwaps as any, addressToRewardDatas as any]);

      const result = await calculator.calculateRewardsPerStaker();
      const rewardA = result.get(stakerA);

      expect(rewardA).toBeDefined();
      expect(rewardA!.reward).toBe(250n);
      expect(rewardA!.metadata).toEqual({
        uncappedAmount: 400n,
        stakeCapAmount: 250n,
        fees: 400n,
        refereeFees: 0n,
      });
    });

    it("should apply the new fee rebate cap when own fees are lower than both uncapped reward and stake cap", async () => {
      /**
       * Setup:
       * - stakerA own fees = 100
       * - stakerA referee fees = 900
       * - stakerB own fees = 1000
       * - totalFees = 2000
       * - stakerA total eligible fees = 1000
       * - raw issuance for A = 1000 / 2000 * 1000 = 500
       * - existing stake cap for A = 10_000
       * - rebate cap for A = own fees = 100
       *
       * final reward = min(500, 10000, 100) = 100
       */
      const eligibleSwaps = [
        {
          txHash: "0xaaa3" as `0x${string}`,
          userAddress: stakerA,
          userFee: 100n,
          isRefereeSwap: false,
        },
        {
          txHash: "0xaaa4" as `0x${string}`,
          userAddress: stakerA,
          userFee: 900n,
          isRefereeSwap: true,
        },
        {
          txHash: "0xbbb3" as `0x${string}`,
          userAddress: stakerB,
          userFee: 1000n,
          isRefereeSwap: false,
        },
      ];

      const addressToRewardDatas = makeRewardData([
        { address: stakerA, userStake: 10_000n, prevCumulativeRewards: 0n },
        { address: stakerB, userStake: 10_000n, prevCumulativeRewards: 0n },
      ]);

      jest
        .spyOn(calculator, "fetchOnchainData")
        .mockResolvedValue([eligibleSwaps as any, addressToRewardDatas as any]);

      const result = await calculator.calculateRewardsPerStaker();
      const rewardA = result.get(stakerA);

      expect(rewardA).toBeDefined();
      expect(rewardA!.reward).toBe(100n);
      expect(rewardA!.metadata).toEqual({
        uncappedAmount: 500n,
        stakeCapAmount: 10_000n,
        fees: 100n,
        refereeFees: 900n,
      });
    });

    it("should return zero when own fees are zero even if referee fees generate a positive uncapped reward", async () => {
      /**
       * Setup:
       * - stakerA own fees = 0
       * - stakerA referee fees = 500
       * - stakerB own fees = 500
       * - totalFees = 1000
       * - raw issuance for A = 500
       * - existing stake cap for A = large
       * - rebate cap for A = 0
       *
       * final reward = min(500, large, 0) = 0
       */
      const eligibleSwaps = [
        {
          txHash: "0xaaa5" as `0x${string}`,
          userAddress: stakerA,
          userFee: 500n,
          isRefereeSwap: true,
        },
        {
          txHash: "0xbbb4" as `0x${string}`,
          userAddress: stakerB,
          userFee: 500n,
          isRefereeSwap: false,
        },
      ];

      const addressToRewardDatas = makeRewardData([
        { address: stakerA, userStake: 10_000n, prevCumulativeRewards: 0n },
        { address: stakerB, userStake: 10_000n, prevCumulativeRewards: 0n },
      ]);

      jest
        .spyOn(calculator, "fetchOnchainData")
        .mockResolvedValue([eligibleSwaps as any, addressToRewardDatas as any]);

      const result = await calculator.calculateRewardsPerStaker();
      const rewardA = result.get(stakerA);

      expect(rewardA).toBeDefined();
      expect(rewardA!.reward).toBe(0n);
      expect(rewardA!.metadata).toEqual({
        uncappedAmount: 500n,
        stakeCapAmount: 10_000n,
        fees: 0n,
        refereeFees: 500n,
      });
    });

    it("should apply the stake cap when it is lower than the rebate cap and both caps bind", async () => {
      /**
       * Setup:
       * - stakerA own fees = 300
       * - stakerA referee fees = 700
       * - stakerB own fees = 1000
       * - totalFees = 2000
       * - raw issuance for A = 500
       * - existing stake cap for A = 200
       * - rebate cap for A = 300
       *
       * final reward = min(500, 200, 300) = 200
       */
      const eligibleSwaps = [
        {
          txHash: "0xaaa6" as `0x${string}`,
          userAddress: stakerA,
          userFee: 300n,
          isRefereeSwap: false,
        },
        {
          txHash: "0xaaa7" as `0x${string}`,
          userAddress: stakerA,
          userFee: 700n,
          isRefereeSwap: true,
        },
        {
          txHash: "0xbbb5" as `0x${string}`,
          userAddress: stakerB,
          userFee: 1000n,
          isRefereeSwap: false,
        },
      ];

      const addressToRewardDatas = makeRewardData([
        { address: stakerA, userStake: 350n, prevCumulativeRewards: 150n }, // cap = 200
        { address: stakerB, userStake: 10_000n, prevCumulativeRewards: 0n },
      ]);

      jest
        .spyOn(calculator, "fetchOnchainData")
        .mockResolvedValue([eligibleSwaps as any, addressToRewardDatas as any]);

      const result = await calculator.calculateRewardsPerStaker();
      const rewardA = result.get(stakerA);

      expect(rewardA).toBeDefined();
      expect(rewardA!.reward).toBe(200n);
      expect(rewardA!.metadata).toEqual({
        uncappedAmount: 500n,
        stakeCapAmount: 200n,
        fees: 300n,
        refereeFees: 700n,
      });
    });

    it("should apply the rebate cap when it is lower than the stake cap and both caps bind", async () => {
      /**
       * Setup:
       * - stakerA own fees = 150
       * - stakerA referee fees = 850
       * - stakerB own fees = 1000
       * - totalFees = 2000
       * - raw issuance for A = 500
       * - existing stake cap for A = 300
       * - rebate cap for A = 150
       *
       * final reward = min(500, 300, 150) = 150
       */
      const eligibleSwaps = [
        {
          txHash: "0xaaa8" as `0x${string}`,
          userAddress: stakerA,
          userFee: 150n,
          isRefereeSwap: false,
        },
        {
          txHash: "0xaaa9" as `0x${string}`,
          userAddress: stakerA,
          userFee: 850n,
          isRefereeSwap: true,
        },
        {
          txHash: "0xbbb6" as `0x${string}`,
          userAddress: stakerB,
          userFee: 1000n,
          isRefereeSwap: false,
        },
      ];

      const addressToRewardDatas = makeRewardData([
        { address: stakerA, userStake: 350n, prevCumulativeRewards: 50n }, // cap = 300
        { address: stakerB, userStake: 10_000n, prevCumulativeRewards: 0n },
      ]);

      jest
        .spyOn(calculator, "fetchOnchainData")
        .mockResolvedValue([eligibleSwaps as any, addressToRewardDatas as any]);

      const result = await calculator.calculateRewardsPerStaker();
      const rewardA = result.get(stakerA);

      expect(rewardA).toBeDefined();
      expect(rewardA!.reward).toBe(150n);
      expect(rewardA!.metadata).toEqual({
        uncappedAmount: 500n,
        stakeCapAmount: 300n,
        fees: 150n,
        refereeFees: 850n,
      });
    });
  });

  /**
   * The rebate cap compares a reward against the wallet's own fees, so both have to be in one unit even
   * when AmirX collects a 2-decimal token and rewards settle in an 18-decimal one.
   */
  describe("fee and reward tokens with different decimals", () => {
    const payer = getAddress("0x1111111111111111111111111111111111111aaa");
    const referrer = getAddress("0x0000000000000000000000000000000000000bbb");
    // 5,000.00 legacy TEL in 2-decimal base units
    const legacyFee = 500_000n;
    const scaledFee = 5_000n * 10n ** 18n;

    it("scales each fee into reward-token units when parsing swaps", () => {
      const transfer = {
        ...generateTestTokenTransfer(0, referrer, payer),
        amount: legacyFee,
      };
      expect(transfer.token.decimals).toBe(2n);

      const swaps = calculator["parseToUserFeeSwaps"]([transfer]);

      expect(swaps).toHaveLength(2);
      for (const swap of swaps) expect(swap.userFee).toBe(scaledFee);
    });

    it("caps an 18-decimal reward at the wallet's real fees rather than at its 2-decimal base units", async () => {
      // the production incentive: 3,205,128.20 TEL in 18 decimals
      const incentive = 320512820n * 10n ** 16n;
      const v3Calculator = new StakerIncentivesCalculator(
        mockTokenTransferHistorys,
        stakingModules,
        testTanIssuanceHistories,
        amirXs,
        executorRegistry,
        incentive,
        { [ChainId.Polygon]: arbitraryStartBlock },
        { [ChainId.Polygon]: arbitraryEndBlock },
      );

      const transfer = {
        ...generateTestTokenTransfer(0, referrer, payer),
        amount: legacyFee,
      };
      jest
        .spyOn(v3Calculator, "fetchUserFeeTransfers")
        .mockResolvedValue([transfer]);
      // the payer holds 1,000,000 sTEL for the whole period; the referrer never staked
      jest
        .spyOn(v3Calculator, "fetchStakeHistories")
        .mockImplementation(async (_client, stakingModule, accounts) => {
          return new Map(
            accounts.map((account) => [
              account,
              account === payer && stakingModule.kind === "sTEL"
                ? [
                    {
                      blockNumber: arbitraryStartBlock - 1n,
                      logIndex: 0,
                      stake: 1_000_000n * 10n ** 18n,
                    },
                  ]
                : [],
            ]),
          );
        });
      jest
        .spyOn(v3Calculator, "fetchCumulativeRewardsAtBlock")
        .mockResolvedValue(0n);

      const result = await v3Calculator.calculateRewardsPerStaker();
      const entry = result.get(payer);

      // the sole payer earns the whole incentive uncapped, the stake cap is 1,000,000 TEL, and the
      // rebate cap is the 5,000 TEL actually paid, which binds
      expect(entry).toBeDefined();
      expect(entry!.metadata.fees).toBe(scaledFee);
      expect(entry!.reward).toBe(scaledFee);
    });
  });
});
