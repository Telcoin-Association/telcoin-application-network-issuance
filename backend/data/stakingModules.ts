import { Abi, Address } from "abitype";
import { ChainId } from "../config";
import { getAddress } from "viem";
import { LegacyStakingModuleAbi, StakingModuleAbi } from "../abi/abi";
import {
  isDeployed,
  polygonDeployments,
  sepoliaDeployments,
} from "./addressBooks";

/**
 * A contract whose stake counts towards TAN eligibility and reward caps.
 *
 * A chain can list more than one. The calculator reads each module's per-account stake history,
 * scales it into reward-token units, and sums the modules on a chain into one stake per account, so
 * an account that holds stake in two modules, or moves it between them partway through a period, is
 * measured on its combined stake.
 *
 * - `sTEL`: a V3 `StakingModule`, which is itself the sTEL ERC20. Stake is the account's sTEL balance,
 *   rebuilt from the token's `Transfer` events starting at `deployBlock`. Balance rather than voting
 *   power, so an account that delegates its votes keeps its own stake and the delegatee gains none.
 * - `legacy`: the V2 `StakingModule`. Stake is `stakedByAt` at the period's first block, moved by the
 *   `StakeChanged` events inside the period.
 */
export type StakingModule = {
  chain: ChainId;
  address: Address;
  abi: Abi;
  kind: "sTEL" | "legacy";
  /** Decimals the module denominates stake in. */
  decimals: bigint;
  /** The first block the module has code at. A balance replay starts here. */
  deployBlock: bigint;
};

export const stakingModules: StakingModule[] = [
  {
    // prod Polygon V3 StakingModule proxy, the sTEL ERC20
    chain: ChainId.Polygon,
    address: polygonDeployments.StakingModule,
    abi: StakingModuleAbi as Abi,
    kind: "sTEL" as const,
    decimals: 18n,
    deployBlock: 93_048_895n,
  },
  {
    // prod Polygon V2 StakingModule, which holds legacy 2-decimal TEL. Stakers migrate out of it into
    // sTEL at their own pace, so it keeps counting until every account has moved.
    chain: ChainId.Polygon,
    address: "0x92e43Aec69207755CB1E6A8Dc589aAE630476330" as Address,
    abi: LegacyStakingModuleAbi as Abi,
    kind: "legacy" as const,
    decimals: 2n,
    deployBlock: 0n,
  },
  // V3 StakingModule on Ethereum Sepolia, the rehearsal's sTEL
  ...(isDeployed(sepoliaDeployments.StakingModule)
    ? [
        {
          chain: ChainId.EthSepolia,
          address: sepoliaDeployments.StakingModule,
          abi: StakingModuleAbi as Abi,
          kind: "sTEL" as const,
          decimals: 18n,
          deployBlock: 11_385_231n,
        },
      ]
    : []),
].map((stakingModule) => {
  return {
    ...stakingModule,
    address: getAddress(stakingModule.address),
  };
});
