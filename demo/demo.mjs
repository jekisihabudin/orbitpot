#!/usr/bin/env node
// OrbitPot one-command testnet demo.
//
// Runs the full claim cycle and the full refund cycle against a deployed
// OrbitPot contract on Stellar testnet and prints every transaction hash
// with an explorer link, so anyone can verify the run without trusting
// this script's output.
//
// Usage:
//   ORBITPOT_CONTRACT_ID=<contract id> npm run demo
// Optional env:
//   STELLAR_RPC_URL   Soroban RPC endpoint (default: public testnet RPC)
//
// No secrets in the repo: the three demo keypairs are generated at runtime
// and funded by Friendbot (testnet only, no real funds). Secret keys are
// never printed.
//
// STATUS: written before deploy; never run yet. Items flagged VERIFY must
// be checked against the pinned @stellar/stellar-sdk version and the live
// testnet at first run (see README "Belum terverifikasi").

import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import {
  assertDonorAmount,
  assertPotState,
  isValidContractIdFormat,
  parseLedgerCloseTime,
  rpcUrlDisplay,
  rpcUrlError,
  REFUND_POT_DEADLINE_SECONDS,
  requirePotId,
  retry,
} from "./lib.mjs";

const CONTRACT_ID = process.env.ORBITPOT_CONTRACT_ID;
const RPC_URL =
  process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const NETWORK_PASSPHRASE = Networks.TESTNET;
const FRIENDBOT_URL = "https://friendbot.stellar.org";
// VERIFY at first run: explorer URL format for testnet transactions.
const EXPLORER_TX = (hash) =>
  `https://stellar.expert/explorer/testnet/tx/${hash}`;

const STROOPS_PER_XLM = 10_000_000n;
const xlm = (n) => BigInt(n) * STROOPS_PER_XLM;

if (!CONTRACT_ID) {
  console.error(
    "ERROR: set ORBITPOT_CONTRACT_ID to the deployed testnet contract id.\n" +
      "Example: ORBITPOT_CONTRACT_ID=C... npm run demo",
  );
  process.exit(1);
}
// Fail fast on a mistyped/pasted-wrong id instead of an obscure RPC error.
if (!isValidContractIdFormat(CONTRACT_ID)) {
  console.error(
    "ERROR: ORBITPOT_CONTRACT_ID does not look like a Stellar contract id " +
      "(expected C followed by 55 base32 characters).",
  );
  process.exit(1);
}
// This demo is testnet-only (Friendbot-funded throwaway keys). Refuse an
// RPC URL that names mainnet/public so a copy-pasted env cannot point the
// script at real funds. (A public-testnet endpoint is still testnet.)
const rpcError = rpcUrlError(RPC_URL);
if (rpcError) {
  console.error(`ERROR: ${rpcError}`);
  process.exit(1);
}

const server = new rpc.Server(RPC_URL);
const contract = new Contract(CONTRACT_ID);
const txLog = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fundWithFriendbot(keypair, label) {
  const url = `${FRIENDBOT_URL}?addr=${encodeURIComponent(keypair.publicKey())}`;
  let funded = false;
  for (let attempt = 1; attempt <= 3 && !funded; attempt++) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        funded = true;
        console.log(`funded ${label}: ${keypair.publicKey()}`);
      } else {
        console.warn(
          `Friendbot attempt ${attempt} for ${label}: HTTP ${res.status}`,
        );
      }
    } catch (err) {
      console.warn(`Friendbot attempt ${attempt} for ${label}: ${err.message}`);
    }
    if (!funded) await sleep(3000 * attempt);
  }
  if (!funded) throw new Error(`Friendbot funding failed for ${label}`);
  // Friendbot success does not mean the Soroban RPC has ingested the
  // funding transaction yet; getAccount would throw "account not found"
  // on the first invoke. Wait until the RPC sees the account.
  await retry(() => server.getAccount(keypair.publicKey()), {
    attempts: 30,
    delayMs: 2000,
  });
}

// Builds, simulates, assembles, signs, sends one contract invocation and
// polls until it succeeds or fails. Returns { hash, result } where result
// is the native JS value of the return ScVal (undefined for unit returns).
// VERIFY at first run: rpc.Server / assembleTransaction / getTransaction
// API shapes in the pinned SDK version.
async function invoke(signer, label, method, args) {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(120)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label} (${method}) simulation failed: ${sim.error}`);
  }
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);

  // Soroban RPC can answer TRY_AGAIN_LATER (mempool/ledger busy): resend
  // the same prepared envelope instead of failing the whole demo.
  // VERIFY at first run: sendTransaction status values in pinned SDK
  // (expected "PENDING", "DUPLICATE" for an already-known tx, or
  // "TRY_AGAIN_LATER" / "ERROR").
  const sent = await retry(() => server.sendTransaction(prepared), {
    attempts: 10,
    delayMs: 3000,
    shouldRetry: (r) => r.status === "TRY_AGAIN_LATER",
  });
  if (sent.status === "ERROR") {
    throw new Error(
      `${label} (${method}) send failed: ${JSON.stringify(sent.errorResult)}`,
    );
  }
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
    throw new Error(
      `${label} (${method}) unexpected send status: ${sent.status}`,
    );
  }
  const hash = sent.hash;

  const deadlineMs = Date.now() + 120_000;
  for (;;) {
    let got;
    try {
      got = await server.getTransaction(hash);
    } catch (err) {
      // Transient RPC failure: the tx may still land; keep polling
      // until the deadline instead of aborting the demo.
      if (Date.now() > deadlineMs) {
        throw new Error(
          `${label} (${method}) timed out waiting (last RPC error: ${err.message}), tx=${hash}`,
        );
      }
      await sleep(2000);
      continue;
    }
    if (got.status === "SUCCESS") {
      const result =
        got.returnValue !== undefined
          ? scValToNative(got.returnValue)
          : undefined;
      txLog.push({ label, method, hash });
      console.log(`${label}: ${method} ok  tx=${hash}`);
      console.log(`  ${EXPLORER_TX(hash)}`);
      return { hash, result };
    }
    if (got.status === "FAILED") {
      throw new Error(`${label} (${method}) failed on-chain, tx=${hash}`);
    }
    if (Date.now() > deadlineMs) {
      throw new Error(`${label} (${method}) timed out waiting, tx=${hash}`);
    }
    await sleep(2000);
  }
}

// Read-only getter via simulation (no transaction submitted). Simulation
// still needs an existing source account, hence the funded signer param.
async function readAs(signer, method, args) {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${method} simulation failed: ${sim.error}`);
  }
  // VERIFY at first run: sim.result.retval shape; struct return decodes to
  // a plain object via scValToNative.
  if (!sim.result || sim.result.retval === undefined) {
    throw new Error(`${method} simulation returned no value`);
  }
  return scValToNative(sim.result.retval);
}
const readPotAs = (signer, potId) =>
  readAs(signer, "get_pot", [nativeToScVal(potId, { type: "u64" })]);
const readDonorAs = (signer, potId, donor) =>
  readAs(signer, "get_donor", [
    nativeToScVal(potId, { type: "u64" }),
    addr(donor),
  ]);

// Current ledger close time (unix seconds). Falls back to wall clock if the
// RPC response shape differs. VERIFY: getLatestLedger closeTime field.
async function ledgerNowSeconds() {
  try {
    const latest = await server.getLatestLedger();
    const closeTime = parseLedgerCloseTime(latest.closeTime);
    if (closeTime !== null) return closeTime;
  } catch {
    // fall through to wall clock
  }
  return Math.floor(Date.now() / 1000);
}

async function waitUntilLedgerTime(targetSeconds, label) {
  const deadlineMs = Date.now() + 600_000; // never wait forever
  for (;;) {
    if (Date.now() > deadlineMs) {
      throw new Error(`${label}: ledger time did not reach ${targetSeconds} within 10 minutes`);
    }
    const now = await ledgerNowSeconds();
    if (now >= targetSeconds) return;
    console.log(`${label}: ledger time ${now}, waiting for ${targetSeconds}...`);
    await sleep(5000);
  }
}

const addr = (keypair) => new Address(keypair.publicKey()).toScVal();
const u64 = (n) => nativeToScVal(BigInt(n), { type: "u64" });
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
const str = (s) => nativeToScVal(s, { type: "string" });

async function main() {
  console.log(`OrbitPot demo — contract ${CONTRACT_ID}`);
  console.log(`RPC ${rpcUrlDisplay(RPC_URL)} (testnet)\n`);

  const creator = Keypair.random();
  const donorA = Keypair.random();
  const donorB = Keypair.random();
  await fundWithFriendbot(creator, "creator");
  await fundWithFriendbot(donorA, "donor A");
  await fundWithFriendbot(donorB, "donor B");
  console.log("");

  // --- Pot 1: full claim cycle -------------------------------------------
  const now1 = await ledgerNowSeconds();
  const pot1 = await invoke(creator, "pot1", "create_pot", [
    addr(creator),
    str("Arisan RT 05"),
    i128(xlm(100)),
    u64(now1 + 3600),
  ]);
  const pot1Id = requirePotId(pot1.result, "pot1");
  console.log(`pot1 id=${pot1Id} goal=100 XLM`);

  await invoke(donorA, "pot1", "contribute", [
    addr(donorA),
    u64(pot1Id),
    i128(xlm(60)),
  ]);
  await invoke(donorB, "pot1", "contribute", [
    addr(donorB),
    u64(pot1Id),
    i128(xlm(40)),
  ]);
  await invoke(creator, "pot1", "claim", [u64(pot1Id)]);
  console.log("pot1 claimed by creator (100 XLM).\n");

  // --- Pot 2: full refund cycle ------------------------------------------
  const now2 = await ledgerNowSeconds();
  const pot2Deadline = now2 + REFUND_POT_DEADLINE_SECONDS;
  const pot2 = await invoke(creator, "pot2", "create_pot", [
    addr(creator),
    str("Patungan acara (demo refund)"),
    i128(xlm(100)),
    u64(pot2Deadline),
  ]);
  const pot2Id = requirePotId(pot2.result, "pot2");
  console.log(`pot2 id=${pot2Id} goal=100 XLM deadline=${pot2Deadline}`);

  await invoke(donorA, "pot2", "contribute", [
    addr(donorA),
    u64(pot2Id),
    i128(xlm(10)),
  ]);
  await waitUntilLedgerTime(pot2Deadline + 5, "pot2 refund");
  await invoke(donorA, "pot2", "refund", [addr(donorA), u64(pot2Id)]);
  console.log("pot2 refunded to donor A (10 XLM).\n");

  // --- Summary -------------------------------------------------------------
  const finalPot1 = assertPotState(await readPotAs(creator, pot1Id), "pot1", {
    claimed: true,
    raisedStroops: xlm(100),
    goalStroops: xlm(100),
  });
  const finalPot2 = assertPotState(await readPotAs(creator, pot2Id), "pot2", {
    claimed: false,
    raisedStroops: 0n,
    goalStroops: xlm(100),
  });
  // Claim does not zero donor records; refund must zero donor A's entry.
  assertDonorAmount(await readDonorAs(creator, pot1Id, donorA), "pot1 donor A", xlm(60));
  assertDonorAmount(await readDonorAs(creator, pot2Id, donorA), "pot2 donor A", 0n);
  console.log("final state verified: pot1 claimed (100 XLM raised), pot2 refunded (0 raised, donor entry 0).");
  const show = (v) =>
    JSON.stringify(v, (_k, val) =>
      typeof val === "bigint" ? val.toString() : val,
    );
  console.log("=== Summary ===");
  console.log(`contract: ${CONTRACT_ID}`);
  console.log(`pot ${pot1Id} final: ${show(finalPot1)}`);
  console.log(`pot ${pot2Id} final: ${show(finalPot2)}`);
  console.log("transactions:");
  for (const entry of txLog) {
    console.log(
      `  ${entry.label} ${entry.method}: ${entry.hash}\n    ${EXPLORER_TX(entry.hash)}`,
    );
  }
}

main().catch((err) => {
  console.error(`\nDEMO FAILED: ${err.message}`);
  if (txLog.length > 0) {
    console.error("transactions completed before failure:");
    for (const entry of txLog) {
      console.error(`  ${entry.label} ${entry.method}: ${entry.hash}`);
    }
  }
  process.exit(1);
});
