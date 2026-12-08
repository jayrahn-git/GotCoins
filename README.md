# GotCoins

A personal crypto portfolio tracker that runs entirely in the browser, hosted on GitHub Pages.

- Consolidates Coinbase, Ledger Live, BlockFi and CoinTracker-format (e.g. Voyager) exports.
- Pairs transfers between your own wallets so they keep their cost basis.
- Computes realized and unrealized gains with **HIFO** (highest cost first), split short/long term.
- Charts portfolio value over time, holdings by wallet, gains by year, and buys/sells against price.

**No financial data lives in this repo.** Your exports stay in a separate *private* repo. The page reads
them with a fine-grained GitHub token that you paste once and that is stored only in your browser's
localStorage. You can also drag and drop files onto the page without connecting anything.

## Using it

1. Create a private repo for your data and add your exports (CSV or XLSX), for example:
   ```
   coinbase/   Coinbase transaction history, order history, deposits/withdrawals
   ledger/     Ledger Live operation history
   blockfi/    BlockFi trading history
   voyager/    Voyager CoinTracker import file
   wallets.json   optional: rename wallets
   prices.csv     optional: manual daily prices (date,asset,usd) for coins with no public price history
   ```
   The format is detected from each file's column headers, so folder names don't matter.
2. Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new): only the data repo,
   **Contents: Read-only**, with an expiry date.
3. Open the site, choose **Connect data repo**, and enter owner, repo and token.

Try it without your data: open the site with `?sample` or click **Try sample data** (made-up numbers in `sample-data/`).

### wallets.json (optional)

```json
{
  "files": { "voyager/export.csv": "Voyager" },
  "ledgerAccounts": { "Bitcoin 1": "Ledger BTC" }
}
```

## How the numbers work

- **HIFO modes** (selector at the top):
  - *Pooled before 2025, per wallet after* (default): matches the US switch to per-wallet basis tracking on 1 Jan 2025.
    On that date, remaining lots are assigned to wallets to match the units each holds, oldest lots first.
  - *Pooled across all wallets* and *Per wallet, all years* for comparison.
- **Fees**: buy fees are added to cost basis; sell fees reduce proceeds. Network fees paid in coins are recorded
  as a disposal with $0 proceeds.
- **Transfers**: a send and a receive of the same coin in different wallets are paired by transaction hash, or by
  amount (within 3%) and time (within 3 days). Unpaired sends are listed under *Needs attention*.
- **Coinbase order history vs transaction history**: if transaction history already contains Advanced Trade rows,
  order history is skipped to avoid double counting. Deposits/withdrawals files are read but used only as a
  cross-check.
- **Ledger**: the OUT amount is treated as amount sent plus network fee.
- **Prices**: daily closes from the Coinbase Exchange public API, falling back to CoinGecko (last 365 days only),
  cached in the browser. Add `prices.csv` for anything missing.

This is a tracking tool, not tax advice.

## Development

No build step. Serve the folder with any static server (`npx serve .`) and open it.
Tests: `npm test` (Node 20+).
