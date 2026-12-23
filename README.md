# Every Balance

**List every classic balance a Stellar account holds, without Horizon, and prove that none is missing.**

[![CI](https://github.com/EliaquimTek/every-balance/actions/workflows/ci.yml/badge.svg)](https://github.com/EliaquimTek/every-balance/actions/workflows/ci.yml)
[![Publish](https://github.com/EliaquimTek/every-balance/actions/workflows/publish.yml/badge.svg)](https://github.com/EliaquimTek/every-balance/actions/workflows/publish.yml)

**[Try it with any account](https://eliaquimtek.github.io/every-balance/)** · [Design notes](docs/design.md) · Built for Stellar Hacks: Full Orbit

## The problem

A wallet has to answer one question: _what does this account hold?_ Today Horizon answers it, but
Horizon is ["nearing end-of-life"](https://developers.stellar.org/docs/data/apis). Its replacement,
Stellar RPC, only returns entries that you ask for by name:

- The [migration guide](https://developers.stellar.org/docs/data/apis/migrate-from-horizon-to-rpc)
  says that "you must already know each asset".
- Trezor moved its account reads to RPC and
  [kept asset discovery on Horizon](https://github.com/trezor/trezor-suite/pull/32059), because an
  account that holds an asset outside the curated list would lose it.

So a wallet with a fixed list can stop showing money, **and nothing reports an error**.

It is for teams that build Stellar wallets, portfolio trackers and account exporters, and need to leave
Horizon without losing anybody's assets.

## The solution

1. **Suggest.** A directory of static files says which assets each account may hold. It is built from
   the history archives that the network already publishes. No server, no database.
2. **Read.** A small function asks any Stellar RPC server for those entries, with live values.
3. **Count.** Every account stores how many entries it owns. If the entries found add up to that
   number, the list is complete. If the directory hides something, the sum falls short.

You never have to trust the directory. It can help or be caught, nothing else.

## Use it

```sh
npm install github:EliaquimTek/every-balance
```

```js
import { createRpc, getAllBalances, staticDirectory } from 'every-balance';

const account = await getAllBalances('G...', {
  rpc: createRpc('https://mainnet.sorobanrpc.com'),
  directory: staticDirectory('https://eliaquimtek.github.io/every-balance/mainnet'),
});

if (!account.exists) {
  // The account is not on the ledger.
} else if (account.complete) {
  // Safe to show as final: the ledger's own counter agrees.
  for (const balance of account.balances)
    console.log(balance.asset ?? balance.poolId, balance.amount);
} else {
  // Show the balances with a warning: `account.missing` entries could not be named.
}
```

It has no dependencies, weighs 5.4 KB compressed, and runs in browsers and Node.js. The package
includes TypeScript types.

| Option        | Meaning                                                                       |
| ------------- | ----------------------------------------------------------------------------- |
| `rpc`         | `createRpc(url, { headers, retries, timeout })`, or your own function         |
| `directory`   | `staticDirectory(url)`, or your own function that returns candidates          |
| `knownAssets` | Assets that your app already knows, as `CODE:ISSUER`                          |
| `catchUp`     | Look for entries newer than the directory in recent activity. Default: `true` |

## What was measured

On December 23, 2026, with real accounts and Horizon as the reference:

| Directory                      | Accounts | Complete | Balances found | Different values | Falsely complete |
| ------------------------------ | -------- | -------- | -------------- | ---------------- | ---------------- |
| Mainnet, less than an hour old | 85       | **83**   | 5,848 of 5,861 | 0                | **0**            |
| Mainnet, 24 hours old          | 96       | **95**   | 6,720 of 6,726 | 0                | **0**            |
| Testnet, minutes old           | 44       | **43**   | 165 of 167     | 0                | **0**            |

The same 85 accounts of the first row, asking only for the 199 most held assets: **30** could be proven
complete, 51 lost at least one balance, and 47 lost one that was not empty.

| Full directory             | Accounts  | Entries    | Size     | Build time, 8 cores          |
| -------------------------- | --------- | ---------- | -------- | ---------------------------- |
| Mainnet, ledger 66,149,695 | 5,845,397 | 34,661,867 | 104.7 MB | 216 s, with a 5 GB download  |
| Testnet, ledger 6,403,263  | 1,538,547 | 2,636,453  | 37.7 MB  | 61 s, with a 1.3 GB download |

`Complete` means proven by the counter. The rest are reported as incomplete, never as complete by
mistake. Samples are half accounts with a payment just now and half accounts from random moments of
the past. The raw reports are in [`docs/measurements`](docs/measurements), and you can repeat them:

```sh
npm run verify -- --network mainnet --directory https://eliaquimtek.github.io/every-balance/mainnet
```

Samples are small and random, so the numbers change a little every time. The daily job runs the same check against the published files.

## See the problem on Testnet

`npm run demo` creates two throwaway accounts, issues an asset that no wallet knows, and looks at the
holder in three ways:

```text
A wallet with a fixed list of assets:
  XLM, USDC: 1 of 2 entries, 1 missing

Every Balance:
  XLM, USDC, HOMETOWN: 2 of 2 entries, complete

Every Balance, with a directory that hides HOMETOWN:
  XLM, USDC: 1 of 2 entries, 1 missing
```

Transactions of a real run:
[trustlines opened](https://stellar.expert/explorer/testnet/tx/69d768b68c66a83f03ef6e802cebcd9dc8e4807afe340fa2d538be062e95ab63) ·
[250 HOMETOWN paid](https://stellar.expert/explorer/testnet/tx/387845622cfc130c9015bdce8e5d627c9f85c86b9419e3268c5b12921614383d) ·
[see the holder on the page](https://eliaquimtek.github.io/every-balance/#testnet/GBBWP5HES4EJXDHXGBPMAASG7PSUYQIFZNB6E5L2GEAPVIDTT6D2DW2S)

This project has no smart contract. It only reads the ledger.

## Limits

- **Contract tokens (SEP-41) that are not classic assets** are not covered. The ledger does not count
  them per account, so nobody can prove that a list of them is complete.
- **Contract accounts (`C...`)** have no counter.
- **The RPC server is still trusted**, as in any wallet that uses one.
- **Trading bots** may stay incomplete when other accounts pay for their transactions. The library
  says so instead of guessing.

## Alternatives

| Option                                                       | Difference                                                                                         |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| [wallet-backend](https://github.com/stellar/wallet-backend)  | Also covers history and contract tokens, but you run a server with PostgreSQL                      |
| Balance APIs of indexing providers                           | Nothing to run, but you have to trust and usually pay the provider                                 |
| [stellar-port](https://github.com/YigitEfe-DEV/stellar-port) | Horizon-compatible layer over RPC that also uses the counter. Its index starts when you install it |

## How to run

Nothing to install: open the [live page](https://eliaquimtek.github.io/every-balance/) and paste an account.

To run it yourself you need Node.js 22.18 or newer. There are no environment variables.

```sh
git clone https://github.com/EliaquimTek/every-balance.git
cd every-balance
npm install
npm run demo                                # the problem and the solution, live on Testnet
npm run check                               # lint, types and tests
```

The demo creates two throwaway Testnet accounts. To build a directory and the page on your computer:

```sh
npm run directory -- --network testnet      # 1.3 GB download
npm run verify -- --network testnet         # compare it with Horizon
npm run serve                               # open the page at http://localhost:4173
```

The Mainnet directory downloads about 5 GB. Add `--cache .cache/mainnet` to reuse files between
builds, because somebody pays for that traffic.

```text
src/        the library, without dependencies
builder/    reads the history archive and writes the directory
site/       the demo page
scripts/    verification, Testnet demo and local server
test/       unit tests, with a fake ledger and a fake archive written with the official SDK
```

The encoders are tested against the official SDK. The tests also include directories that hide,
invent and repeat entries, ledgers that change halfway through a read, corrupt downloads, and random
histories compared with a simple reference model.

## License

[MIT](LICENSE)
