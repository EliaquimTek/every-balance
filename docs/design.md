# Design notes

## The proof

Every Stellar account stores `numSubEntries`, the number of entries that it owns. The network uses
it to calculate the minimum balance, so it is part of consensus and always exact:

```text
numSubEntries = signers + trustlines + 2 × pool share trustlines + offers + data entries
```

The library adds up what it found. If the sum equals the counter, nothing is missing. Three rules
make the sum hard to cheat:

1. **The account in every ledger key comes from the caller.** The directory only gives the second
   half of a key (an asset, a pool, an offer ID, a name), so it cannot point at other accounts.
2. **Only entries returned by RPC count.** An invented asset does not exist on the ledger, so it
   adds nothing.
3. **Each key counts once.** Repeating an asset does not make up for one that was left out.

A directory can therefore do two things: help, or be caught. The worst it can do is make the answer
`complete: false`.

### Accounts that need several requests

`getLedgerEntries` accepts 200 keys. The account itself is part of every request. The answers may
come from different ledgers, but they still form one exact picture of the oldest ledger when:

- the account entry is the same version in every answer, because creating or deleting a subentry
  always modifies the account; and
- no entry was modified after the oldest ledger.

Otherwise everything is read again, up to four times. An account that never stops changing is
reported as not complete.

## The directory

Stellar nodes publish the state of the whole ledger as _buckets_: files named after the SHA-256 of
their content. The builder reads the 21 or so buckets of one checkpoint and checks every hash.

| Stage   | Work                                                                          | Unit                  |
| ------- | ----------------------------------------------------------------------------- | --------------------- |
| Split   | Stream a bucket and keep only the keys of trustlines, offers and data entries | One bucket            |
| Resolve | Apply newer buckets over older ones and drop what was deleted                 | 1/256 of the accounts |
| Finish  | Number the assets by popularity and write the shards                          | 1/256 of the accounts |

Every stage runs on worker threads. Balances are never copied: they would be old, and the ledger
has the current ones.

### Files

```text
manifest.json                 ledger, totals and digest
<ledger>/accounts/000.bin     4096 shards, by the first 12 bits of the public key
<ledger>/assets/0.json        512 asset names each, most held first
```

- **Privacy.** A client downloads the shard of 1/4096 of all accounts. The host does not learn which
  account was looked up. The RPC server does, as with any balance query.
- **Size.** Shards identify an account by 20 more bits of its key instead of all 32 bytes. Two
  accounts can share them; their entries are merged, and the extra candidates turn out not to exist.
- **Updates.** Files live in a folder named after the ledger, so a new build never mixes with an old
  one. Only `manifest.json` changes in place.
- **Reproducible.** The same ledger always gives the same `digest`. Anybody can rebuild a published
  directory with `npm run directory -- --network mainnet --ledger <ledger>` and compare.

The exact encoding is described in
[`src/directory-format.ts`](../src/directory-format.ts).

## Newer than the directory

A directory is a picture of the past. When the count falls short, the client looks at what happened
since then, using only RPC:

1. `getEvents` finds payments received by the account, which name their asset, and fees paid by the
   account, which name its transactions.
2. `getTransaction` shows which entries those transactions created, newest first, up to 40.

Both only add candidates. The counter still decides. This cannot find an entry that was created by a
transaction that somebody else paid for and that never received a payment. Trading bots with separate
fee accounts work like that, and they stay `complete: false`.

## Trust

| Part                   | Trusted?                                                                |
| ---------------------- | ----------------------------------------------------------------------- |
| Directory and its host | No. Hiding, inventing or repeating entries is detected                  |
| History archive        | Only for availability. Wrong content makes the count fall short         |
| Stellar RPC server     | **Yes.** It gives the values and the counter, as it does for any wallet |
