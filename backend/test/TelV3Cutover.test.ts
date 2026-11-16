import {
  Address,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  Hex,
  pad,
  PublicClient,
  toEventSelector,
  toHex,
} from "viem";
import { ChainId, config, feeTokensFor, telTokenFor, Token } from "../config";
import {
  StakeCheckpoint,
  StakerIncentivesCalculator,
} from "../calculators/StakerIncentivesCalculator";
import { StakingModule } from "../data/stakingModules";
import { TanIssuanceHistoryAbi, StakingModuleAbi } from "../abi/abi";
import LegacyStakingModuleAbi from "../abi/LegacyStakingModuleAbi";
import AmirXAbi from "../abi/AmirXAbi";
import { mockDefiSwap } from "../helpers";
import {
  FeeTransferSource,
  TokenTransfer,
} from "../datasources/TokenTransferHistory";
import {
  AmirXDeposit,
  classifyFeeSwaps,
  FeeSwap,
} from "../datasources/AmirXFeeCensus";
import {
  assertFeeCoverage,
  NonTelFeeHistory,
  NonTelFeeValuation,
  NonTelFeeValuationFile,
} from "../datasources/NonTelFeeValuations";
import { getLogsInChunks } from "../datasources/chunkedLogs";

/**
 * The TEL V3 cutover moved fees from legacy TEL to TelcoinV3 and stake from the V2 StakingModule to
 * sTEL partway through a period, while fees paid in other tokens stopped being bought back. These
 * tests pin how the calculator counts each of those.
 */

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const STAKE_CHANGED = toEventSelector("StakeChanged(address,uint256,uint256)");
const DELEGATE_VOTES_CHANGED = toEventSelector(
  "DelegateVotesChanged(address,uint256,uint256)",
);

const STEL: Address = getAddress("0x0000000000000000000000000000000000005e71");
const V2_MODULE: Address = getAddress("0x00000000000000000000000000000000000000a2");
const HISTORY: Address = getAddress("0x00000000000000000000000000000000000071a5");
const AMIRX: Address = getAddress("0x000000000000000000000000000000000000a313");
const EXECUTOR: Address = getAddress("0x00000000000000000000000000000000000e7ec0");
const USDC: Address = getAddress("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359");

const alice = getAddress("0x1111111111111111111111111111111111111111");
const bob = getAddress("0x2222222222222222222222222222222222222222");
const carol = getAddress("0x3333333333333333333333333333333333333333");
const referrer = getAddress("0x4444444444444444444444444444444444444444");

const [telV2, telV3] = feeTokensFor(ChainId.Polygon) as [Token, Token];
const rewardToken = telTokenFor(ChainId.Polygon);
const TEL = 10n ** 18n;

const stelModule: StakingModule = {
  chain: ChainId.Polygon,
  address: STEL,
  abi: StakingModuleAbi,
  kind: "sTEL",
  decimals: 18n,
  deployBlock: 0n,
};
const legacyModule: StakingModule = {
  chain: ChainId.Polygon,
  address: V2_MODULE,
  abi: LegacyStakingModuleAbi,
  kind: "legacy",
  decimals: 2n,
  deployBlock: 0n,
};

type FakeLog = {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  logIndex: number;
  transactionHash?: Hex;
};

function transferLog(
  from: Address,
  to: Address,
  value: bigint,
  blockNumber: bigint,
  logIndex: number,
): FakeLog {
  return {
    address: STEL,
    topics: [TRANSFER, pad(from), pad(to)],
    data: toHex(value, { size: 32 }),
    blockNumber,
    logIndex,
  };
}

function stakeChangedLog(
  account: Address,
  oldStake: bigint,
  newStake: bigint,
  blockNumber: bigint,
  logIndex: number,
): FakeLog {
  return {
    address: V2_MODULE,
    topics: [STAKE_CHANGED, pad(account)],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }],
      [oldStake, newStake],
    ),
    blockNumber,
    logIndex,
  };
}

/**
 * A client that serves `eth_getLogs` from a fixed log set, filtered by address, first topic and block
 * range the way a node would, and `stakedByAt` from a fixed table.
 */
function fakeClient(options: {
  logs?: FakeLog[];
  stakedByAt?: Map<Address, bigint>;
  transactions?: Map<Hex, { from: Address; input: Hex }>;
}): PublicClient {
  return {
    chain: { id: ChainId.Polygon },
    request: async ({ method, params }: { method: string; params: any[] }) => {
      if (method !== "eth_getLogs") throw new Error(`unexpected ${method}`);
      const [filter] = params;
      const from = BigInt(filter.fromBlock);
      const to = BigInt(filter.toBlock);
      return (options.logs ?? [])
        .filter(
          (log) =>
            (!filter.address || getAddress(filter.address) === log.address) &&
            (!filter.topics[0] || filter.topics[0] === log.topics[0]) &&
            log.blockNumber >= from &&
            log.blockNumber <= to,
        )
        .map((log) => ({
          address: log.address,
          topics: log.topics,
          data: log.data,
          blockNumber: toHex(log.blockNumber),
          logIndex: toHex(log.logIndex),
          transactionHash: log.transactionHash ?? pad("0x01"),
        }));
    },
    readContract: async ({ functionName, args }: { functionName: string; args: any[] }) => {
      if (functionName !== "stakedByAt") throw new Error(`unexpected ${functionName}`);
      return options.stakedByAt?.get(args[0]) ?? 0n;
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      const tx = options.transactions?.get(hash);
      if (!tx) throw new Error(`unknown transaction ${hash}`);
      return { hash, ...tx };
    },
  } as unknown as PublicClient;
}

function newCalculator(
  sources: FeeTransferSource[],
  modules: StakingModule[],
  startBlock: bigint,
  endBlock: bigint,
  incentive = 1_000_000n * TEL,
): StakerIncentivesCalculator {
  return new StakerIncentivesCalculator(
    sources,
    modules,
    [{ chain: ChainId.Polygon, address: HISTORY, abi: TanIssuanceHistoryAbi }],
    [{ chain: ChainId.Polygon, address: AMIRX }],
    { executors: [{ address: EXECUTOR }] } as any,
    incentive,
    { [ChainId.Polygon]: startBlock },
    { [ChainId.Polygon]: endBlock },
  );
}

const placeholderSource = (client: PublicClient): FeeTransferSource => ({
  token: rewardToken,
  client,
  transfers: [],
});

describe("stake is the balance an account holds", () => {
  it("leaves stake with a delegator and gives the delegatee none", async () => {
    const logs = [
      // alice stakes 1,000 sTEL, then delegates her votes to bob
      transferLog(
        "0x0000000000000000000000000000000000000000",
        alice,
        1_000n * TEL,
        10n,
        4,
      ),
      {
        address: STEL,
        topics: [DELEGATE_VOTES_CHANGED, pad(bob)],
        data: encodeAbiParameters(
          [{ type: "uint256" }, { type: "uint256" }],
          [0n, 1_000n * TEL],
        ),
        blockNumber: 12n,
        logIndex: 1,
      },
    ];
    const client = fakeClient({ logs });
    const calculator = newCalculator([placeholderSource(client)], [stelModule], 20n, 40n);

    const averages = await calculator.calculateAvgStakedAmountsPerAccount(
      client,
      [stelModule],
      [alice, bob],
      20n,
      40n,
    );

    expect(averages.get(alice)).toBe(1_000n * TEL);
    expect(averages.get(bob)).toBe(0n);
  });

  it("moves stake with an sTEL transfer and drops it on a burn", async () => {
    const zero = "0x0000000000000000000000000000000000000000" as Address;
    const logs = [
      transferLog(zero, alice, 1_000n * TEL, 5n, 0),
      // half way through [0, 100], alice sends 400 to carol and burns 100 to withdraw
      transferLog(alice, carol, 400n * TEL, 50n, 2),
      transferLog(alice, zero, 100n * TEL, 50n, 3),
    ];
    const client = fakeClient({ logs });
    const calculator = newCalculator([placeholderSource(client)], [stelModule], 0n, 100n);

    const histories = await calculator.fetchStakeHistories(
      client,
      stelModule,
      [alice, carol],
      0n,
      100n,
    );

    expect(histories.get(alice)!.map((checkpoint) => checkpoint.stake)).toEqual([
      1_000n * TEL,
      600n * TEL,
      500n * TEL,
    ]);
    expect(histories.get(carol)!.map((checkpoint) => checkpoint.stake)).toEqual([
      400n * TEL,
    ]);
    // alice holds 1,000 from block 5 to 50 and 500 from 50 to 100
    expect(calculator.durationWeightedStake(histories.get(alice)!, 0n, 100n)).toBe(
      (1_000n * TEL * 45n + 500n * TEL * 50n) / 100n,
    );
  });
});

describe("stake changes inside one block resolve in log order", () => {
  it("closes a block on its last checkpoint even when given out of order", () => {
    const calculator = newCalculator(
      [placeholderSource(fakeClient({}))],
      [stelModule],
      0n,
      20n,
    );
    // a stake and a full unstake in block 10; the unstake is the later log
    const checkpoints: StakeCheckpoint[] = [
      { blockNumber: 10n, logIndex: 9, stake: 0n },
      { blockNumber: 10n, logIndex: 3, stake: 5_000n },
    ];

    expect(calculator.durationWeightedStake(checkpoints, 0n, 20n)).toBe(0n);
  });

  it("orders V2 StakeChanged events by log index, not by arrival", async () => {
    const client = fakeClient({
      // served newest first, as a provider is free to
      logs: [
        stakeChangedLog(alice, 50_000n, 0n, 10n, 9),
        stakeChangedLog(alice, 0n, 50_000n, 10n, 3),
      ],
    });
    const calculator = newCalculator([placeholderSource(client)], [legacyModule], 0n, 20n);

    const averages = await calculator.calculateAvgStakedAmountsPerAccount(
      client,
      [legacyModule],
      [alice],
      0n,
      20n,
    );

    expect(averages.get(alice)).toBe(0n);
  });
});

describe("V2 stake counts alongside sTEL", () => {
  it("scales 2-decimal V2 stake into reward-token units", async () => {
    const client = fakeClient({
      // 1,000.00 legacy TEL staked before the period
      stakedByAt: new Map([[alice, 100_000n]]),
    });
    const calculator = newCalculator([placeholderSource(client)], [legacyModule], 0n, 100n);

    const averages = await calculator.calculateAvgStakedAmountsPerAccount(
      client,
      [legacyModule],
      [alice],
      0n,
      100n,
    );

    expect(averages.get(alice)).toBe(1_000n * TEL);
  });

  it("averages a mid-period migration exactly as if the stake never moved", async () => {
    const zero = "0x0000000000000000000000000000000000000000" as Address;
    const client = fakeClient({
      // alice holds 1,000.00 legacy TEL and migrates all of it at block 50; bob was always in sTEL
      stakedByAt: new Map([[alice, 100_000n]]),
      logs: [
        stakeChangedLog(alice, 100_000n, 0n, 50n, 3),
        transferLog(zero, alice, 1_000n * TEL, 50n, 7),
        transferLog(zero, bob, 1_000n * TEL, 1n, 0),
      ],
    });
    const calculator = newCalculator(
      [placeholderSource(client)],
      [stelModule, legacyModule],
      10n,
      100n,
    );

    const averages = await calculator.calculateAvgStakedAmountsPerAccount(
      client,
      [stelModule, legacyModule],
      [alice, bob],
      10n,
      100n,
    );

    expect(averages.get(alice)).toBe(1_000n * TEL);
    expect(averages.get(alice)).toBe(averages.get(bob));
  });

  it("does not count a swap's fee once per staking module", async () => {
    const swap = encodeFunctionData({
      abi: AmirXAbi,
      functionName: "defiSwap",
      args: [alice, { ...mockDefiSwap, referrer }],
    });
    const txHash = pad("0xfee1");
    const client = fakeClient({
      stakedByAt: new Map([[alice, 100_000n]]),
      transactions: new Map([[txHash, { from: EXECUTOR, input: swap }]]),
    });
    const source: FeeTransferSource = {
      token: telV3,
      client,
      transfers: [
        { token: telV3, from: alice, to: AMIRX, amount: 10n * TEL, txHash, blockNumber: 20n },
      ],
    };
    const calculator = newCalculator([source], [stelModule, legacyModule], 10n, 100n);
    jest.spyOn(calculator, "fetchCumulativeRewardsAtBlock").mockResolvedValue(0n);

    const [eligible] = await calculator.fetchOnchainData(
      await calculator.fetchUserFeeTransfers(),
    );

    expect(eligible.filter((s) => s.userAddress === alice)).toHaveLength(1);
  });
});

describe("fees count in every TEL token and at their valuation", () => {
  const swapCalldata = (wallet: Address) =>
    encodeFunctionData({
      abi: AmirXAbi,
      functionName: "defiSwap",
      args: [wallet, { ...mockDefiSwap, referrer }],
    });
  const hashes = [pad("0xa1"), pad("0xa2"), pad("0xa3")] as Hex[];
  const transactions = new Map<Hex, { from: Address; input: Hex }>([
    [hashes[0]!, { from: EXECUTOR, input: swapCalldata(alice) }],
    [hashes[1]!, { from: EXECUTOR, input: swapCalldata(alice) }],
    [hashes[2]!, { from: EXECUTOR, input: swapCalldata(bob) }],
  ]);

  async function rewardsFor(sources: (client: PublicClient) => FeeTransferSource[]) {
    const client = fakeClient({ transactions });
    const calculator = newCalculator(sources(client), [stelModule], 10n, 100n);
    jest
      .spyOn(calculator, "fetchStakeHistories")
      .mockImplementation(async (_client, _module, accounts) =>
        new Map(
          accounts.map((account) => [
            account,
            account === referrer
              ? []
              : [{ blockNumber: 0n, logIndex: 0, stake: 10_000_000n * TEL }],
          ]),
        ),
      );
    jest.spyOn(calculator, "fetchCumulativeRewardsAtBlock").mockResolvedValue(0n);

    const rewards = await calculator.calculateRewardsPerStaker();
    return new Map([...rewards].map(([account, entry]) => [account, entry.reward]));
  }

  const transfer = (token: Token, amount: bigint, txHash: Hex, wallet: Address): TokenTransfer => ({
    token,
    from: wallet,
    to: AMIRX,
    amount,
    txHash,
    blockNumber: 20n,
  });

  it("rewards fees split across legacy TEL and TelcoinV3 the same as the same fees in one token", async () => {
    // alice pays 500 TEL in each token and bob pays 250 TelcoinV3
    const mixed = await rewardsFor((client) => [
      { token: telV2, client, transfers: [transfer(telV2, 50_000n, hashes[0]!, alice)] },
      {
        token: telV3,
        client,
        transfers: [
          transfer(telV3, 500n * TEL, hashes[1]!, alice),
          transfer(telV3, 250n * TEL, hashes[2]!, bob),
        ],
      },
    ]);
    const single = await rewardsFor((client) => [
      {
        token: telV3,
        client,
        transfers: [
          transfer(telV3, 500n * TEL, hashes[0]!, alice),
          transfer(telV3, 500n * TEL, hashes[1]!, alice),
          transfer(telV3, 250n * TEL, hashes[2]!, bob),
        ],
      },
    ]);

    expect(mixed.get(alice)).toBeGreaterThan(0n);
    expect(mixed).toEqual(single);
  });

  it("rewards a valued non-TEL fee the same as a TEL fee of that value", async () => {
    const file = valuationFile([
      valuation(hashes[2]!, bob, USDC, "312500", (250n * TEL).toString()),
    ]);
    const valued = await rewardsFor((client) => [
      {
        token: telV3,
        client,
        transfers: [
          transfer(telV3, 500n * TEL, hashes[0]!, alice),
          transfer(telV3, 500n * TEL, hashes[1]!, alice),
        ],
      },
      new NonTelFeeHistory(rewardToken, client, file, 10n, 100n),
    ]);
    const tel = await rewardsFor((client) => [
      {
        token: telV3,
        client,
        transfers: [
          transfer(telV3, 500n * TEL, hashes[0]!, alice),
          transfer(telV3, 500n * TEL, hashes[1]!, alice),
          transfer(telV3, 250n * TEL, hashes[2]!, bob),
        ],
      },
    ]);

    expect(valued.get(bob)).toBeGreaterThan(0n);
    expect(valued).toEqual(tel);
  });
});

function valuation(
  txHash: Hex,
  wallet: Address,
  token: Address,
  amount: string,
  telValue: string,
): NonTelFeeValuation {
  return {
    txHash,
    blockNumber: "20",
    pricedAtBlock: "19",
    amirX: AMIRX,
    wallet,
    referrer,
    payer: wallet,
    token,
    symbol: "USDC",
    decimals: 6,
    amount,
    usdcValue: amount,
    telValue,
    telPerWholeUsdc: "800.000000",
    sources: [],
  };
}

function valuationFile(valuations: NonTelFeeValuation[]): NonTelFeeValuationFile {
  return {
    period: 51,
    chain: ChainId.Polygon,
    startBlock: "10",
    endBlock: "100",
    rewardToken: { address: rewardToken.address, decimals: Number(rewardToken.decimals) },
    method: "test",
    totals: { swaps: valuations.length, deposits: valuations.length, usdcValue: "0", telValue: "0", byToken: {} },
    valuations,
  };
}

describe("every fee-paying swap is counted exactly once", () => {
  const deposit = (token: Address, amount: bigint): AmirXDeposit => ({
    token,
    from: alice,
    to: AMIRX,
    amount,
    logIndex: 1,
  });
  const swap = (txHash: Hex, deposits: AmirXDeposit[]): FeeSwap => ({
    txHash,
    blockNumber: 20n,
    wallet: alice,
    referrer,
    deposits,
  });
  const feeTokens = [telV2.address, telV3.address];
  const paidInTel = swap(pad("0xb1"), [deposit(telV3.address, 5n * TEL)]);
  const boughtBack = swap(pad("0xb2"), [
    deposit(USDC, 250_000n),
    deposit(telV2.address, 15_000n),
  ]);
  const paidInUsdc = swap(pad("0xb3"), [deposit(USDC, 312_500n)]);

  it("splits swaps by whether any TEL arrived", () => {
    const { counted, unconverted } = classifyFeeSwaps(
      [paidInTel, boughtBack, paidInUsdc],
      feeTokens,
    );
    expect(counted.map((s) => s.txHash)).toEqual([paidInTel.txHash, boughtBack.txHash]);
    expect(unconverted.map((s) => s.txHash)).toEqual([paidInUsdc.txHash]);
  });

  it("accepts a period whose only fees arrived in TEL", () => {
    expect(() => assertFeeCoverage([paidInTel, boughtBack], feeTokens, undefined)).not.toThrow();
  });

  it("refuses a non-TEL fee with no valuation", () => {
    expect(() =>
      assertFeeCoverage([paidInTel, paidInUsdc], feeTokens, undefined),
    ).toThrow(/has no TEL valuation/);
  });

  it("accepts a non-TEL fee whose valuation matches its deposit", () => {
    const file = valuationFile([
      valuation(paidInUsdc.txHash, alice, USDC, "312500", (250n * TEL).toString()),
    ]);
    expect(() => assertFeeCoverage([paidInTel, paidInUsdc], feeTokens, file)).not.toThrow();
  });

  it("refuses a valuation of a swap that already delivered TEL", () => {
    const file = valuationFile([
      valuation(paidInUsdc.txHash, alice, USDC, "312500", "1"),
      valuation(boughtBack.txHash, alice, USDC, "250000", "1"),
    ]);
    expect(() =>
      assertFeeCoverage([boughtBack, paidInUsdc], feeTokens, file),
    ).toThrow(/would count twice/);
  });

  it("refuses a valuation whose deposit differs from the chain", () => {
    const file = valuationFile([valuation(paidInUsdc.txHash, alice, USDC, "1", "1")]);
    expect(() => assertFeeCoverage([paidInUsdc], feeTokens, file)).toThrow(
      /but its valuation covers/,
    );
  });

  it("refuses a valuation of a swap that is not in the period", () => {
    const file = valuationFile([
      valuation(paidInUsdc.txHash, alice, USDC, "312500", "1"),
      valuation(pad("0xdead"), alice, USDC, "1", "1"),
    ]);
    expect(() => assertFeeCoverage([paidInUsdc], feeTokens, file)).toThrow(
      /not an executor defiSwap/,
    );
  });

  it("refuses a valuation file built for another block range", () => {
    const file = valuationFile([]);
    expect(
      () => new NonTelFeeHistory(rewardToken, fakeClient({}), file, 10n, 101n),
    ).toThrow(/Regenerate it/);
  });
});

describe("getLogsInChunks", () => {
  it("halves a range the provider refuses and returns every log in chain order", async () => {
    const logs = Array.from({ length: 40 }, (_, i) =>
      transferLog(alice, bob, BigInt(i), BigInt(100 + ((i * 7) % 40)), i % 3),
    );
    const served = fakeClient({ logs });
    const limited = {
      ...served,
      request: async (args: any) => {
        const [filter] = args.params;
        if (BigInt(filter.toBlock) - BigInt(filter.fromBlock) > 8n) {
          throw new Error("block range too large");
        }
        return (served as any).request(args);
      },
    } as unknown as PublicClient;

    const result = await getLogsInChunks(
      limited,
      { address: STEL, topics: [TRANSFER] },
      100n,
      139n,
      { chunkSize: 40n },
    );

    expect(result).toHaveLength(40);
    for (let i = 1; i < result.length; i++) {
      const [a, b] = [result[i - 1]!, result[i]!];
      expect(
        a.blockNumber < b.blockNumber ||
          (a.blockNumber === b.blockNumber && a.logIndex < b.logIndex),
      ).toBe(true);
    }
  });
});

// the incentive and fee-token configuration these tests lean on
test("Polygon counts fees in both TEL tokens", () => {
  expect(telV2.decimals).toBe(2n);
  expect(telV3.address).toBe(config.telToken[ChainId.Polygon].address);
});
