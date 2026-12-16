# AGENTS.md — OrbitPot run instructions

For reviewers and agents cloning this repo. Read the "Honest status"
section of README.md first: as of 17 Dec 2026 this code is **compiled,
unit-tested (cargo test 24/24, demo guard tests 22/22), deployed to
Stellar testnet, and demoed end-to-end** (contract
`CA2AHTQ5UFURBTNID3PRCN2UXEBLJCA7PWVM7FXZKQK2GJN4ZBMOG2FW`, claim +
refund tx hashes in README). Do not report success for any step you did
not actually run.

## Prerequisites

- Rust (rustup) with target `wasm32v1-none`
- Stellar CLI optional (30.1.0 verified for SAC lookup; deploy path
  below uses the Node SDK)
- Node 20+

## Run

```bash
# Unit tests (offline)
cargo test -p orbitpot

# Demo guard-rail tests (offline, no SDK install needed)
cd demo && npm test && cd ..

# Build wasm (verified; stellar contract build once CLI is installed)
cargo build -p orbitpot --target wasm32v1-none --release

# Deploy to testnet (verified path: throwaway deployer + Friendbot,
# secret never printed/stored; prints contract ID + tx hashes)
cd demo && npm install && node deploy.mjs && cd ..
# CLI equivalent: stellar contract id asset --asset native --network testnet
# then stellar contract deploy --wasm <wasm> --source <deployer>
#   --network testnet -- --token <native-sac-id>

# One-command demo (claim cycle + refund cycle, prints all tx hashes)
cd demo
ORBITPOT_CONTRACT_ID=CA2AHTQ5UFURBTNID3PRCN2UXEBLJCA7PWVM7FXZKQK2GJN4ZBMOG2FW npm run demo
```

Optional demo env: `STELLAR_RPC_URL` (default public testnet Soroban RPC).

## Rules

- Testnet only. Never deploy this to mainnet or use real funds; the
  contract is unaudited.
- No secrets in the repo: demo keypairs are generated at runtime; the
  deployer secret stays in a local file outside the repo.
- If a step fails, report the exact command and error — do not paper over
  it, and do not invent contract IDs or transaction hashes.
