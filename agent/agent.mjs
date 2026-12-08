/**
 * AgentPay — an autonomous invoicing agent on QDay Aevum.
 *
 * The loop, with no browser and no human in it:
 *   1. ISSUE     create invoices (unguessable order ids, fixed tUSD8 prices).
 *   2. SIGN      the buyer signs an EIP-3009 ReceiveWithAuthorization off-chain (free, no gas).
 *   3. RELAY     a relayer submits Checkout.payWithAuthorization and pays the gas.
 *                Rails: simulate first, only this function, skip already-paid orders.
 *   4. RECONCILE read `Paid` events in <=1,000-block chunks (Aevum's eth_getLogs limit)
 *                and settle an invoice ONLY if payer and amount match the invoice.
 *                `isPaid` alone is never trusted — anyone can pay any amount, so a
 *                short payment is flagged AMOUNT_MISMATCH, not settled.
 *
 * Config (env):
 *   RPC_URL           default https://rpc-test.qday.info (fork: http://127.0.0.1:8555)
 *   CHECKOUT_ADDRESS  required
 *   DEPLOY_BLOCK      first block to scan when reconciling (default: head - 5000)
 *   BUYER_KEY_FILE    file in `cast wallet new` output format (contains "Private key: 0x...")
 *   RELAYER_KEY_FILE  same format; the relayer also deploys/owns the merchant address here
 *   STATE_FILE        default ./agent-state.json (invoices + salts; no keys, ever)
 *
 * Usage:
 *   node agent.mjs run         issue -> sign -> relay -> reconcile (the full loop)
 *   node agent.mjs reconcile   reconcile only, from the existing state file
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  formatUnits,
  getAbiItem,
  http,
  keccak256,
  parseSignature,
  parseUnits,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

// ---------------------------------------------------------------- config
const RPC_URL = process.env.RPC_URL?.trim() || "https://rpc-test.qday.info";
const CHECKOUT = process.env.CHECKOUT_ADDRESS?.trim();
const STATE_FILE = process.env.STATE_FILE?.trim() || new URL("./agent-state.json", import.meta.url).pathname;
if (!CHECKOUT) {
  console.error("Missing CHECKOUT_ADDRESS.");
  process.exit(1);
}

function readKeyFile(name) {
  const path = process.env[name]?.trim();
  if (!path) {
    console.error(`Missing ${name}.`);
    process.exit(1);
  }
  const text = readFileSync(path, "utf8");
  const m = text.match(/Private key:\s*(0x[0-9a-fA-F]{64})/);
  if (!m) {
    console.error(`${name}: no "Private key:" line found in ${path}.`);
    process.exit(1);
  }
  return m[1];
}

const buyer = privateKeyToAccount(readKeyFile("BUYER_KEY_FILE"));
const relayer = privateKeyToAccount(readKeyFile("RELAYER_KEY_FILE"));

// ---------------------------------------------------------------- chain
const probe = createPublicClient({ transport: http(RPC_URL) });
const chainId = await probe.getChainId();
const chain = defineChain({
  id: chainId,
  name: chainId === 44005 ? "QDay Aevum Testnet" : `Aevum (chain ${chainId})`,
  nativeCurrency: { name: "Test QDAY", symbol: "tQDAY", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
  testnet: true,
});
const client = createPublicClient({ chain, transport: http(RPC_URL) });
const relayerClient = createWalletClient({ account: relayer, chain, transport: http(RPC_URL) });
const buyerClient = createWalletClient({ account: buyer, chain, transport: http(RPC_URL) });

// ---------------------------------------------------------------- ABIs
const checkoutAbi = [
  { type: "function", name: "token", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "merchant", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "isPaid", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "bool" }] },
  {
    type: "function", name: "authorizationNonce", stateMutability: "view",
    inputs: [{ type: "bytes32" }], outputs: [{ type: "bytes32" }],
  },
  {
    type: "function", name: "paymentOf", stateMutability: "view",
    inputs: [{ type: "bytes32" }],
    outputs: [{
      type: "tuple",
      components: [
        { name: "payer", type: "address" },
        { name: "paidAt", type: "uint64" },
        { name: "amount", type: "uint256" },
      ],
    }],
  },
  {
    type: "function", name: "pay", stateMutability: "nonpayable",
    inputs: [{ type: "bytes32" }, { type: "uint256" }], outputs: [],
  },
  {
    type: "function", name: "payWithAuthorization", stateMutability: "nonpayable",
    inputs: [
      { type: "bytes32" }, { type: "address" }, { type: "uint256" },
      { type: "uint256" }, { type: "uint256" },
      { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" },
    ],
    outputs: [],
  },
  {
    type: "event", name: "Paid",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "payer", type: "address", indexed: true },
      { name: "amount", type: "uint256", indexed: false },
    ],
  },
];
const erc20Abi = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  {
    type: "function", name: "approve", stateMutability: "nonpayable",
    inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }],
  },
];

const token = await client.readContract({ address: CHECKOUT, abi: checkoutAbi, functionName: "token" });
const merchant = await client.readContract({ address: CHECKOUT, abi: checkoutAbi, functionName: "merchant" });
const decimals = await client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });

// tUSD8's EIP-712 domain (same on the real token and the local mock).
const tusd8Domain = {
  name: "tUSD8",
  version: "2",
  chainId,
  verifyingContract: token,
};
const receiveTypes = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

// ---------------------------------------------------------------- invoices
const CATALOG = [
  { no: "INV-0001", memo: "API credits - November", price: "2.50", mode: "gasless" },
  { no: "INV-0002", memo: "GPU minutes bundle", price: "4.25", mode: "gasless" },
  { no: "INV-0003", memo: "Storage plan - December", price: "1.75", mode: "gasless" },
  // Paid short on purpose (1.00 against a 3.00 invoice) to prove the reconciler
  // verifies amounts instead of trusting isPaid.
  { no: "INV-0004", memo: "Design review session", price: "3.00", mode: "shortpay", shortAmount: "1.00" },
];

function loadState() {
  if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  return null;
}
function saveState(s) {
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

function issueInvoices() {
  let state = loadState();
  if (state?.checkout === CHECKOUT && state?.chainId === chainId) return state;
  const invoices = CATALOG.map((c) => {
    const salt = randomBytes(16).toString("hex"); // unguessable order ids
    return { ...c, orderId: keccak256(toHex(`agentpay:${c.no}:${salt}`)), status: "ISSUED" };
  });
  state = { checkout: CHECKOUT, chainId, token, merchant, buyer: buyer.address, invoices };
  saveState(state);
  return state;
}

// ---------------------------------------------------------------- pay
async function payGasless(inv) {
  const amount = parseUnits(inv.price, decimals);
  if (await client.readContract({ address: CHECKOUT, abi: checkoutAbi, functionName: "isPaid", args: [inv.orderId] })) {
    console.log(`  ${inv.no}: already paid on chain, relayer skips`);
    return null;
  }
  const nonce = await client.readContract({
    address: CHECKOUT, abi: checkoutAbi, functionName: "authorizationNonce", args: [inv.orderId],
  });
  const validAfter = 0n;
  const validBefore = BigInt(Math.floor(Date.now() / 1000) + 600);
  const signature = await buyer.signTypedData({
    domain: tusd8Domain,
    types: receiveTypes,
    primaryType: "ReceiveWithAuthorization",
    message: { from: buyer.address, to: CHECKOUT, value: amount, validAfter, validBefore, nonce },
  });
  const { v, r, s, yParity } = parseSignature(signature);
  const call = {
    address: CHECKOUT,
    abi: checkoutAbi,
    functionName: "payWithAuthorization",
    args: [inv.orderId, buyer.address, amount, validAfter, validBefore, Number(v ?? 27n + BigInt(yParity ?? 0)), r, s],
  };
  await client.simulateContract({ ...call, account: relayer }); // rail: simulate before spending gas
  const hash = await relayerClient.writeContract({ ...call, type: "legacy" });
  const receipt = await client.waitForTransactionReceipt({ hash });
  console.log(`  ${inv.no}: buyer signed ${inv.price} tUSD8 off-chain; relayer tx ${hash} -> ${receipt.status} (block ${receipt.blockNumber})`);
  return hash;
}

async function payShort(inv) {
  const short = parseUnits(inv.shortAmount, decimals);
  const approveHash = await buyerClient.writeContract({
    address: token, abi: erc20Abi, functionName: "approve", args: [CHECKOUT, short], type: "legacy",
  });
  await client.waitForTransactionReceipt({ hash: approveHash });
  const hash = await buyerClient.writeContract({
    address: CHECKOUT, abi: checkoutAbi, functionName: "pay", args: [inv.orderId, short], type: "legacy",
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  console.log(`  ${inv.no}: SHORT-PAID ${inv.shortAmount} of ${inv.price} tUSD8 via pay() tx ${hash} -> ${receipt.status} (block ${receipt.blockNumber})`);
  return hash;
}

// ---------------------------------------------------------------- reconcile
const MAX_LOG_RANGE = 1000n; // Aevum rejects wider eth_getLogs ranges
async function getPaidLogs(fromBlock, toBlock) {
  const event = getAbiItem({ abi: checkoutAbi, name: "Paid" });
  const out = [];
  for (let start = fromBlock; start <= toBlock; start += MAX_LOG_RANGE) {
    const stop = start + MAX_LOG_RANGE - 1n > toBlock ? toBlock : start + MAX_LOG_RANGE - 1n;
    const logs = await client.getLogs({ address: CHECKOUT, event, fromBlock: start, toBlock: stop });
    out.push(...logs);
  }
  return out;
}

async function reconcile(state) {
  const head = await client.getBlockNumber();
  const fromBlock = process.env.DEPLOY_BLOCK
    ? BigInt(process.env.DEPLOY_BLOCK)
    : head > 5000n ? head - 5000n : 0n;
  console.log(`Reconciling: scanning Paid events from block ${fromBlock} to ${head} in <=1000-block chunks...`);
  const logs = await getPaidLogs(fromBlock, head);
  console.log(`Found ${logs.length} Paid event(s) on this Checkout.`);
  const byOrder = new Map(logs.map((l) => [l.args.orderId, l]));

  let settledTotal = 0n;
  for (const inv of state.invoices) {
    const expected = parseUnits(inv.price, decimals);
    const log = byOrder.get(inv.orderId);
    const onChain = await client.readContract({
      address: CHECKOUT, abi: checkoutAbi, functionName: "paymentOf", args: [inv.orderId],
    });
    if (!log) {
      inv.status = "UNPAID";
      console.log(`  ${inv.no}  ${inv.memo}  expected ${inv.price}  -> UNPAID (no Paid event)`);
      continue;
    }
    const amountOk = log.args.amount === expected && onChain.amount === expected;
    const payerOk = log.args.payer.toLowerCase() === state.buyer.toLowerCase();
    if (amountOk && payerOk) {
      inv.status = "SETTLED";
      settledTotal += expected;
      console.log(`  ${inv.no}  ${inv.memo}  expected ${inv.price}  paid ${formatUnits(log.args.amount, decimals)} by ${log.args.payer} (block ${log.blockNumber}, tx ${log.transactionHash}) -> SETTLED`);
    } else {
      inv.status = "AMOUNT_MISMATCH";
      console.log(`  ${inv.no}  ${inv.memo}  expected ${inv.price}  paid ${formatUnits(log.args.amount, decimals)} by ${log.args.payer} (block ${log.blockNumber}, tx ${log.transactionHash}) -> AMOUNT_MISMATCH (isPaid=${onChain.payer !== "0x0000000000000000000000000000000000000000"} but NOT settled)`);
    }
  }
  saveState(state);
  console.log(`Settled total: ${formatUnits(settledTotal, decimals)} tUSD8 across ${state.invoices.filter((i) => i.status === "SETTLED").length} invoice(s).`);
  return state;
}

// ---------------------------------------------------------------- main
const mode = process.argv[2] ?? "run";
console.log(`AgentPay on chain ${chainId} via ${RPC_URL}`);
console.log(`Checkout ${CHECKOUT} | token ${token} | merchant ${merchant}`);
console.log(`Buyer ${buyer.address} | Relayer ${relayer.address}`);
console.log(`Buyer tUSD8 balance: ${formatUnits(await client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [buyer.address] }), decimals)}`);

if (mode === "run") {
  const state = issueInvoices();
  console.log("Invoices issued:");
  for (const inv of state.invoices) console.log(`  ${inv.no}  ${inv.memo}  ${inv.price} tUSD8  order ${inv.orderId}`);
  console.log("Paying...");
  for (const inv of state.invoices) {
    if (inv.mode === "gasless") inv.payTx = await payGasless(inv);
    else if (inv.mode === "shortpay") inv.payTx = await payShort(inv);
    saveState(state);
  }
  await reconcile(state);
} else if (mode === "reconcile") {
  const state = loadState();
  if (!state) {
    console.error("No state file; run `node agent.mjs run` first.");
    process.exit(1);
  }
  await reconcile(state);
} else {
  console.error(`Unknown mode "${mode}" (use run | reconcile).`);
  process.exit(1);
}
