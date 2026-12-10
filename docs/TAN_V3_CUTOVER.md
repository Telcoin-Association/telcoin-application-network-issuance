# TAN issuance: Tel V3 cutover runbook

This is the order the code requires to move TAN issuance on Polygon from the V2 `TANIssuanceHistory`
to the V3 one. Every step fails closed if it is attempted early, but several of them are only
recoverable by redeploying, so we follow the order rather than relying on the checks.

## Address books

| File | Holds | Read by |
|---|---|---|
| `deployments/deployments.json` | The predecessor V2 contracts. **Frozen.** | `backend/buildBackfill.ts`, the legacy fork test |
| `deployments/polygon.json` | The V3 stack: TelcoinV3, the V3 `StakingModule`, `SimplePlugin_TAN`, the TAN Safe, the plugin owner Safe, and the V3 history once deployed | The deploy script, `TANIssuanceSafeOps`, the backend |

Two different Safes are involved on Polygon. The **TAN Safe** owns `TANIssuanceHistory` and proposes
every backfill, seal, and settlement. The **plugin owner Safe** owns `SimplePlugin_TAN` and is the only
one that can call `setIncreaser`. `TANIssuanceSafeOps` checks which one `DEPLOYER_SAFE_ADDRESS` points at
for each entrypoint.

Scripts touching the V3 contracts run under `FOUNDRY_PROFILE=cancun`, since the deployed V3 bytecode
uses Cancun opcodes.

## Sequence

1. **Settle every remaining V2 period from `master`** before the V3 branch merges. On the V3 branch a
   Polygon run refuses to start until the V3 history exists and its backfill is sealed, so V2 periods
   cannot be run from it.

2. **Freeze the predecessor.** Remove the V2 history as `increaser` on the V2 plugin, so no further
   settlement can change the values the backfill reads. The builder warns while it is still the
   increaser.

3. **Build the backfill.**
   ```
   yarn ts-node backend/buildBackfill.ts
   ```
   The cutover block is the predecessor's own `lastSettlementBlock`, read onchain. Every seed is keyed
   there, and the first V3 period starts one block later, so no fee volume falls between the two
   systems. The builder reconciles three sources (period files, onchain credit logs, the predecessor's
   getter) and writes the chunks plus `backend/temp/safe_param_backfill_manifest.json`.

4. **Deploy the V3 history** against `SimplePlugin_TAN`, owned by the TAN Safe.
   ```
   FOUNDRY_PROFILE=cancun forge script script/DeployTANIssuanceHistory.s.sol \
     --rpc-url $POLYGON_RPC_URL --private-key $PRIVATE_KEY --broadcast --verify -vvvv
   ```
   Only a broadcast writes the address into `deployments/polygon.json`.

5. **Wire it in as increaser**, proposed from the plugin owner Safe:
   ```
   FOUNDRY_PROFILE=cancun forge script script/safe/TANIssuanceSafeOps.s.sol \
     --sig "setIncreaser()" --rpc-url $POLYGON_RPC_URL --ffi -vvvv
   ```

6. **Submit every backfill chunk** from the TAN Safe, one proposal per chunk:
   ```
   FOUNDRY_PROFILE=cancun forge script script/safe/TANIssuanceSafeOps.s.sol \
     --sig "backfillChunk(string)" safe_param_backfill_chunk_0.json --rpc-url $POLYGON_RPC_URL --ffi -vvvv
   ```
   The key block comes from the manifest, and each chunk must match the manifest's account count and
   total. Chunks are order independent and safe to repeat.

7. **Verify, then seal.**
   ```
   yarn ts-node backend/buildBackfill.ts --verify --new-history <address>
   ```
   This checks every account against the predecessor times 1e16, that the predecessor has not settled
   since the build, and that nothing was seeded outside the recipient set. While unsealed, a wrong seed
   is corrected by resubmitting its chunk with the right value. Once verification passes, propose
   `sealBackfill()`. A sealed seed is final.

   The history enforces this ordering itself. Any settlement that credits a non-zero amount reverts
   with `BackfillNotSealed()` until `sealBackfill()` has executed, and nothing else seals the
   backfill. A payout queued at a Safe nonce among the backfill chunks fails on its own and leaves the
   backfill open, so the remaining chunks still land. `TANIssuanceSafeOps.s.sol` also refuses to
   propose a `settleChunk` while the history is unsealed, which catches the mistake when it is proposed
   rather than when it executes, and a period run refuses to start against an unsealed history on any
   chain. A chain with no predecessor, such as the Sepolia rehearsal, proposes `sealBackfill()` as the
   Safe's first action after deploy. Empty and all-zero settlements credit nobody and write no
   checkpoint, so `settleGap` works before and after the seal.

8. **Value the non-TEL fees of each catch-up period** and commit the files, as described under
   [Fees paid in other tokens](#fees-paid-in-other-tokens). Periods 51 to 57 need one; a period run
   refuses to start while any fee-paying swap in its range is neither TEL nor valued.

9. **Run and settle the first V3 period**, starting at the backfill block plus one, then each later
   period in order. Fund the TAN Safe with TelcoinV3 first; `settleChunk` transfers each chunk's total
   to the history in the same Safe transaction as the settlement.

## Fee tokens versus reward token

Rewards settle in `config.telToken`, TelcoinV3. Fee volume is every transfer of a `config.feeTokens`
entry into AmirX inside an executor's `defiSwap`, and on Polygon that list holds both legacy TEL and
TelcoinV3, each read through its own `TokenTransferHistory`.

Both are needed because the token a fee arrives in is not the token AmirX hardcodes. AmirX's `TELCOIN`
constant fixes what it sweeps, buys back into and pays referrals in, but a wallet sends whatever TEL it
holds. From 24 Sep (block 94,386,411) wallets paid fees in TelcoinV3 while AmirX still hardcoded legacy
TEL, and the last legacy TEL fee arrived on 21 Oct. From block 97,090,560 (10 Nov) AmirX runs
`TelcoinSwapX`, which hardcodes TelcoinV3 and rejects legacy TEL as a fee token. The calculator scales
every fee into reward-token units, so the rebate cap compares like with like whichever token it came
in.

## Fees paid in other tokens

A fee counts by the TEL it delivers. From block 94,383,531 to block 97,090,566 the app sent swaps
with no fee token for AmirX to buy back, so a fee paid in USDC, POL, USDT0 or any other token stayed
in that token and delivered no TEL: 1,112 of the 1,913 fee-paying swaps in periods 51 to 57. We
count them at what the buyback would have bought:

```
yarn ts-node backend/valueNonTelFees.ts polygon=<startBlock>:<endBlock> --period=<n>
```

This lists every executor `defiSwap` in the range and every token that arrived in AmirX during it,
whatever the token, and values each swap that delivered no TEL at the block before it executed:

- **USDC** converts to TEL through the two Uniswap V4 pools the `TelcoinSwapX` buyback routes
  through: the fee-free eUSD/USDC pool and the 0.3% eUSD/TEL pool, the deepest TelcoinV3 market, at
  spot. The value is what a buyback would have bought before slippage and pool fee.
- **Any other token** converts to USDC first, through its Chainlink USD feed over the USDC feed. A
  token with no feed (GMT, ADS, NAKA, NEXO, WOO, DIMO) is priced from its deepest Uniswap V3,
  QuickSwap or SushiSwap pool against WPOL, USDC, USDC.e, WETH or USDT0, where depth is the USD value
  of the quote token the pool trades against: a V2 pair's synced reserve, a V3 pool's balance. A
  single-block spot price is only as good as the pool behind it, so a token whose deepest pool holds
  less than $500 of its quote token stops the script, and that fee is valued by hand. In periods 51 to
  57 these tokens carried eight fees worth about $5.65 in total, each from a pool holding at least
  $738.

The result is `rewards/non_tel_fee_valuations_period_<n>.json`, committed with the period. Each entry
names the swap, the deposit, the TEL value and every price read it used, so any one of them can be
re-derived from an archive node. The period run serves those values to the calculator as TEL fees on
the same transactions, so each still passes the executor and `defiSwap` checks and is attributed to
its wallet and referrer from the calldata.

Before the calculator runs, the period run repeats the same census and refuses to continue if any
fee-paying swap is neither counted in TEL nor valued, if a valuation names a swap that also delivered
TEL, or if a valuation's deposits differ from the chain. A buyback swap delivers TEL and is counted
through the fee-token histories, so only the swaps AmirX left unconverted are ever valued.

The eUSD/TEL pool opened at block 94,330,869 and first traded at block 94,384,026, so the first
valued fee, at block 94,383,531, is priced at the pool's opening price of 583.4 TEL per USDC. TEL V2
buybacks in the same hours realised between 585 and 609.

## Stake

An account's stake is the sum of what it holds in every staking module listed for the chain, scaled
into reward-token units, averaged over the period by the blocks each amount was held for. On Polygon
that is sTEL and the V2 `StakingModule`, so a staker who has not migrated stays eligible on their V2
stake, and one who migrates partway through a period averages exactly as if the stake had never
moved. About 713M TEL was still staked in V2 at the end of October. If we later stop counting V2
stake, it should be from an announced block, by removing the V2 entry from
`backend/data/stakingModules.ts` for periods after it.

sTEL stake is the account's sTEL balance, rebuilt from the token's `Transfer` log since its deployment
at block 93,048,895, rather than its voting power. An account that delegates its votes keeps its own
stake and the delegatee gains none. V2 stake is `stakedByAt` at the period's first block, moved by
each `StakeChanged` event after it. Events are applied in `(blockNumber, logIndex)` order, so a stake
and an unstake in one block resolve to the stake the block closes with.

Every module on a chain is read in a single pass over that chain's swaps. A pass per module would
admit every eligible swap once per module and count its fee that many times.

## Contract invariants

| Invariant | Enforced by |
|---|---|
| An account's cumulative rewards never decrease once sealed | Settlement only adds; backfill is closed by the seal |
| Checkpoint keys never exceed `lastSettlementBlock`, and it never decreases | `InvalidBlock` on settlement and on the first backfill |
| Every seed shares one key, `backfillBlock` | `BackfillBlockMismatch` |
| A crediting settlement ends after `backfillBlock` | `InvalidBlock` |
| Unsealed implies every checkpoint is a seed | Zero rows write nothing; a non-zero credit reverts with `BackfillNotSealed` until `sealBackfill()` |
| `backfillSealed` is one-way | No path clears it |
| A crediting chunk is applied at most once | `settledChunks` and `ChunkAlreadySettled` |
| Exactly the chunk total leaves the contract, and no allowance remains | Approve, pull, reset to zero |
| The plugin's reward token never changes | `IncompatiblePlugin` |
| Native value is only accepted when TEL is native | `UnexpectedNative` |
| Ownership cannot be renounced or mistyped away | `RenounceOwnershipDisabled`, `Ownable2Step` |

## Operator preconditions

- The history holds the chunk total when a settlement executes. `settleChunk` guarantees this by
  batching the transfer with the settlement.
- `SimplePlugin_TAN.increaser()` is the V3 history.
- Settlement chunks are at most 200 recipients and backfill chunks at most 300 accounts, which keeps
  the worst case under Polygon's 32M per-transaction gas cap with room for Safe overhead.
