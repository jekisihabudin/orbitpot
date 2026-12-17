# OrbitPot — goal-based patungan pots on Stellar (not rotating arisan)

OrbitPot puts Indonesia's **patungan** (shared-cost pooling) on-chain.
It is **not a rotating arisan**: there are no turns and no rotating
payout order — one pot has one goal and one creator. Anyone opens a pot
with a goal and a deadline, friends contribute XLM into escrow held by a
Soroban contract, the creator **manually** claims the full amount once
the goal is met, and each donor can **manually** refund their own
contribution in full if the deadline passes with the goal unmet.
Nothing moves on its own: claim and refund are manual, conditional
calls (see trade-offs below).

Built for **Stellar Hacks: Full Orbit** (DoraHacks). Stellar fits this use
case: it is a payments/remittance network where small community
contributions are cheap and fast, and escrow rules that today rely on one
trusted treasurer ("bendahara") become transparent and enforced by the
contract — but payouts still require the creator/donor to call
claim/refund; they are not automatic.

Demo video (141s slide summary with narration, not a screen recording
or live rerun; tx hashes summarize the verified 17 Dec 2026 testnet run
below): https://youtu.be/8KGC15MLdyg

## Honest status (read this first)

- **Deployed and demoed on Stellar testnet (17 Dec 2026).** First build
  14 Dec 2026: rustc/cargo 1.100.1, soroban-sdk pinned `=23.5.3`
  (see `Cargo.lock`; note the ed25519-dalek 2.2.0 pin explained in
  `contracts/orbitpot/Cargo.toml`), target `wasm32v1-none`, release wasm
  23 KB at `target/wasm32v1-none/release/orbitpot.wasm`
  (sha256 `454b8cb9a08be48b48245993e23fc9c928c411263a7e2b2aa9719f93b28fb116`
  for that build — the exact wasm uploaded to testnet, see
  "Testnet deployment" below for the contract ID and tx hashes).
  Deploy was done with `demo/deploy.mjs` (`@stellar/stellar-sdk` 17.5.0,
  throwaway Friendbot-funded deployer, secret never stored) because the
  Stellar CLI's HTTP client could not reach the RPC from the build
  sandbox; the CLI equivalent commands are documented under "How to run".
- **Concept adapted, implementation new.** The pot/escrow idea is adapted
  from the author's earlier Gno.land project "Tavern Pot" (built for a
  different hackathon). The Soroban contract, tests, and demo in this repo
  were written fresh during the Stellar Hacks: Full Orbit period.
- **Testnet only. Not audited.** Do not use with real funds.
- **No frontend.** Interaction is via the demo script / Stellar CLI.
- Design trade-offs, stated plainly:
  - Contributions may exceed the goal; the creator claims everything
    raised. There are no partial refunds.
  - Once the goal is met, donors can no longer withdraw — funds are
    locked for the creator, who may claim even after the deadline.
    If the creator never claims, funds stay locked: there is no admin
    rescue, timeout sweep, or upgrade path.
  - Refunds open only after the deadline and only if the goal was missed,
    and each donor must call `refund` themselves; a donor who never
    refunds leaves their funds locked too.
  - Only `contribute` counts. XLM sent directly to the contract address
    (outside `contribute`) is not recorded for any pot and cannot be
    recovered — there is deliberately no admin sweep function.
  - Pot titles are capped at 128 bytes. Getters (`get_pot`/`get_donor`)
    are read-only and do not extend storage TTL; a pot left untouched
    past its ~29-day TTL window would need a network restore before
    claim/refund (normal active use bumps TTL on every mutation). The
    same applies to each per-donor contribution entry: a pot whose
    deadline is far beyond ~29 days with no activity in between needs a
    restore before refund — practical pots should keep deadlines within
    the TTL window or see regular contributions.
- **Tests:** 24 unit tests in `contracts/orbitpot/src/lib.rs`, **run and
  passing 24/24 on 14 Dec 2026, re-verified fresh 16 and 18 Dec 2026**
  (`cargo test -p orbitpot`; release wasm rebuilt 16 Dec with same sha256 as above).
  They cover create/contribute/claim/
  refund happy paths, every typed error except reserved `NotCreator`
  (auth-enforced) and defensive `Overflow`,
  deadline boundary, double-claim/double-refund, over-goal, multi-donor
  and multi-pot independence. Separately, 22 offline unit tests for the
  demo's guard rails (`demo/lib.test.mjs`, `cd demo && npm test`, no SDK
  or network needed) pass 22/22 (re-verified 16 and 18 Dec 2026): contract-id format, fail-closed testnet-only
  RPC guard (incl. a startup banner that never echoes credentials
  embedded in the RPC URL), ledger close-time parsing, retry behaviour
  (incl. RPC `TRY_AGAIN_LATER`), and final-state verification (the demo
  reads both pots + donor entries back and fails loudly if claimed/
  raised/refunded state does not match its summary).

## How it works

Contract: `contracts/orbitpot/src/lib.rs` (Rust, soroban-sdk). The token is
the native XLM Stellar Asset Contract (SAC), whose address is passed once
to the constructor at deploy time and can never change afterwards.

| Function | Who | What |
|---|---|---|
| `create_pot(creator, title, goal, deadline) -> u64` | creator (auth) | Opens a pot, returns its id |
| `contribute(donor, pot_id, amount)` | donor (auth) | Moves XLM donor → contract escrow, records per-donor amount |
| `claim(pot_id)` | creator only (auth) | Pays full `raised` to creator once `raised >= goal` |
| `refund(donor, pot_id)` | donor (auth) | Returns donor's full contribution after deadline if goal missed |
| `get_pot(pot_id) -> Pot` | anyone | creator, title, goal, raised, deadline, claimed |
| `get_donor(pot_id, donor) -> i128` | anyone | One donor's recorded contribution |
| `pot_count() -> u64` | anyone | Pots created so far |

Amounts are in stroops (1 XLM = 10,000,000 stroops). Deadlines are Unix
timestamps (seconds) compared against ledger time. Every action emits an
event (`created` / `contrib` / `claimed` / `refunded`). Errors are a typed
`#[contracterror]` enum (e.g. `GoalNotMet`, `PotClosed`, `NoContribution`),
and state is updated before any payout transfer
(checks-effects-interactions), so double-claim and double-refund are
rejected by construction and covered by tests.

## How to run

Prerequisites: Rust (verified with rustc/cargo 1.100.1) with the
`wasm32v1-none` target, Node 20+ (verified with Node 24). Stellar CLI
(verified 30.1.0 for the native SAC lookup) is an alternative deploy
route; the verified deploy path is `demo/deploy.mjs` below.

```bash
# 1. Unit tests (no network needed)
cargo test -p orbitpot

# 2. Build the contract wasm (verified 14 Dec 2026; `stellar contract
#    build` is the CLI equivalent once Stellar CLI is installed)
cargo build -p orbitpot --target wasm32v1-none --release

# 3. Deploy to testnet — verified path (throwaway deployer, Friendbot,
#    secret never printed or stored). Prints contract ID + tx hashes.
cd demo && npm install && node deploy.mjs && cd ..
# CLI equivalent with your own testnet-only keypair:
# stellar contract deploy \
#   --wasm target/wasm32v1-none/release/orbitpot.wasm \
#   --source <your-testnet-deployer> \
#   --network testnet \
#   -- --token <native-xlm-sac-id-on-testnet>
# native SAC id: stellar contract id asset --asset native --network testnet
# (verified 17 Dec 2026: CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC)

# 4. One-command demo: full claim cycle + full refund cycle on testnet.
#    Generates 3 throwaway keypairs, funds them via Friendbot, prints
#    every transaction hash with an explorer link. No secrets in the repo.
cd demo
ORBITPOT_CONTRACT_ID=CA2AHTQ5UFURBTNID3PRCN2UXEBLJCA7PWVM7FXZKQK2GJN4ZBMOG2FW npm run demo
```

## Testnet deployment

Deployed 17 Dec 2026 (WIB) via `demo/deploy.mjs`, wasm sha256
`454b8cb9a08be48b48245993e23fc9c928c411263a7e2b2aa9719f93b28fb116`,
constructor token = native XLM SAC
`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`.

- Contract ID: `CA2AHTQ5UFURBTNID3PRCN2UXEBLJCA7PWVM7FXZKQK2GJN4ZBMOG2FW`
  https://stellar.expert/explorer/testnet/contract/CA2AHTQ5UFURBTNID3PRCN2UXEBLJCA7PWVM7FXZKQK2GJN4ZBMOG2FW
- Upload wasm tx: `2a7ca73799d9a56e995db223198ba6456e3e68b632f90e5dd9901e4b29b45f68`
- Create contract tx: `f80dd2f01e37cd810d508cf99cd77186b519d14a294a6f61ccf091411689241f`

End-to-end demo run the same day (claim cycle pot 0, refund cycle pot 1,
final state read back and verified by the demo script):

- pot 0 create: `15210af34e656149b47a4a3ce3ccec83c5b55a8f5887aede807ee3f034307afb`
- pot 0 contribute 60 XLM: `afbbf2a3d465cef67951a71b2c653707671b80818e808abc895955306c57a897`
- pot 0 contribute 40 XLM: `ad6413948c97a30ed08ed584a3499b579285b85f2a0fa8e05788adb1860413af`
- pot 0 claim 100 XLM: `669eace6c4c5cbd03ffef026c0e363084c19d36ff3a0b2fa345c3723750c1fb5`
- pot 1 create: `bc2d39b402cbeb793cb8d864a80b1159b33ab8bebc55d9f3d115bb531a462a82`
- pot 1 contribute 10 XLM: `8841ebf865fa88b3fd35db588201945a282005a125b9066a0898997779e02d1d`
- pot 1 refund 10 XLM: `48203f447af85a064d0770b883ab8bdd36bdc1bd2c71654eeb4b030822fb165f`

All hashes are viewable at
`https://stellar.expert/explorer/testnet/tx/<hash>`.

## Belum terverifikasi / not yet verified (first-build checklist)

First-build items checked 14 Dec 2026 and deploy/demo items verified
17 Dec 2026 are ticked below:

- [x] Exact `soroban-sdk` version pinned: `=23.5.3` in
      `contracts/orbitpot/Cargo.toml`, full resolve in `Cargo.lock`
      (incl. ed25519-dalek held at 2.2.0 — a fresh resolve picks 3.0.0,
      which does not compile against soroban-env-host 23.0.1).
      Stellar CLI 30.1.0 installed 17 Dec 2026 (native SAC lookup
      verified; its HTTP client could not reach RPC from the build
      sandbox, so deploy used `demo/deploy.mjs`).
- [x] `__constructor` support in the pinned SDK (unit tests register
      with constructor args; deploy-time constructor arg verified on
      testnet 17 Dec 2026 via `demo/deploy.mjs`).
- [x] `env.events().publish(...)` compiles on soroban-sdk 23.5.3 but is
      deprecated in favour of `#[contractevent]` (4 warnings); migrate
      before upgrading past SDK 23.
- [x] Storage `extend_ttl` calls (100k threshold / 500k extend-to)
      execute without error on testnet mutations (17 Dec 2026 demo);
      long-window expiry/restore behaviour remains untested — see the
      TTL trade-off note above.
- [x] Test utils API verified on 23.5.3: `env.register(OrbitPot,
      (token_id,))`, `env.register_stellar_asset_contract_v2(admin)
      .address()`, `try_*` contract errors assert as
      `Err(Ok(Error::...))`, `MockAuth` shapes.
- [x] Native XLM SAC address on testnet, obtained from the CLI and
      cross-checked with the SDK (17 Dec 2026):
      `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`.
- [x] Demo: `@stellar/stellar-sdk` `^17.5.0` in `demo/package.json`
      (17.5.0 installed); `rpc.Server` simulate/assemble/send/poll,
      `getLatestLedger` close-time, simulation return values, Friendbot
      funding, and the full claim+refund run all verified live on
      testnet 17 Dec 2026 (tx hashes above).
- [x] `cargo test -p orbitpot` green (24/24, 14 Dec 2026);
      `cargo build -p orbitpot --target wasm32v1-none --release`
      produces the wasm at the path documented above (23 KB).
      (`stellar contract build` not used; cargo build is the verified
      path.)
- [x] Deploy to testnet, run `npm run demo` end-to-end, real contract
      ID + claim/refund tx hashes recorded above (17 Dec 2026).

## Layout

```
contracts/orbitpot/src/lib.rs   contract + unit tests
Cargo.lock                      pinned dependency resolve (keep committed)
demo/demo.mjs                   one-command testnet demo
demo/deploy.mjs                 testnet deploy (throwaway deployer)
demo/lib.mjs                    pure demo helpers (guards, retry) + lib.test.mjs
demo/package.json
README.md                       this file
AGENTS.md                       exact run instructions for reviewers/agents
LICENSE                         MIT
```

## License

MIT — see [LICENSE](LICENSE).
