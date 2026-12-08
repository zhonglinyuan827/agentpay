# AgentPay — an autonomous invoicing agent on QDay Aevum

**QDay Aevum Builder Challenge #1 entry.** AgentPay is a stablecoin payment flow with no
browser and no human in the loop: an agent issues invoices, a buyer pays them **gaslessly**
(EIP-3009 signed authorizations relayed by a backend), and the agent reconciles the books by
reading `Paid` events — verifying the **amount**, not just the paid flag.

Built on Aevum Testnet (chain 44005) with the real **tUSD8** stablecoin
(`0x456569838f1d43009A91ebA4263147Afd7233483`, 6 decimals, EIP-2612 + EIP-3009).

## How it works

```
ISSUE ──► SIGN ──► RELAY ──► RECONCILE
```

1. **Issue** — the agent creates invoices with fixed tUSD8 prices. Order ids are
   `keccak256(invoiceNo, randomSalt)` — unguessable, so nobody can front-run or spoof an order.
2. **Sign** — the buyer signs an EIP-3009 `ReceiveWithAuthorization` off-chain (domain
   `tUSD8` / version `2`). The signature's nonce is `Checkout.authorizationNonce(orderId)`,
   which binds it to exactly one order. Signing costs the buyer nothing and needs no gas token.
3. **Relay** — a relayer submits `Checkout.payWithAuthorization` and pays the tQDAY gas
   (legacy type-0 transaction). Rails: simulate before sending, only ever call this one
   function, skip orders already paid.
4. **Reconcile** — the agent scans `Paid` events from the deploy block to the head in
   **≤1,000-block chunks** (Aevum's `eth_getLogs` limit) and cross-checks `paymentOf`.
   An invoice is **SETTLED** only if payer *and* amount match. This matters: the checkout
   contract deliberately lets anyone pay any amount, so `isPaid(orderId)` alone proves
   nothing — a short payment is flagged **AMOUNT_MISMATCH**, never settled.

The payment contract is `Checkout.sol`: one token + one merchant, each order id payable
once, money straight to the merchant, and the `Paid(orderId, payer, amount)` event is the
receipt.

## Proof it works (local fork of Aevum, real tUSD8)

The full loop was run end-to-end on a local fork of Aevum testnet (anvil, chain 440050,
Shanghai hardfork) against the **real tUSD8 contract state** — see
[`docs/fork-run-evidence.log`](docs/fork-run-evidence.log):

| Invoice | Price | Result |
| --- | --- | --- |
| INV-0001 API credits | 2.50 tUSD8 | SETTLED (gasless) |
| INV-0002 GPU minutes bundle | 4.25 tUSD8 | SETTLED (gasless) |
| INV-0003 Storage plan | 1.75 tUSD8 | SETTLED (gasless) |
| INV-0004 Design review | 3.00 tUSD8, paid 1.00 on purpose | **AMOUNT_MISMATCH** — `isPaid` true, correctly *not* settled |

Settled total 8.50 tUSD8; merchant balance after the run: 9.50 tUSD8 (8.50 settled + the
1.00 short payment). Unit tests: 5/5 passing (`forge test`), covering both payment paths,
double-pay protection, nonce-to-order binding, and the short-payment trap. The loop was
reproduced from scratch on 2026-12-09 with identical outcomes (same Checkout address,
same blocks, same final balances) — see
[`docs/fork-run-evidence-20261209.log`](docs/fork-run-evidence-20261209.log).

## Run it

Prereqs: [Foundry](https://getfoundry.sh) 1.x, Node 20+.

```bash
# contracts
cd contracts
forge install            # fetch forge-std + OpenZeppelin into lib/
forge build              # evm_version is pinned to "shanghai" — Aevum has no Cancun opcodes
forge test

# local fork of Aevum (real tUSD8, unlimited test balances)
anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8555
```

Deploy `Checkout` to the fork (see `contracts/script/Deploy.s.sol`; on a fork you can
impersonate your deployer address, on testnet use your own funded key with `--legacy`),
fund the buyer with tUSD8 (on the fork: impersonate tUSD8's master minter and `mint`,
exactly what the starter kit's `make deal` does), then:

```bash
cd agent
npm install
RPC_URL=http://127.0.0.1:8555 \
CHECKOUT_ADDRESS=0xYourCheckout \
DEPLOY_BLOCK=4312903 \
BUYER_KEY_FILE=/path/to/buyer-key.txt \
RELAYER_KEY_FILE=/path/to/relayer-key.txt \
node agent.mjs run          # issue -> sign -> relay -> reconcile
node agent.mjs reconcile    # re-run reconciliation only
```

Key files are read by the agent itself (format: `cast wallet new` output) and never logged.
For the real testnet, point `RPC_URL` at `https://rpc-test.qday.info` (the default) and fund
the wallets from the QDay faucets first.

## Aevum specifics respected

- **Shanghai EVM only** — `evm_version = "shanghai"` in `foundry.toml`; no Cancun opcodes.
- **`eth_getLogs` ≤ 1,000 blocks** — the reconciler chunks every scan.
- **Legacy (type-0) transactions** for all agent/relayer sends.
- **HTTPS-only RPC**, no WebSocket assumptions.

## Testnet status (updated 2026-12-09)

Contracts, agent, unit tests, and the complete fork run are done. The live-testnet
deployment could **not** be funded: the only tUSD8 source is the QDay Discord faucet
(1 tQDAY + 5 tUSD8), the web faucet gives tQDAY only and gates the recipient on an
Ethereum-mainnet balance check, and the organizer grant request posted in the hackathon
Q&A on 2026-11-28 went unanswered for 11 days (deployer still 0 tQDAY / 0 tUSD8 as of
2026-12-09). This submission therefore rests on the fork proof below, reproduced fresh
on 2026-12-09 with identical outcomes — see
[`docs/fork-run-evidence-20261209.log`](docs/fork-run-evidence-20261209.log)
(same Checkout address, same blocks, same final balances as the 2026-11-28 run).
Once the deployer address is funded, the deploy + agent run on chain 44005 is a single
command each (same flow as the fork run).

## Credits & license

MIT (see `LICENSE`). `Checkout.sol` and `MockUSD8.sol` are from the official
[QDay Aevum starter kit](https://github.com/qday-io/aevum-starter-kit) (MIT, © QDay) —
see `NOTICE.md`. The AgentPay agent, tests, deploy script, and reconciliation logic are
original to this entry.
