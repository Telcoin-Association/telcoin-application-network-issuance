# Activating TEL Issuance at the Application Layer

This codebase is designed to calculate and distribute TAN and TELx incentives, establishing the platform's application layer incentive mechanisms. These mechanisms must be voted on and approved by the TAN and TELx councils.

With 194.44M TEL in the TAN Council Safe and 60.33M TEL in the TELx Council Safe, weekly distributions of TEL will flow to stakers based on their share of platform production. This initiates unified staking and liquidity provision models and activates essential platform adoption incentives while optimizing for user experiences.

## Motivation

The Telcoin Platform requires active application layer participation to achieve its vision of universal mobile-enabled blockchain services. By implementing TEL issuance for stakers and liquidity providers, we aim to:

- **Drive user adoption through staker referrals**
- **Improve swap UX and onchain liquidity through incentivized liquidity**
- **Foster an on-chain ecosystem aligned with natural market incentives**
- **Empower the entire value chain with ownership rights**, fulfilling the Association's constitutional mandate for inclusive, decentralized governance

While multiple incentive programs are planned for the future such as Developer incentives, which will aim to encourage GSMA member application development, the programs currently in production include:

- Staker Incentives Calculator implementation, which issues incentives based on the TANIP-1 referral program, has been paused as of Period 26
- TELx Rewards Calculator implementation, which issues liquidity incentives to LPs via the use of the Uniswap v4 hook `TELxIncentivesHook`

[The Uniswap v4 hook used for TELx liquidity incentives can be viewed here](https://github.com/Telcoin-Association/telcoin-laboratories-contracts/blob/foundry/contracts/telx/core/TELxIncentiveHook.sol)

## Staker Issuance Specification

TANIP-1 Staker Incentives Issuance has been paused for the time being.

### TEL Distribution Framework

- **TAN Council Safe Balance:** 194.44M TEL
- **Weekly Distribution:**
  - **Stakers:** 3,205,128.205 TEL
- **Distribution Timing:** Every Wednesday at 00:00 UTC

### Staker Rules

- **Eligibility:** All Telcoin Developer apps' users' who have added another user’s referral code and staked
- **Allocation Formula:** 3,205,128.205 TEL per week
- **Basis for Income Formula:**
  - Pro-rata share of:
    - Personal fees paid
    - Referred users' fees paid
  - Fees count by the TEL they deliver to AmirX, in legacy TEL or TelcoinV3. A fee AmirX received in another token and did not buy back into TEL counts at its TEL value at the block before the swap (see `docs/TAN_V3_CUTOVER.md`).
- **Stake:** an account's stake is its time-weighted balance across every staking module listed for the chain, which on Polygon is sTEL plus the V2 `StakingModule`. sTEL stake is the balance the account holds, so delegating votes does not move it.
- **TAN Maximum Weekly TEL Issuance Rule:** Throughout the entire period, total staked TEL must exceed (Lifetime TEL issuance + Current week TEL issuance)
- **Fee-Based Rebate Cap:** A wallet's reward for any period is additionally capped at the total TEL fees that wallet personally paid during the period. This means no wallet can receive more TEL than it spent in fees: `finalRebate = min(rawIssuance, walletOwnFees)` (TANIP: Trading Fee Rebate Program)

## Viewing the official rewards

For community members wishing to view the official published rewards for each TANIP-1 period (weeks starting Feb 19 at 00:00 UTC), refer to the `rewards` directory and consult the file for the period, for example `rewards/staker_rewards_period_0.json`. These rewards files list the supported networks, start and end blocks, and a map of each address to its rewards for the period.

A period in which AmirX received fees in tokens other than TEL, periods 51 to 57, also has a `rewards/non_tel_fee_valuations_period_<n>.json`. It lists every such fee, the TEL it was valued at, and every price read behind that value.

### Note that the rewards amounts are denominated in EVM-recognizable numbers so the TEL decimals transformation must be applied. Periods settled on the predecessor `TANIssuanceHistory` are in legacy TEL with a decimal precision of 2, so their amounts are divided by 100. Periods settled after the Tel V3 cutover are in TelcoinV3 with a decimal precision of 18, so their amounts, fees included, are divided by 10^18.

## Running the Tests

To run the tests, first ensure you are using the correct node version:

```bash
nvm use 18
```

Then install dependencies:

```bash
yarn install
```

### Contract tests

This codebase uses the Foundry framework for smart contract testing.

Running the contract tests requires a `.env` file with a node provider API endpoint entry for `POLYGON_RPC_URL`. Once the `.env` is set, run the tests using:

```bash
forge test
```

### Backend tests

This codebase uses the Jest framework for TypeScript backend testing. Tests exist for each of the calculators; however, as mentioned, the StakerIncentivesCalculator is currently the only calculator in production, pending the approval of more TANIPs.

Running the backend tests require a `.env` file with a node provider API endpoint entry for `POLYGON_RPC_URL`. Once the `.env` is set, run the tests using:

```bash
yarn jest
```

#### Backend fork test

The `src/test/StakerIncentivesCalculatorFork.test.ts` features an extensive end-to-end fork simulation test of an entire period's worth of staking, TAN trading, and user fees; these actions are fuzzed using randomly generated users, stakes, fees, and referral relationships. Because this test executes on-chain actions on a local fork, it requires running a local anvil fork of the Polygon mainnet alongside the test.

To run an Anvil fork of Polygon, make sure you have Foundry installed and then execute:

```bash
anvil --fork-url $POLYGON_RPC_URL
```

If Foundry is not installed or the fork test is not desired (~20s), disable it by adding `.skip` to line 171, i.e.:

```javascript
it.skip("should return the correct reward amounts per staker and referrer", async () => {
```

Then run the tests with the Anvil fork of Polygon running on port 8545:

```bash
yarn jest
```

## General Setup

First, ensure you are using the correct node version:

```bash
nvm use 18
```

Install dependencies:

```bash
yarn install
```

Make sure to edit `src/config.ts` to fit your requirements, such as the staker incentives amounts, and set the `.env` with RPC endpoints.

Then build the project:

```bash
yarn build
```

Now you can run the main applications.

## Running the StakerIncentivesCalculator

The program's entry point is the `backend/app.ts` file, which instantiates all the data sources and fetches required data to run the `StakerIncentivesCalculator`. Future additions to the program, such as new incentive program calculators, will be added to this file. For a deeper dive into the staker issuance incentives calculator, including specification, invariants, and system diagrams, refer to the `staker-incentives-calculator.md` file

Ensure all required local files for the data sources relevant to the calculators being run are present in the expected locations. The TAN Staker Incentives Program calculator fetches its data from on-chain, with one exception: a period in which AmirX received fees in a token other than TEL needs that period's committed non-TEL fee valuation (below). Future calculators may rely on other local files, such as those using the `UserRegistry`, which expects a `users_wallets_referrals.json` file generated by the TAN backend.

The program accepts the chain to fetch and process information from, the period number being calculated (required), and an optional start block and endblock. The period number is required because the calculator writes its output directly to `rewards/staker_rewards_period_<n>.json` and refuses to overwrite an existing file unless `--rerun` is passed (in which case it writes to `rewards/staker_rewards_period_<n>.rerun.json`).

```bash
# calculate period 29 based on Polygon data only, starting from block 67070000 until block 67078000
yarn start polygon=67070000:67078000 --period=29

# calculate period 29 based on Polygon data, starting from the TANIssuanceHistory's stored `lastSettlementBlock`
yarn start polygon --period=29

# re-run period 29 without clobbering the canonical file (writes to staker_rewards_period_29.rerun.json)
yarn start polygon=67070000:67078000 --period=29 --rerun
```


A run covers exactly one chain, since a history contract bounds its settlement block by its own chain's block number. Before any RPC-heavy work, the run checks that the chain's `TANIssuanceHistory` settles in the reward token `config.telToken` names, that the start block continues from the history's `lastSettlementBlock`, and that the history's backfill is sealed, since it credits nobody until it is. Before the calculator runs, it also checks that every fee-paying `defiSwap` in the range is counted exactly once: in a TEL fee token, or, for a fee AmirX received only in another token, through the period's committed `rewards/non_tel_fee_valuations_period_<n>.json`. See `docs/TAN_V3_CUTOVER.md` for how those valuations are produced.

### Valuing fees paid in other tokens

A period whose fee-paying swaps left only non-TEL tokens in AmirX refuses to run until those fees are valued. Value them once, review the output, and commit it alongside the period:

```bash
# writes rewards/non_tel_fee_valuations_period_51.json
yarn ts-node backend/valueNonTelFees.ts polygon=94277663:94680862 --period=51
```

The method is described in `docs/TAN_V3_CUTOVER.md`. Since AmirX started running `TelcoinSwapX` at block 97,090,560, fees are bought back into TelcoinV3 on-chain, so later periods are not expected to need one.

**Note that TEL issuance at the application layer periods must be settled in chronological order. Ie, do not submit a transaction for period 5 before settling ALL transactions & chunks for period 4.**

Because the TANIssuanceHistory contract is owned by the Telcoin Application Network Council governance safe, distributions are proposed to that Safe for secure multisig operation. This way transaction checks and simulation can be validated across councilmembers ahead of signing.

**The TAN Safe is deployed to `0x8Dcf8d134F22aC625A7aFb39514695801CD705b5` on Polygon. The V3 `TANIssuanceHistory` address, the TelcoinV3 reward token, and the `SimplePlugin_TAN` it settles into are recorded in `deployments/polygon.json`.** The predecessor V2 contracts remain in `deployments/deployments.json`, which is frozen as the backfill source. The steps for moving from one to the other are in `docs/TAN_V3_CUTOVER.md`.

The TANIssuanceHistory ABI can be found in `backend/abi/TanIssuanceHistoryAbi.ts`.

The `backend/safeTxArrayBuilder.ts` script builds the function parameters for distribution. These are:

- an array of Solidity `IssuanceReward` structs defined within `TANIssuanceHistory.sol`, called `rewards`
- the settlement chain's end block used for the period's calculation run, aptly called `endBlock`

The builder script prints the total amount of TelcoinV3 the period settles, as well as the `endBlock` for the network in `rewards/staker_rewards_period_x.json`. The `rewards` array is written to a series of 200-recipient chunks at `backend/temp/safe_param_period_x_tan_chunk_y.json`, a size that keeps the worst case under Polygon's per-transaction gas cap.

Each chunk is proposed with `script/safe/TANIssuanceSafeOps.s.sol`'s `settleChunk`, which batches a TelcoinV3 transfer from the TAN Safe to the history with the `increaseClaimableByBatch()` call through MultiSend. The history then approves the plugin for exactly the chunk total, the plugin pulls it, and the approval is cleared. Several chunks of one period share its `endBlock`, and the contract refuses a chunk that was already applied.

To run the script, use:

`yarn ts-node backend/safeTxArrayBuilder.ts --period $DESIRED_PERIOD --tan`


## Running with Docker and Makefile

## Prerequisites

- Docker installed on your system
- Make installed on your system

## Quick Start

1. Build the Docker image:

```bash
make build
```

2. Start an interactive development session:

```bash
make up
```

Once inside the container, you need to run `yarn` once to install dependencies.

## Running the TELxRewardsCalculator

Running the TELx Uniswap v4 rewards calculator for a new period requires the newest period's end block added to `NETWORKS::<chainID>::periodStarts` as well as incrementation of the `PERIODS` array.

Once configured, the program can be run and accepts the Uniswap v4 pool's ID as well as the period being processed:

```bash
yarn ts-node backend/calculators/TELxRewardsCalculator.ts <poolId>:<period>
```

There is also a utility for converting the JSON outputs to XLSX format for non-technical readers to better view:

```bash
yarn ts-node backend/telxHumanReadable.ts
```

## Running the SafeTxArrayBuilder script

Similarly to the TANIP-1 usage outlined below, the TELx rewards output JSON files can be routed through the safeTxArrayBuilder utility by adding the `--telx` flag eg:

```bash
yarn ts-node backend/safeTxArrayBuilder.ts --period 0 --telx
```