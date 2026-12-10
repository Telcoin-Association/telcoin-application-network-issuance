import { existsSync, readFileSync } from "fs";
import { Address, getAddress, Hex, PublicClient } from "viem";
import { ChainId, Token } from "../config";
import { DeepReadonly } from "../helpers";
import { FeeSwap, classifyFeeSwaps } from "./AmirXFeeCensus";
import { FeeTransferSource, TokenTransfer } from "./TokenTransferHistory";

/** One fee paid in a non-TEL token, with the TEL it was worth at the block before its swap. */
export type NonTelFeeValuation = {
  txHash: Hex;
  blockNumber: string;
  pricedAtBlock: string;
  amirX: Address;
  wallet: Address;
  referrer: Address;
  payer: Address;
  token: Address;
  symbol: string;
  decimals: number;
  amount: string;
  usdcValue: string;
  telValue: string;
  telPerWholeUsdc: string;
  sources: string[];
};

/** The per-period file `backend/valueNonTelFees.ts` writes and the period run reads. */
export type NonTelFeeValuationFile = {
  period: number;
  chain: ChainId;
  startBlock: string;
  endBlock: string;
  rewardToken: { address: Address; decimals: number };
  method: string;
  totals: {
    swaps: number;
    deposits: number;
    usdcValue: string;
    telValue: string;
    /** Per fee token, keyed by token address. */
    byToken: Record<
      Address,
      { symbol: string; deposits: number; amount: string; telValue: string }
    >;
  };
  valuations: NonTelFeeValuation[];
};

/** Where a period's valuation file lives. */
export function nonTelFeeValuationPath(period: number): string {
  return `./rewards/non_tel_fee_valuations_period_${period}.json`;
}

export function readNonTelFeeValuations(
  filePath: string,
): NonTelFeeValuationFile | undefined {
  if (!existsSync(filePath)) return undefined;

  return JSON.parse(readFileSync(filePath, "utf8")) as NonTelFeeValuationFile;
}

/**
 * Serves a period's valued non-TEL fees to the staker calculator as TEL fee transfers into AmirX.
 *
 * Each valuation becomes one transfer of `telValue` reward-token base units, keyed by the swap's own
 * transaction, so it passes through the calculator's executor and `defiSwap` checks like any other
 * fee and is attributed to the swap's wallet and referrer from its calldata.
 */
export class NonTelFeeHistory implements FeeTransferSource {
  readonly transfers: DeepReadonly<TokenTransfer[]>;

  constructor(
    readonly token: DeepReadonly<Token>,
    readonly client: PublicClient,
    file: NonTelFeeValuationFile,
    startBlock: bigint,
    endBlock: bigint,
  ) {
    if (
      file.chain !== token.chain ||
      BigInt(file.startBlock) !== startBlock ||
      BigInt(file.endBlock) !== endBlock
    ) {
      throw new Error(
        `The non-TEL fee valuation for period ${file.period} covers chain ${file.chain} blocks ` +
          `${file.startBlock}:${file.endBlock}, but this run is chain ${token.chain} blocks ` +
          `${startBlock}:${endBlock}. Regenerate it with backend/valueNonTelFees.ts.`,
      );
    }
    if (
      getAddress(file.rewardToken.address) !== token.address ||
      BigInt(file.rewardToken.decimals) !== token.decimals
    ) {
      throw new Error(
        `The non-TEL fee valuation for period ${file.period} is denominated in ` +
          `${file.rewardToken.address}, not the reward token ${token.address}`,
      );
    }

    this.transfers = file.valuations.map((valuation) => ({
      token: { ...token },
      from: getAddress(valuation.payer),
      to: getAddress(valuation.amirX),
      amount: BigInt(valuation.telValue),
      txHash: valuation.txHash,
      blockNumber: BigInt(valuation.blockNumber),
    }));
  }
}

/**
 * Throws unless every fee-paying swap in the period reaches the calculator exactly once.
 *
 * A swap's fee is counted either through a TEL fee-token transfer into AmirX or, when AmirX received
 * only other tokens for it, through the period's valuation file. The check fails when:
 *
 * - a swap left only non-TEL tokens in AmirX and has no valuation, so its fee would be dropped;
 * - a valuation names a swap that also delivered TEL, so its fee would be counted twice;
 * - a valuation names no executor `defiSwap` in the period, or its deposits differ from what the
 *   chain shows, so the file is stale or was built for other inputs.
 */
export function assertFeeCoverage(
  swaps: FeeSwap[],
  feeTokens: Address[],
  file: NonTelFeeValuationFile | undefined,
): void {
  const { unconverted } = classifyFeeSwaps(swaps, feeTokens);
  const swapsByHash = new Map(swaps.map((swap) => [swap.txHash, swap]));
  const unconvertedHashes = new Set(unconverted.map((swap) => swap.txHash));
  const valuations = file?.valuations ?? [];
  const problems: string[] = [];

  const valuedDeposits = new Map<Hex, NonTelFeeValuation[]>();
  for (const valuation of valuations) {
    const entries = valuedDeposits.get(valuation.txHash) ?? [];
    entries.push(valuation);
    valuedDeposits.set(valuation.txHash, entries);
  }

  for (const swap of unconverted) {
    const valued = valuedDeposits.get(swap.txHash);
    if (valued === undefined) {
      problems.push(`${swap.txHash} paid its fee in a non-TEL token and has no TEL valuation`);
      continue;
    }
    const expected = swap.deposits
      .map((deposit) => `${deposit.token}:${deposit.amount}`)
      .sort();
    const actual = valued
      .map((valuation) => `${getAddress(valuation.token)}:${valuation.amount}`)
      .sort();
    if (expected.join(",") !== actual.join(",")) {
      problems.push(
        `${swap.txHash} delivered ${expected.join(", ")} but its valuation covers ${actual.join(", ")}`,
      );
    }
  }
  for (const txHash of valuedDeposits.keys()) {
    if (unconvertedHashes.has(txHash)) continue;
    problems.push(
      swapsByHash.has(txHash)
        ? `${txHash} is valued but already delivered TEL, so its fee would count twice`
        : `${txHash} is valued but is not an executor defiSwap into AmirX in this period`,
    );
  }

  if (problems.length > 0) {
    const shown = problems.slice(0, 20).join("\n  ");
    throw new Error(
      `Fee coverage check failed for ${problems.length} swap(s):\n  ${shown}` +
        (problems.length > 20 ? `\n  ...and ${problems.length - 20} more` : "") +
        `\nRun backend/valueNonTelFees.ts for this period and commit its output before running it.`,
    );
  }
}
