import {
  Address,
  decodeFunctionData,
  getAddress,
  Hex,
  pad,
  PublicClient,
  toEventSelector,
} from "viem";
import { AmirXAbi } from "../abi/abi";
import { getLogsInChunks } from "./chunkedLogs";

/** The `AmirX.defiSwap` selector, the only call whose fees count towards TAN issuance. */
export const DEFI_SWAP_SELECTOR = "0x9a249c41";

/**
 * Polygon's native token contract. Every native POL value transfer, including one made from inside a
 * contract call, emits a `LogTransfer` from this address, which is how a fee paid in native POL shows
 * up in the logs.
 */
export const POLYGON_NATIVE_TOKEN: Address =
  "0x0000000000000000000000000000000000001010";

const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)");
const LOG_TRANSFER_TOPIC = toEventSelector(
  "LogTransfer(address,address,address,uint256,uint256,uint256,uint256,uint256)",
);

/** One token transfer into an AmirX address. */
export type AmirXDeposit = {
  /** The token contract, or `POLYGON_NATIVE_TOKEN` for native POL. */
  token: Address;
  from: Address;
  to: Address;
  amount: bigint;
  logIndex: number;
};

/** An executor-sent `defiSwap` and every token it delivered into AmirX. */
export type FeeSwap = {
  txHash: Hex;
  blockNumber: bigint;
  wallet: Address;
  referrer: Address;
  deposits: AmirXDeposit[];
};

/**
 * Lists every `defiSwap` an executor sent to AmirX in `[fromBlock, toBlock]`, with every token that
 * arrived in AmirX during it, whatever the token.
 *
 * This is the full set of fee-paying swaps the calculator is meant to account for, independent of
 * which tokens the calculator counts. The census reads every ERC20 `Transfer` and native POL
 * `LogTransfer` into each AmirX address, so a fee paid in a token outside `config.feeTokens` is still
 * seen. Deposits of zero are dropped, since they carry no fee.
 */
export async function fetchExecutorFeeSwaps(
  client: PublicClient,
  amirXs: Address[],
  executors: Set<Address>,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<FeeSwap[]> {
  const byTx = new Map<Hex, { blockNumber: bigint; deposits: AmirXDeposit[] }>();
  const record = (txHash: Hex, blockNumber: bigint, deposit: AmirXDeposit) => {
    if (deposit.amount === 0n) return;
    const entry = byTx.get(txHash) ?? { blockNumber, deposits: [] };
    entry.deposits.push(deposit);
    byTx.set(txHash, entry);
  };

  for (const amirX of amirXs) {
    const [erc20Logs, nativeLogs] = await Promise.all([
      getLogsInChunks(
        client,
        { topics: [TRANSFER_TOPIC, null, pad(amirX)] },
        fromBlock,
        toBlock,
      ),
      getLogsInChunks(
        client,
        {
          address: POLYGON_NATIVE_TOKEN,
          topics: [LOG_TRANSFER_TOPIC, null, null, pad(amirX)],
        },
        fromBlock,
        toBlock,
        { chunkSize: 100_000n },
      ),
    ]);

    for (const log of erc20Logs) {
      // ERC721 transfers share the topic but index the token id, leaving no data word
      if (log.topics.length !== 3 || log.data.length < 66) continue;
      // native POL is read from `LogTransfer` alone
      if (getAddress(log.address) === POLYGON_NATIVE_TOKEN) continue;
      record(log.transactionHash, log.blockNumber, {
        token: getAddress(log.address),
        from: getAddress(`0x${log.topics[1]!.slice(26)}`),
        to: amirX,
        amount: BigInt(log.data.slice(0, 66)),
        logIndex: log.logIndex,
      });
    }
    for (const log of nativeLogs) {
      record(log.transactionHash, log.blockNumber, {
        token: POLYGON_NATIVE_TOKEN,
        from: getAddress(`0x${log.topics[2]!.slice(26)}`),
        to: amirX,
        amount: BigInt(log.data.slice(0, 66)),
        logIndex: log.logIndex,
      });
    }
  }

  const hashes = [...byTx.keys()];
  const swaps: FeeSwap[] = [];
  let next = 0;
  const worker = async () => {
    while (next < hashes.length) {
      const txHash = hashes[next++]!;
      const tx = await client.getTransaction({ hash: txHash });
      if (!executors.has(getAddress(tx.from))) continue;
      if (!tx.input.startsWith(DEFI_SWAP_SELECTOR)) continue;

      const { args } = decodeFunctionData({ abi: AmirXAbi, data: tx.input });
      const defi = args[1] as { referrer: Address };
      const entry = byTx.get(txHash)!;
      swaps.push({
        txHash,
        blockNumber: entry.blockNumber,
        wallet: getAddress(args[0] as Address),
        referrer: getAddress(defi.referrer),
        deposits: entry.deposits.sort((a, b) => a.logIndex - b.logIndex),
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(12, hashes.length) }, worker));

  return swaps.sort((a, b) =>
    a.blockNumber === b.blockNumber
      ? a.txHash.localeCompare(b.txHash)
      : a.blockNumber < b.blockNumber
        ? -1
        : 1,
  );
}

/**
 * Splits fee swaps by how their fee reaches the calculator.
 *
 * - `counted`: some TEL fee token arrived, either paid directly or bought back from the fee, and the
 *   fee-token histories count it.
 * - `unconverted`: only tokens outside `feeTokens` arrived, so no TEL was ever received for the fee.
 *   These need a TEL valuation to count.
 */
export function classifyFeeSwaps(
  swaps: FeeSwap[],
  feeTokens: Address[],
): { counted: FeeSwap[]; unconverted: FeeSwap[] } {
  const tel = new Set(feeTokens.map((token) => getAddress(token)));
  const counted: FeeSwap[] = [];
  const unconverted: FeeSwap[] = [];
  for (const swap of swaps) {
    if (swap.deposits.some((deposit) => tel.has(deposit.token))) {
      counted.push(swap);
    } else {
      unconverted.push(swap);
    }
  }

  return { counted, unconverted };
}
