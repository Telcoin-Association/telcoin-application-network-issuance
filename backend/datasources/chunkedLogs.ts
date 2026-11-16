import { Address, Hex, PublicClient, toHex } from "viem";

/** A raw `eth_getLogs` entry with the fields the backend reads, block and index decoded. */
export type RawLog = {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  logIndex: number;
  transactionHash: Hex;
};

export type LogFilter = {
  /** Emitting contract. Omit to match every contract, which most providers serve over short ranges only. */
  address?: Address;
  /** Positional topic filter; `null` matches anything and an array matches any of its entries. */
  topics: (Hex | Hex[] | null)[];
};

type RpcLog = {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  logIndex: Hex;
  transactionHash: Hex;
};

/**
 * Fetches every log matching `filter` over `[fromBlock, toBlock]`, splitting the range into chunks and
 * fetching them concurrently.
 *
 * Providers cap a single `eth_getLogs` by block span or by result count, and the caps differ with the
 * filter: Alchemy serves an address-filtered query over a wide range but a topic-only query over about
 * 2,000 blocks. Rather than encode each provider's limits, a chunk the provider refuses is halved and
 * retried, down to a single block. A chunk that fails at one block is a real error and is rethrown.
 *
 * @returns The logs in chain order, sorted by `(blockNumber, logIndex)`.
 */
export async function getLogsInChunks(
  client: PublicClient,
  filter: LogFilter,
  fromBlock: bigint,
  toBlock: bigint,
  options: { chunkSize?: bigint; concurrency?: number } = {},
): Promise<RawLog[]> {
  const chunkSize = options.chunkSize ?? 2_000n;
  const concurrency = options.concurrency ?? 8;
  if (fromBlock > toBlock) return [];

  const ranges: Array<[bigint, bigint]> = [];
  for (let start = fromBlock; start <= toBlock; start += chunkSize) {
    const end = start + chunkSize - 1n;
    ranges.push([start, end > toBlock ? toBlock : end]);
  }

  const logs: RawLog[] = [];
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const [start, end] = ranges[next++]!;
      logs.push(...(await fetchRange(client, filter, start, end)));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, ranges.length) }, worker),
  );

  return logs.sort((a, b) =>
    a.blockNumber === b.blockNumber
      ? a.logIndex - b.logIndex
      : a.blockNumber < b.blockNumber
        ? -1
        : 1,
  );
}

async function fetchRange(
  client: PublicClient,
  filter: LogFilter,
  fromBlock: bigint,
  toBlock: bigint,
): Promise<RawLog[]> {
  let raw: RpcLog[];
  try {
    raw = (await client.request({
      method: "eth_getLogs",
      params: [
        {
          ...(filter.address ? { address: filter.address } : {}),
          topics: filter.topics,
          fromBlock: toHex(fromBlock),
          toBlock: toHex(toBlock),
        },
      ],
    } as any)) as RpcLog[];
  } catch (error) {
    if (fromBlock === toBlock) throw error;
    const mid = fromBlock + (toBlock - fromBlock) / 2n;
    return [
      ...(await fetchRange(client, filter, fromBlock, mid)),
      ...(await fetchRange(client, filter, mid + 1n, toBlock)),
    ];
  }

  return raw.map((log) => ({
    address: log.address,
    topics: log.topics,
    data: log.data,
    blockNumber: BigInt(log.blockNumber),
    logIndex: Number(BigInt(log.logIndex)),
    transactionHash: log.transactionHash,
  }));
}
