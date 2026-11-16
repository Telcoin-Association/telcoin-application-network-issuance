import * as dotenv from "dotenv";
import { Observable } from "rxjs";
dotenv.config();

import fs, { existsSync } from "fs";
import path, { join } from "path";
import * as viem from "viem";
import * as cliProgress from "cli-progress";
import { readFile, writeFile } from "fs/promises";
import {
  chainIdForNetwork,
  ChainId,
  config,
  chainsWithPredecessor,
  period0StartBlocks,
  telTokenFor,
} from "./config";
import { Address, getContract, PublicClient, zeroAddress } from "viem";
import { tanIssuanceHistories } from "./data/tanIssuanceHistories";
import { createHash, randomInt } from "crypto";
import * as xlsx from "xlsx";
import { UserRewardEntry } from "calculators/ICalculator";
import { PublicActionsL1 } from "viem/zksync";

export interface Update<T> {
  progress: number;
  data: T;
}

export type DeepReadonly<T> = {
  readonly [K in keyof T]: T[K] extends object ? DeepReadonly<T[K]> : T[K];
};

export function getStartAndEndTimestampsForWeek(week: bigint) {
  const startTimestamp =
    config.weekZeroStartTimestamp + week * config.secondsPerWeek;
  const endTimestamp = startTimestamp + config.secondsPerWeek;
  return { startTimestamp, endTimestamp };
}

/**
 * Ensures data directory exists and creates it if not
 */
export function ensureDataDirectory(directory: string) {
  if (!fs.existsSync(directory)) {
    fs.mkdirSync(directory, { recursive: true });
  }
}

/**
 * Creates data file if it doesn't exist
 */
export function ensureDataFile(dataFilePath: string, defaultData: any) {
  // create file with default empty array
  if (!fs.existsSync(dataFilePath)) {
    fs.writeFileSync(dataFilePath, JSON.stringify(defaultData, null, 2));
    console.log(`Created default file at ${dataFilePath}`);
  }
}

export function jsonParse(s: string) {
  return JSON.parse(s, (key, value) => {
    if (typeof value === "string" && /^\d+n$/.test(value)) {
      return BigInt(value.substr(0, value.length - 1));
    }
    return value;
  });
}

export function jsonStringify(obj: any) {
  return JSON.stringify(obj, (key, value) =>
    typeof value === "bigint" ? value.toString() + "n" : value,
  );
}

export function copyByJson<T>(obj: T): T {
  return jsonParse(jsonStringify(obj));
}

export function getSupportedChain(chainId: string): ChainId {
  const chainIdNumber = parseInt(chainId, 10);

  if (Object.values(ChainId).includes(chainIdNumber)) {
    return chainIdNumber as ChainId;
  }

  throw new Error(`Invalid chainId: ${chainId}`);
}

export function scaleDecimals(
  currentValue: bigint,
  currentDecimals: bigint,
  desiredDecimals: bigint,
) {
  if (currentDecimals === desiredDecimals) {
    return currentValue;
  }
  if (currentDecimals < desiredDecimals) {
    return currentValue * 10n ** (desiredDecimals - currentDecimals);
  }
  return currentValue / 10n ** (currentDecimals - desiredDecimals);
}

export function flatten2DArray<T>(arr: T[][]) {
  return arr.reduce((acc, val) => acc.concat(val), []);
}

export function createRpcClient(chain: ChainId): PublicClient {
  const chainObj = config.chains.find((c) => c.id === chain);
  if (!chainObj) {
    throw new Error(`Unsupported chain: ${chain}`);
  }
  return viem.createPublicClient({
    chain: chainObj,
    transport: viem.http(config.rpcUrls[chain]),
  }) as PublicClient;
}

export function observableToPromise<T>(obs: Observable<Update<T>>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let data: T;
    obs.subscribe({
      next: (update: Update<T>) => {
        data = update.data;
      },
      complete: () => {
        resolve(data);
      },
      error: (error) => {
        reject(error);
      },
    });
  });
}

export function observableToProgressBar<T>(
  obs: Observable<Update<T>>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let data: T;
    const bar = new cliProgress.SingleBar(
      {},
      cliProgress.Presets.shades_classic,
    );
    bar.start(100, 0);
    obs.subscribe({
      next: (update: Update<T>) => {
        bar.update(Math.floor(update.progress * 100 * 100) / 100);
        data = update.data;
      },
      complete: () => {
        bar.stop();
        resolve(data);
      },
      error: (error) => {
        reject(error);
      },
    });
  });
}

export interface NetworkConfig {
  network: string;
  startBlock: bigint;
  endBlock: bigint;
}

export function parseAndSanitizeCLIArgs(
  networkArgs: string[],
): NetworkConfig[] {
  const networkConfigs: NetworkConfig[] = [];

  networkArgs.forEach((arg) => {
    const [network, blockRange] = arg.split("=");
    const networkLowerCase = network.toLowerCase();

    // resolving here rather than matching a name list keeps the accepted spellings identical to the
    // ones every downstream lookup understands, aliases included
    if (chainIdForNetwork(networkLowerCase) === undefined) {
      console.error(
        `Invalid network specified: ${network}. Supported: ${config.chains
          .map((chain) => chain.name.toLowerCase())
          .join(", ")}`,
      );
      process.exit(1);
    }
    if (!blockRange) {
      console.error(
        `Invalid blockRange specified for ${network}: ${blockRange}`,
      );
    }

    let startBlock: bigint | undefined;
    let endBlock: bigint | undefined;
    const [startBlockStr, endBlockStr] = blockRange.split(":");

    if (startBlockStr && !isNaN(Number(startBlockStr))) {
      startBlock = BigInt(startBlockStr);
    } else {
      console.error(
        `Invalid start block specified for ${network}: ${blockRange}`,
      );
      process.exit(1);
    }

    if (endBlockStr && !isNaN(Number(endBlockStr))) {
      endBlock = BigInt(endBlockStr);
    } else {
      console.error(
        `Invalid end block specified for ${network}: ${blockRange}`,
      );
      process.exit(1);
    }

    networkConfigs.push({ network: networkLowerCase, startBlock, endBlock });
  });

  if (networkConfigs.length === 0) {
    console.log(
      "Enter network configurations in the format `network=startBlock:endBlock` and separate multiple networks by space. Eg usage: `yarn start polygon=666000:667000` or `yarn start polygon=666000:667000 mainnet=100000:110000`",
    );

    process.exit(1);
  }

  return networkConfigs;
}

export async function validateStartAndEndBlocks(
  networkConfigs: NetworkConfig[],
) {
  for (const networkConfig of networkConfigs) {
    const chainId = chainIdForNetwork(networkConfig.network);
    if (chainId === undefined) {
      console.error(`Unsupported network: ${networkConfig.network}`);
      process.exit(1);
    }

    const period0StartBlock = period0StartBlocks[chainId];
    if (period0StartBlock === undefined) {
      console.error(
        `No period 0 start block is configured for ${networkConfig.network}. ` +
          `Add one to period0StartBlocks in backend/config.ts.`,
      );
      process.exit(1);
    }

    if (networkConfig.startBlock > networkConfig.endBlock) {
      console.error(
        `${networkConfig.network} startBlock ${networkConfig.startBlock} is after endBlock ${networkConfig.endBlock}`,
      );
      process.exit(1);
    }

    const [lastSettlementBlock, latestBlock] =
      await getLastSettlementBlockAndLatestBlock(chainId);

    // A period continues from the history's last settlement. The period-0 start is only valid for a
    // history that has never settled or been backfilled, since starting there again would re-reward
    // every period already paid.
    const continuesHistory = networkConfig.startBlock === lastSettlementBlock + 1n;
    const startsFresh =
      lastSettlementBlock === 0n &&
      networkConfig.startBlock === period0StartBlock;
    if (!continuesHistory && !startsFresh) {
      console.error(
        `${networkConfig.network} startBlock ${networkConfig.startBlock} must be last settlement block + 1, ` +
          `or the period 0 block on a history that has never settled`,
      );
      console.log(`last settlement block: ${lastSettlementBlock}`);
      process.exit(1);
    }

    // The history refuses to credit anyone until its backfill is sealed, so a period run against an
    // unsealed history produces a distribution that cannot settle. A chain with a predecessor must
    // also carry its history over first, or every carried-over wallet's cap reads as its full stake.
    const sealed = await isBackfillSealed(chainId);
    if (!sealed) {
      console.error(
        chainsWithPredecessor.includes(chainId)
          ? `${networkConfig.network} TANIssuanceHistory has not sealed its backfill. ` +
              `Backfill, verify, and seal before running a period. See docs/TAN_V3_CUTOVER.md.`
          : `${networkConfig.network} TANIssuanceHistory has not sealed its backfill. ` +
              `It has no predecessor to carry over, so seal it before running a period.`,
      );
      process.exit(1);
    }

    // endBlock must be deeper than reorgSafeDepth
    if (networkConfig.endBlock > latestBlock - config.reorgSafeDepth[chainId]) {
      console.error(`${networkConfig.network} endBlock must be reorg safe`);
      process.exit(1);
    }
  }
}

function historyFor(chain: ChainId) {
  const history = tanIssuanceHistories.find((entry) => entry.chain === chain);
  if (!history) {
    throw new Error(
      `No TanIssuanceHistory is configured for chain ${chain}, update backend/data/tanIssuanceHistories.ts`,
    );
  }

  return history;
}

/**
 * Throws unless the chain's `TANIssuanceHistory` settles in the reward token `config.telToken` names.
 *
 * Reward caps subtract the history's cumulative rewards from sTEL stake, so both must be in the same
 * token at the same decimals. A history bound to another token, such as the V2 predecessor's legacy
 * TEL, would make prior rewards vanish from every cap.
 */
export async function assertHistorySettlesInRewardToken(
  chain: ChainId,
): Promise<void> {
  const history = historyFor(chain);
  const historyTel = await createRpcClient(chain).readContract({
    address: history.address,
    abi: history.abi,
    functionName: "tel",
  });

  const expected = telTokenFor(chain).address;
  if (viem.getAddress(historyTel as Address) !== expected) {
    throw new Error(
      `TANIssuanceHistory ${history.address} settles in ${historyTel}, but config.telToken expects ` +
        `${expected} on chain ${chain}`,
    );
  }
}

/** Whether the chain's `TANIssuanceHistory` has closed its backfill path. */
export async function isBackfillSealed(chain: ChainId): Promise<boolean> {
  const history = historyFor(chain);

  return (await createRpcClient(chain).readContract({
    address: history.address,
    abi: history.abi,
    functionName: "backfillSealed",
  })) as boolean;
}

export async function getLastSettlementBlockAndLatestBlock(
  chain: ChainId,
): Promise<[bigint, bigint]> {
  const client = createRpcClient(chain);
  const history = historyFor(chain);

  const lastSettlementBlock = (await client.readContract({
    address: history.address,
    abi: history.abi,
    functionName: "lastSettlementBlock",
  })) as bigint;
  const latestBlock = await client.getBlockNumber();

  return [lastSettlementBlock, latestBlock];
}

export async function getBlockByTimestamp(
  chain: ChainId,
  timestamp: bigint,
): Promise<bigint> {
  // do a binary search to find the block number
  // we should return the block right before the timestamp (or the block with the timestamp)

  const client = createRpcClient(chain);

  let start = 0n;
  let end = await client.getBlockNumber();

  while (true) {
    const mid = (start + end) / 2n;
    const block = await client.getBlock({ blockNumber: mid });

    if (block.timestamp === timestamp) {
      return mid;
    } else if (block.timestamp < timestamp) {
      start = mid + 1n;
    } else {
      end = mid - 1n;
    }

    if (start > end) {
      return end;
    }
  }
}

export async function writeIncentivesToFile(
  stakerIncentives: Map<Address, UserRewardEntry>,
  blockRanges: NetworkConfig[],
  filePath: string,
) {
  // serialize UserRewardEntrys
  const incentivesArray = Array.from(stakerIncentives.entries()).map(
    ([address, userRewardEntry]) => ({
      address,
      reward: userRewardEntry.reward.toString(),
      metadata: {
        uncappedAmount: userRewardEntry.metadata.uncappedAmount!.toString(),
        stakeCapAmount: userRewardEntry.metadata.stakeCapAmount?.toString(),
        fees: userRewardEntry.metadata.fees.toString(),
        refereeFees: userRewardEntry.metadata.refereeFees.toString(),
      },
    }),
  );

  // convert block numbers to string for JSON serialization
  const blockRangesForJson = blockRanges.map(
    ({ network, startBlock, endBlock }) => ({
      network,
      startBlock: startBlock.toString(),
      endBlock: endBlock.toString(),
    }),
  );

  const data = {
    blockRanges: blockRangesForJson,
    stakerIncentives: incentivesArray,
  };
  const json = JSON.stringify(data, null, 2) + "\n";

  try {
    await writeFile(filePath, json, "utf8");
    console.log(`Incentives written to ${filePath}`);
  } catch (err) {
    console.error(`Error writing to file: ${err}`);
  }
}

export function writeIncentivesToExcel(
  stakerIncentives: Map<Address, UserRewardEntry>,
  blockRanges: NetworkConfig[],
  filePath: string,
) {
  // every amount on a reward entry, fees included, is denominated in the run chain's reward token
  const chainId = chainIdForNetwork(blockRanges[0]!.network);
  if (chainId === undefined) {
    throw new Error(`Unsupported network: ${blockRanges[0]!.network}`);
  }
  const decimals = Number(telTokenFor(chainId).decimals);
  const toTel = (amount: bigint) =>
    Number(viem.formatUnits(amount, decimals)).toLocaleString();

  // Process data to include the new column with formatted values
  const data = Array.from(stakerIncentives.entries()).map(
    ([address, userRewardEntry]) => ({
      "Staker Address": address,
      "Reward (ERC20 TEL)": toTel(userRewardEntry.reward),
      "Uncapped Reward (ERC20 TEL)": toTel(
        userRewardEntry.metadata.uncappedAmount ?? 0n,
      ),
      "Stake Cap Amount (ERC20 TEL)": toTel(
        userRewardEntry.metadata.stakeCapAmount ?? 0n,
      ),
      "Staker Fees": toTel(userRewardEntry.metadata.fees),
      "Referee Fees": toTel(userRewardEntry.metadata.refereeFees),
    }),
  );

  const totals = data.reduce(
    (accumulator: any, entry: any) => {
      accumulator.totalRewardERC20 += Number(
        entry["Reward (ERC20 TEL)"].replace(/,/g, ""),
      );
      accumulator.totalUncappedIssuance += Number(
        entry["Uncapped Reward (ERC20 TEL)"].replace(/,/g, ""),
      );
      accumulator.totalStakeCapAmount += Number(
        entry["Stake Cap Amount (ERC20 TEL)"].replace(/,/g, ""),
      );
      accumulator.totalFees += Number(entry["Staker Fees"].replace(/,/g, ""));
      accumulator.totalRefereeFees += Number(
        entry["Referee Fees"].replace(/,/g, ""),
      );
      return accumulator;
    },
    {
      totalRewardERC20: 0,
      totalUncappedIssuance: 0,
      totalStakeCapAmount: 0,
      totalFees: 0,
      totalRefereeFees: 0,
    },
  );

  // Add total row
  data.push({
    "Staker Address": "Total" as `0x${string}`,
    "Reward (ERC20 TEL)": totals.totalRewardERC20.toLocaleString(),
    "Uncapped Reward (ERC20 TEL)":
      totals.totalUncappedIssuance.toLocaleString(),
    "Stake Cap Amount (ERC20 TEL)": totals.totalStakeCapAmount.toLocaleString(),
    "Staker Fees": totals.totalFees.toLocaleString(),
    "Referee Fees": totals.totalRefereeFees.toLocaleString(),
  });

  // Convert processed data to worksheet
  const stakerIncentivesSheet = xlsx.utils.json_to_sheet(data);
  // Adjust column widths for better readability
  const cols = [
    { wch: 20 }, // Staker Address
    { wch: 15 }, // Reward (ERC20 TEL)
    { wch: 20 }, // Uncapped Reward (ERC20 TEL)
    { wch: 20 }, // Stake Cap Amount (ERC20 TEL)
    { wch: 10 }, // Staker Fees
    { wch: 15 }, // Referee Fees
  ];
  stakerIncentivesSheet["!cols"] = cols;

  // Check if file exists and load it, otherwise create a new workbook
  let workbook;
  if (fs.existsSync(filePath)) {
    workbook = xlsx.readFile(filePath);
  } else {
    workbook = xlsx.utils.book_new();
  }

  // Generate sheet name based on block range. Not currently configured for multichain block ranges
  const sheetName = `Blocks ${blockRanges[0].startBlock} - ${blockRanges[0].endBlock}`;

  // Remove existing sheet if it exists
  if (workbook.Sheets[sheetName]) {
    delete workbook.Sheets[sheetName];
    workbook.SheetNames = workbook.SheetNames.filter(
      (name: string) => name !== sheetName,
    );
  }

  // Append new sheet
  xlsx.utils.book_append_sheet(workbook, stakerIncentivesSheet, sheetName);

  // Save workbook
  xlsx.writeFile(workbook, filePath);

  console.log(`Excel file updated/saved as ${filePath}`);
}

export function calculateIncentivesFromVolumeOrSimilar(
  mapping: Map<viem.Address, bigint>,
  totalIncentive: bigint,
) {
  const cappedIncentivesPerAccount = new Map<viem.Address, bigint>();
  const totalVolume = [...mapping.values()].reduce(
    (acc, volume) => acc + volume,
    0n,
  );
  for (const [address, volume] of mapping) {
    // identify address's share of the total incentive using its share of volume
    let addressIncentive = (volume / totalVolume) * totalIncentive;

    cappedIncentivesPerAccount.set(address, addressIncentive);
  }
  return cappedIncentivesPerAccount;
}

export function addMaps(mappings: Map<viem.Address, bigint>[]) {
  const newMap = new Map<viem.Address, bigint>();
  for (const mapping of mappings) {
    for (const [address, volume] of mapping) {
      newMap.set(address, (newMap.get(address) ?? 0n) + volume);
    }
  }
  return newMap;
}

export function unorderedArraysEqual<T>(a: T[], b: T[]) {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((item) => b.includes(item));
}

export function toBigInt(value: any): bigint {
  const type = typeof value;

  if (type === "bigint") {
    return value;
  }

  // Coerce object wrappers and strings to a string representation first
  let strValue = String(value);

  // If the string ends with 'n' (from a wrapper or bad data), remove it
  if (strValue.endsWith("n")) {
    strValue = strValue.slice(0, -1);
  }

  return BigInt(strValue);
}

// Caching Logic for testing/offline runs
export const CACHE_DIR = "backend/rpc_cache";

/**
 * Custom replacer and reviver for JSON serialization to handle BigInts.
 */
export const jsonReplacer = (key: any, value: any) =>
  typeof value === "bigint" ? value.toString() + "n" : value;
export const jsonReviver = (key: any, value: any) =>
  typeof value === "string" && /^\d+n$/.test(value)
    ? BigInt(value.slice(0, -1))
    : value;

/**
 * Generates a unique filename hash based on the RPC call parameters.
 */
export function generateCacheKey(prefix: string, params: object): string {
  const jsonString = JSON.stringify(params, jsonReplacer);
  const hash = createHash("sha256").update(jsonString).digest("hex");
  return `${prefix}-${hash}.json`;
}

/**
 * A wrapper for `client.readContract` that caches the result to a local file.
 */
export async function cachedReadContract(client: PublicClient, params: any) {
  const cacheKey = generateCacheKey("readContract", params);
  const cachePath = join(CACHE_DIR, cacheKey);

  if (existsSync(cachePath)) {
    const data = await readFile(cachePath, "utf-8");
    return JSON.parse(data, jsonReviver);
  }

  const result = await client.readContract(params);
  await writeFile(cachePath, JSON.stringify(result, jsonReplacer, 2), "utf-8");
  return result;
}

/**
 * A wrapper for `client.getLogs` that caches the result to a local file.
 */
export async function cachedGetLogs(client: PublicClient, params: any) {
  const cacheKey = generateCacheKey("getLogs", params);
  const cachePath = join(CACHE_DIR, cacheKey);

  if (existsSync(cachePath)) {
    const data = await readFile(cachePath, "utf-8");
    return JSON.parse(data, jsonReviver);
  }

  const result = await client.getLogs(params);
  await writeFile(cachePath, JSON.stringify(result, jsonReplacer, 2), "utf-8");
  return result;
}

/**
 * test helpers
 */

export function getRandomBigInt(min: number, max: number): bigint {
  if (min > max) {
    throw new Error("min value more than max value");
  }

  const range = max - min;
  const randomValue = randomInt(range + 1); // inclusive of max

  return BigInt(randomValue + min);
}

// can be used to generate random hex types such as `bytes32` or `address`
export function generateMockHex(
  length: number,
  endDigits: number,
  isStaker?: boolean,
) {
  const padDigit = isStaker ? "1" : "0";
  return `0x${endDigits.toString(16).padStart(40, padDigit)}` as `0x${string}`;
}

export function generateRandomReferralRelationships(
  users: Address[],
  isStaker?: boolean,
): Map<Address, Address[]> {
  const referralRelationships = new Map<Address, Address[]>();
  const availableReferees = new Set(users);

  for (const referrer of users) {
    const referees: Address[] = [];
    const numReferees = Math.floor(Math.random() * (users.length / 2));

    for (let i = 0; i < numReferees; i++) {
      if (availableReferees.size === 0) break;

      const refereeArray = Array.from(availableReferees);
      const referee =
        refereeArray[Math.floor(Math.random() * refereeArray.length)];

      if (referrer !== referee) {
        referees.push(referee);
        availableReferees.delete(referee);
      }
    }

    if (referees.length > 0) {
      referralRelationships.set(referrer, referees);
    }
  }

  return referralRelationships;
}

// mock template for the DefiSwap struct
export const mockDefiSwap = {
  defiSafe: zeroAddress, // not used
  aggregator: zeroAddress, // not used
  plugin: zeroAddress, // not used
  feeToken: zeroAddress, // not used
  referrer: zeroAddress, // will be replaced
  referralFee: 0n, // will be replaced in `calculateRewardsPerUser` e2e test
  walletData: "0x" as `0x${string}`, // not used
  swapData: "0x" as `0x${string}`, // not used
};
