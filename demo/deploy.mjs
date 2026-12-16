#!/usr/bin/env node
// OrbitPot testnet deploy (Stellar TESTNET only, never mainnet).
//
// Generates a throwaway deployer keypair, funds it via Friendbot, uploads
// the contract wasm, and creates the contract with the native XLM SAC as
// the constructor `token` argument. Prints the contract ID and both
// transaction hashes. The deployer secret is never printed or stored.
//
// Usage: node deploy.mjs [path-to-orbitpot.wasm]
// Default wasm: ../target/wasm32v1-none/release/orbitpot.wasm
// Optional env: STELLAR_RPC_URL (default public testnet RPC; mainnet
// URLs are refused by the same guard the demo uses).

import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import {
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from "@stellar/stellar-sdk";
import { rpcUrlError } from "./lib.mjs";

const RPC_URL =
  process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const rpcError = rpcUrlError(RPC_URL);
if (rpcError) {
  console.error(`ERROR: ${rpcError}`);
  process.exit(1);
}
const WASM_PATH =
  process.argv[2] ?? "../target/wasm32v1-none/release/orbitpot.wasm";
const server = new rpc.Server(RPC_URL);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function submit(signer, label, operation) {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(180)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${label} simulation failed: ${sim.error}`);
  }
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  let sent = await server.sendTransaction(prepared);
  for (let i = 0; sent.status === "TRY_AGAIN_LATER" && i < 10; i++) {
    await sleep(3000);
    sent = await server.sendTransaction(prepared);
  }
  if (sent.status !== "PENDING" && sent.status !== "DUPLICATE") {
    throw new Error(`${label} send status ${sent.status}: ${JSON.stringify(sent.errorResult ?? "")}`);
  }
  const hash = sent.hash;
  const deadline = Date.now() + 180_000;
  for (;;) {
    const got = await server.getTransaction(hash).catch(() => null);
    if (got?.status === "SUCCESS") {
      console.log(`${label}: ok tx=${hash}`);
      console.log(`  https://stellar.expert/explorer/testnet/tx/${hash}`);
      return { hash, returnValue: got.returnValue };
    }
    if (got?.status === "FAILED") throw new Error(`${label} failed on-chain tx=${hash}`);
    if (Date.now() > deadline) throw new Error(`${label} timed out tx=${hash}`);
    await sleep(2000);
  }
}

async function main() {
  const wasm = readFileSync(WASM_PATH);
  const wasmHash = createHash("sha256").update(wasm).digest();
  console.log(`wasm ${WASM_PATH} ${wasm.length} bytes sha256=${wasmHash.toString("hex")}`);

  const deployer = Keypair.random();
  console.log(`deployer (throwaway, testnet): ${deployer.publicKey()}`);
  const fb = await fetch(
    `https://friendbot.stellar.org?addr=${encodeURIComponent(deployer.publicKey())}`,
  );
  if (!fb.ok) throw new Error(`Friendbot HTTP ${fb.status}`);
  for (let i = 0; ; i++) {
    try {
      await server.getAccount(deployer.publicKey());
      break;
    } catch {
      if (i > 30) throw new Error("deployer account not visible on RPC");
      await sleep(2000);
    }
  }

  await submit(deployer, "upload wasm", Operation.uploadContractWasm({ wasm }));

  const tokenId = Asset.native().contractId(Networks.TESTNET);
  console.log(`native XLM SAC (testnet): ${tokenId}`);
  const salt = randomBytes(32);
  const created = await submit(
    deployer,
    "create contract",
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash,
      salt,
      constructorArgs: [nativeToScVal(Address.fromString(tokenId), { type: "address" })],
    }),
  );
  // The create operation returns the new contract address.
  const { Address: Addr, scValToNative } = await import("@stellar/stellar-sdk");
  const contractId = Addr.fromScVal(created.returnValue).toString();
  console.log(`\nCONTRACT_ID=${contractId}`);
  console.log(`create tx=${created.hash}`);
  console.log(`Run the demo: ORBITPOT_CONTRACT_ID=${contractId} npm run demo`);
}

main().catch((err) => {
  console.error(`DEPLOY FAILED: ${err.message}`);
  process.exit(1);
});
