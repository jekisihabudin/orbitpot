//! OrbitPot — arisan / patungan (community savings pot) escrow on Stellar.
//!
//! Anyone opens a pot with a goal and a deadline. Donors contribute the
//! native asset (XLM, via its Stellar Asset Contract) into escrow held by
//! this contract. If the goal is met, the creator claims the full raised
//! amount (claim stays possible after the deadline). If the deadline passes
//! with the goal unmet, each donor refunds their own contribution in full.
//! Contributions may exceed the goal; the creator claims everything raised,
//! so once the goal is met donors can no longer withdraw. That trade-off is
//! deliberate (no partial refunds) and disclosed in the README.
//!
//! Honest status: concept adapted from the author's earlier Gno.land
//! project "Tavern Pot"; this Soroban implementation was written fresh
//! during the Stellar Hacks: Full Orbit hackathon period. Testnet only,
//! not audited.
//!
//! STATUS: compiled and unit-tested locally on 14 Dec 2026 against
//! soroban-sdk 23.5.3 (24/24 tests pass); NOT deployed yet. Remaining
//! VERIFY comments cover deploy-time/network behaviour only (see README).

#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env,
    String,
};

/// One community pot. Amounts are in stroops (1 XLM = 10^7 stroops) when
/// the token is the native XLM SAC; the contract itself is unit-agnostic.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pot {
    pub creator: Address,
    pub title: String,
    pub goal: i128,
    pub raised: i128,
    pub deadline: u64,
    pub claimed: bool,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    /// Address of the token (native XLM SAC), set once in the constructor.
    Token,
    /// Next pot id / total number of pots created.
    Count,
    /// Pot by id.
    Pot(u64),
    /// Contribution of one donor to one pot: (pot_id, donor) -> i128.
    Donor(u64, Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    TitleEmpty = 1,
    GoalNotPositive = 2,
    DeadlineInPast = 3,
    AmountNotPositive = 4,
    PotNotFound = 5,
    /// Contribute attempted after the deadline or after claim.
    PotClosed = 6,
    GoalNotMet = 7,
    /// Reserved: non-creator claim is currently rejected by require_auth
    /// on the stored creator address, not by returning this variant.
    NotCreator = 8,
    AlreadyClaimed = 9,
    DeadlineNotPassed = 10,
    GoalAlreadyMet = 11,
    NoContribution = 12,
    /// Arithmetic overflow (defensive; unreachable with real XLM supply).
    Overflow = 13,
    /// Title longer than MAX_TITLE_LEN bytes.
    TitleTooLong = 14,
}

/// Upper bound on pot title size, so one pot cannot bloat persistent
/// storage (and every future read of it) with an unbounded string.
const MAX_TITLE_LEN: u32 = 128;

// Persistent-entry TTL policy: bump when remaining TTL drops below the
// threshold, extending to ~500k ledgers (~29 days at ~5s/ledger).
// extend_ttl compiles against soroban-sdk 23.5.3; VERIFY at deploy:
// exact semantics and max TTL on the target network protocol version.
const TTL_THRESHOLD: u32 = 100_000;
const TTL_EXTEND_TO: u32 = 500_000;

#[contract]
pub struct OrbitPot;

#[contractimpl]
impl OrbitPot {
    /// Stores the token address (native XLM SAC on the target network).
    /// Immutable after deploy: there is no setter.
    ///
    /// `__constructor` verified in unit tests via
    /// `env.register(OrbitPot, (token_id,))` (soroban-sdk 23.5.3).
    /// VERIFY at deploy: CLI argument passing
    /// (`stellar contract deploy ... -- --token <id>`).
    pub fn __constructor(env: Env, token: Address) {
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::Count, &0u64);
        Self::bump_instance_ttl(&env);
    }

    /// Opens a new pot and returns its id (0, 1, 2, ...).
    /// `deadline` is a Unix timestamp in seconds and must be in the future.
    pub fn create_pot(
        env: Env,
        creator: Address,
        title: String,
        goal: i128,
        deadline: u64,
    ) -> Result<u64, Error> {
        creator.require_auth();
        if title.len() > MAX_TITLE_LEN {
            return Err(Error::TitleTooLong);
        }
        // Whitespace-only is empty for every reader of the pot: a pot
        // titled "   " passed the len==0 check and showed up blank in
        // listings/summaries. ASCII whitespace bytes only; any other
        // byte (incl. multibyte UTF-8) counts as content.
        let mut buf = [0u8; MAX_TITLE_LEN as usize];
        let title_bytes = &mut buf[..title.len() as usize];
        title.copy_into_slice(title_bytes);
        if title_bytes
            .iter()
            .all(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
        {
            return Err(Error::TitleEmpty);
        }
        if goal <= 0 {
            return Err(Error::GoalNotPositive);
        }
        if deadline <= env.ledger().timestamp() {
            return Err(Error::DeadlineInPast);
        }

        let count: u64 = env
            .storage()
            .instance()
            .get(&DataKey::Count)
            .unwrap_or(0);
        let pot_id = count;

        let pot = Pot {
            creator: creator.clone(),
            title,
            goal,
            raised: 0,
            deadline,
            claimed: false,
        };
        let next_count = count.checked_add(1).ok_or(Error::Overflow)?;
        Self::save_pot(&env, pot_id, &pot);
        env.storage().instance().set(&DataKey::Count, &next_count);
        Self::bump_instance_ttl(&env);

        // NOTE: events().publish is deprecated in soroban-sdk 23.5.3 in
        // favour of #[contractevent]; it still compiles/works (warning
        // only). Migrate before any SDK upgrade past 23.
        env.events().publish(
            (symbol_short!("created"), pot_id),
            (creator, goal, deadline),
        );
        Ok(pot_id)
    }

    /// Contributes `amount` from `donor` into the pot's escrow.
    /// Allowed while the pot is unclaimed and the deadline has not been
    /// reached (`now < deadline`). May push `raised` above the goal.
    pub fn contribute(
        env: Env,
        donor: Address,
        pot_id: u64,
        amount: i128,
    ) -> Result<(), Error> {
        let mut pot = Self::load_pot(&env, pot_id)?;
        if pot.claimed || env.ledger().timestamp() >= pot.deadline {
            return Err(Error::PotClosed);
        }
        donor.require_auth();
        if amount <= 0 {
            return Err(Error::AmountNotPositive);
        }

        let new_raised = pot.raised.checked_add(amount).ok_or(Error::Overflow)?;
        let donor_key = DataKey::Donor(pot_id, donor.clone());
        let previous: i128 = env
            .storage()
            .persistent()
            .get(&donor_key)
            .unwrap_or(0);
        let new_donor_total = previous.checked_add(amount).ok_or(Error::Overflow)?;

        // Checks-effects-interactions, same as claim/refund: record the
        // contribution before the external token call. Soroban invocation
        // is atomic, so if the transfer fails nothing here persists either.
        pot.raised = new_raised;
        Self::save_pot(&env, pot_id, &pot);
        env.storage()
            .persistent()
            .set(&donor_key, &new_donor_total);
        env.storage()
            .persistent()
            .extend_ttl(&donor_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::bump_instance_ttl(&env);

        Self::token_client(&env).transfer(
            &donor,
            &env.current_contract_address(),
            &amount,
        );

        env.events()
            .publish((symbol_short!("contrib"), pot_id), (donor, amount));
        Ok(())
    }

    /// Creator claims the full `raised` amount once the goal is met.
    /// Claim remains possible after the deadline; refunds are blocked once
    /// the goal is met, so there is no claim/refund race.
    /// Only the pot's creator can claim (enforced via require_auth on the
    /// stored creator address; a caller who is not the creator cannot
    /// produce that authorization).
    pub fn claim(env: Env, pot_id: u64) -> Result<(), Error> {
        let mut pot = Self::load_pot(&env, pot_id)?;
        if pot.claimed {
            return Err(Error::AlreadyClaimed);
        }
        if pot.raised < pot.goal {
            return Err(Error::GoalNotMet);
        }
        pot.creator.require_auth();

        let amount = pot.raised;
        // Checks-effects-interactions: mark claimed before paying out.
        pot.claimed = true;
        Self::save_pot(&env, pot_id, &pot);
        Self::bump_instance_ttl(&env);

        Self::token_client(&env).transfer(
            &env.current_contract_address(),
            &pot.creator,
            &amount,
        );

        env.events().publish(
            (symbol_short!("claimed"), pot_id),
            (pot.creator.clone(), amount),
        );
        Ok(())
    }

    /// Donor refunds their full contribution after the deadline, but only
    /// if the goal was not met. Zeroes the donor entry before paying out,
    /// so a second refund fails with NoContribution.
    pub fn refund(env: Env, donor: Address, pot_id: u64) -> Result<(), Error> {
        let mut pot = Self::load_pot(&env, pot_id)?;
        if pot.claimed {
            return Err(Error::AlreadyClaimed);
        }
        if env.ledger().timestamp() < pot.deadline {
            return Err(Error::DeadlineNotPassed);
        }
        if pot.raised >= pot.goal {
            return Err(Error::GoalAlreadyMet);
        }
        let donor_key = DataKey::Donor(pot_id, donor.clone());
        let amount: i128 = env
            .storage()
            .persistent()
            .get(&donor_key)
            .unwrap_or(0);
        if amount <= 0 {
            return Err(Error::NoContribution);
        }
        donor.require_auth();

        // Checks-effects-interactions: clear the entry and reduce `raised`
        // (invariant: raised == escrow still held for this pot) before
        // transferring out.
        pot.raised = pot.raised.checked_sub(amount).ok_or(Error::Overflow)?;
        env.storage().persistent().set(&donor_key, &0i128);
        Self::save_pot(&env, pot_id, &pot);
        Self::bump_instance_ttl(&env);

        Self::token_client(&env).transfer(
            &env.current_contract_address(),
            &donor,
            &amount,
        );

        env.events()
            .publish((symbol_short!("refunded"), pot_id), (donor, amount));
        Ok(())
    }

    /// Returns the pot, or PotNotFound. Read-only; no auth.
    pub fn get_pot(env: Env, pot_id: u64) -> Result<Pot, Error> {
        Self::load_pot(&env, pot_id)
    }

    /// Returns one donor's recorded contribution (0 if none, including
    /// for a pot id that does not exist). Read-only: deliberately does
    /// not extend TTL, so it stays usable in simulation/read-only calls.
    pub fn get_donor(env: Env, pot_id: u64, donor: Address) -> i128 {
        let key = DataKey::Donor(pot_id, donor);
        env.storage().persistent().get(&key).unwrap_or(0)
    }

    /// Total number of pots ever created (also the next pot id).
    pub fn pot_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::Count)
            .unwrap_or(0)
    }
}

impl OrbitPot {
    /// Loads a pot without touching TTL, so `get_pot` stays read-only
    /// (usable via simulation). Mutations bump the pot entry's TTL via
    /// `save_pot`. Note: a pot left untouched past its TTL is archived
    /// by the network and must be restored before claim/refund; the
    /// ~29-day extend window is meant to keep that out of normal use.
    /// VERIFY on network: archived-entry read behaviour (get returns
    /// None vs host error) in the deployed protocol version.
    fn load_pot(env: &Env, pot_id: u64) -> Result<Pot, Error> {
        let key = DataKey::Pot(pot_id);
        env.storage()
            .persistent()
            .get(&key)
            .ok_or(Error::PotNotFound)
    }

    /// Instance storage holds Token + Count; if it archives, the whole
    /// contract stops working until restored. Bump it on every mutation,
    /// not just create_pot, so an active contract never lapses.
    fn bump_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn save_pot(env: &Env, pot_id: u64, pot: &Pot) {
        let key = DataKey::Pot(pot_id);
        env.storage().persistent().set(&key, pot);
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    fn token_client(env: &Env) -> token::Client<'_> {
        let token_addr: Address = env
            .storage()
            .instance()
            .get(&DataKey::Token)
            .expect("token address set in constructor");
        token::Client::new(env, &token_addr)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke};
    use soroban_sdk::{IntoVal, String};

    const NOW: u64 = 1_700_000_000;

    /// Fresh env with a test Stellar Asset Contract and OrbitPot deployed
    /// against it. Returns (env, orbitpot_id, token_id).
    ///
    /// Testutils API verified against soroban-sdk 23.5.3 (14 Dec 2026):
    /// - `env.register(OrbitPot, (token_id,))` constructor-arg form
    ///   (older SDKs: `env.register_contract(None, OrbitPot)`).
    /// - `env.register_stellar_asset_contract_v2(admin)` name and the
    ///   returned handle's `.address()` accessor.
    /// - `try_*` client methods: verified on soroban-sdk 23.5.3 that
    ///   contract errors assert as `Err(Ok(Error::...))`.
    fn setup() -> (Env, Address, Address) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);

        let admin = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(admin).address();
        let contract_id = env.register(OrbitPot, (token_id.clone(),));
        (env, contract_id, token_id)
    }

    fn mint(env: &Env, token_id: &Address, to: &Address, amount: i128) {
        token::StellarAssetClient::new(env, token_id).mint(to, &amount);
    }

    fn balance(env: &Env, token_id: &Address, who: &Address) -> i128 {
        token::Client::new(env, token_id).balance(who)
    }

    fn title(env: &Env) -> String {
        String::from_str(env, "Arisan RT 05")
    }

    // Matrix 1: create two pots, ids increment, fields exact, count = 2.
    #[test]
    fn create_two_pots_ids_and_fields() {
        let (env, contract_id, _token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);

        let id0 = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        let id1 = client.create_pot(&creator, &title(&env), &50, &(NOW + 7200));
        assert_eq!(id0, 0);
        assert_eq!(id1, 1);
        assert_eq!(client.pot_count(), 2);

        let pot = client.get_pot(&0);
        assert_eq!(pot.creator, creator);
        assert_eq!(pot.title, title(&env));
        assert_eq!(pot.goal, 100);
        assert_eq!(pot.raised, 0);
        assert_eq!(pot.deadline, NOW + 3600);
        assert!(!pot.claimed);
    }

    // Matrix 2: two donors reach the goal; raised/get_donor/escrow exact.
    #[test]
    fn contribute_two_donors_reaches_goal() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor_a = Address::generate(&env);
        let donor_b = Address::generate(&env);
        mint(&env, &token_id, &donor_a, 100);
        mint(&env, &token_id, &donor_b, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor_a, &pot_id, &60);
        client.contribute(&donor_b, &pot_id, &40);

        let pot = client.get_pot(&pot_id);
        assert_eq!(pot.raised, 100);
        assert_eq!(client.get_donor(&pot_id, &donor_a), 60);
        assert_eq!(client.get_donor(&pot_id, &donor_b), 40);
        assert_eq!(balance(&env, &token_id, &contract_id), 100);
        assert_eq!(balance(&env, &token_id, &donor_a), 40);
        assert_eq!(balance(&env, &token_id, &donor_b), 60);
    }

    // Matrix 3: claim after goal met pays creator in full, escrow empties.
    #[test]
    fn claim_success_pays_creator_in_full() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &100);
        client.claim(&pot_id);

        assert_eq!(balance(&env, &token_id, &creator), 100);
        assert_eq!(balance(&env, &token_id, &contract_id), 0);
        assert!(client.get_pot(&pot_id).claimed);
    }

    // Matrix 4a: claim before goal met -> GoalNotMet.
    #[test]
    fn claim_rejected_goal_not_met() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &40);

        assert_eq!(
            client.try_claim(&pot_id),
            Err(Ok(Error::GoalNotMet))
        );
    }

    // Matrix 4b: claim authorized by a non-creator fails auth, because
    // claim requires the stored creator's authorization.
    // MockAuth/MockAuthInvoke shapes verified on soroban-sdk 23.5.3.
    #[test]
    fn claim_rejected_non_creator_auth() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let stranger = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &100);

        // Only the stranger authorizes this claim invocation.
        env.mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &contract_id,
                fn_name: "claim",
                args: (pot_id,).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert!(client.try_claim(&pot_id).is_err());
        assert!(!client.get_pot(&pot_id).claimed);
    }

    // Matrix 4c: second claim -> AlreadyClaimed.
    #[test]
    fn claim_rejected_second_time() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &100);
        client.claim(&pot_id);

        assert_eq!(
            client.try_claim(&pot_id),
            Err(Ok(Error::AlreadyClaimed))
        );
    }

    // Matrix 5: refund after deadline with goal unmet returns full amount,
    // raised drops, donor entry zeroed.
    #[test]
    fn refund_success_after_deadline_goal_unmet() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &30);
        env.ledger().set_timestamp(NOW + 3601);
        client.refund(&donor, &pot_id);

        assert_eq!(balance(&env, &token_id, &donor), 100);
        assert_eq!(balance(&env, &token_id, &contract_id), 0);
        assert_eq!(client.get_pot(&pot_id).raised, 0);
        assert_eq!(client.get_donor(&pot_id, &donor), 0);
    }

    // Matrix 6a: refund before deadline -> DeadlineNotPassed.
    #[test]
    fn refund_rejected_before_deadline() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &30);

        assert_eq!(
            client.try_refund(&donor, &pot_id),
            Err(Ok(Error::DeadlineNotPassed))
        );
    }

    // Matrix 6b: refund after deadline but goal met -> GoalAlreadyMet.
    #[test]
    fn refund_rejected_goal_already_met() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &100);
        env.ledger().set_timestamp(NOW + 3601);

        assert_eq!(
            client.try_refund(&donor, &pot_id),
            Err(Ok(Error::GoalAlreadyMet))
        );
    }

    // Matrix 6c: refund by an address that never contributed ->
    // NoContribution.
    #[test]
    fn refund_rejected_stranger() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        let stranger = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &30);
        env.ledger().set_timestamp(NOW + 3601);

        assert_eq!(
            client.try_refund(&stranger, &pot_id),
            Err(Ok(Error::NoContribution))
        );
    }

    // Matrix 7: contribute after deadline -> PotClosed.
    #[test]
    fn contribute_rejected_after_deadline() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        env.ledger().set_timestamp(NOW + 3601);

        assert_eq!(
            client.try_contribute(&donor, &pot_id, &10),
            Err(Ok(Error::PotClosed))
        );
    }

    // Matrix 8: create validation — empty title, zero goal, past deadline.
    #[test]
    fn create_rejected_invalid_inputs() {
        let (env, contract_id, _token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let empty = String::from_str(&env, "");

        assert_eq!(
            client.try_create_pot(&creator, &empty, &100, &(NOW + 3600)),
            Err(Ok(Error::TitleEmpty))
        );
        assert_eq!(
            client.try_create_pot(&creator, &title(&env), &0, &(NOW + 3600)),
            Err(Ok(Error::GoalNotPositive))
        );
        assert_eq!(
            client.try_create_pot(&creator, &title(&env), &100, &NOW),
            Err(Ok(Error::DeadlineInPast))
        );
        assert_eq!(client.pot_count(), 0);
    }

    // Matrix 9: second refund -> NoContribution (no double-spend).
    #[test]
    fn refund_rejected_second_time() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &30);
        env.ledger().set_timestamp(NOW + 3601);
        client.refund(&donor, &pot_id);

        assert_eq!(
            client.try_refund(&donor, &pot_id),
            Err(Ok(Error::NoContribution))
        );
        assert_eq!(balance(&env, &token_id, &donor), 100);
    }

    // Matrix 10: claim after the deadline still succeeds when the goal was
    // met (design decision #2 in SCAFFOLD.md).
    #[test]
    fn claim_success_after_deadline_goal_met() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &100);
        env.ledger().set_timestamp(NOW + 7200);
        client.claim(&pot_id);

        assert_eq!(balance(&env, &token_id, &creator), 100);
        assert!(client.get_pot(&pot_id).claimed);
    }

    // Extra: over-goal contributions are accepted and fully claimed
    // (design decision #3 in SCAFFOLD.md).
    #[test]
    fn contribute_over_goal_then_claim_all() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 200);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &150);
        assert_eq!(client.get_pot(&pot_id).raised, 150);
        client.claim(&pot_id);
        assert_eq!(balance(&env, &token_id, &creator), 150);
    }

    // Extra: zero/negative contribution -> AmountNotPositive;
    // unknown pot -> PotNotFound on read and write paths.
    #[test]
    fn contribute_rejected_bad_amount_and_unknown_pot() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        assert_eq!(
            client.try_contribute(&donor, &pot_id, &0),
            Err(Ok(Error::AmountNotPositive))
        );
        assert_eq!(
            client.try_contribute(&donor, &99, &10),
            Err(Ok(Error::PotNotFound))
        );
        assert_eq!(client.try_get_pot(&99), Err(Ok(Error::PotNotFound)));
        assert_eq!(client.get_donor(&99, &donor), 0);
    }

    // Extra: contribute after claim -> PotClosed, even before deadline.
    #[test]
    fn contribute_rejected_after_claim() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 200);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &100);
        client.claim(&pot_id);

        assert_eq!(
            client.try_contribute(&donor, &pot_id, &10),
            Err(Ok(Error::PotClosed))
        );
    }

    // Extra (static review 12 Dec): refund after a successful claim ->
    // AlreadyClaimed, not GoalAlreadyMet, and no second payout.
    #[test]
    fn refund_rejected_after_claim() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &100);
        client.claim(&pot_id);
        env.ledger().set_timestamp(NOW + 3601);

        assert_eq!(
            client.try_refund(&donor, &pot_id),
            Err(Ok(Error::AlreadyClaimed))
        );
        assert_eq!(balance(&env, &token_id, &donor), 0);
        assert_eq!(balance(&env, &token_id, &creator), 100);
    }

    // Extra (static review 12 Dec): deadline boundary is exact —
    // contribute at `now == deadline` is closed, refund at
    // `now == deadline` is open. No gap, no overlap.
    #[test]
    fn deadline_boundary_contribute_closed_refund_open() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_id, &30);
        env.ledger().set_timestamp(NOW + 3600);

        assert_eq!(
            client.try_contribute(&donor, &pot_id, &10),
            Err(Ok(Error::PotClosed))
        );
        client.refund(&donor, &pot_id);
        assert_eq!(balance(&env, &token_id, &donor), 100);
    }

    // Extra (static review 12 Dec): repeat contributions from one donor
    // accumulate; two donors refunding in full empties the escrow and
    // zeroes `raised` (invariant: raised == escrow held for the pot).
    #[test]
    fn repeat_contributions_and_multi_donor_refund() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor_a = Address::generate(&env);
        let donor_b = Address::generate(&env);
        mint(&env, &token_id, &donor_a, 100);
        mint(&env, &token_id, &donor_b, 100);

        let pot_id = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor_a, &pot_id, &20);
        client.contribute(&donor_a, &pot_id, &25);
        client.contribute(&donor_b, &pot_id, &15);
        assert_eq!(client.get_donor(&pot_id, &donor_a), 45);
        assert_eq!(client.get_pot(&pot_id).raised, 60);
        assert_eq!(balance(&env, &token_id, &contract_id), 60);

        env.ledger().set_timestamp(NOW + 3601);
        client.refund(&donor_a, &pot_id);
        assert_eq!(client.get_pot(&pot_id).raised, 15);
        client.refund(&donor_b, &pot_id);
        assert_eq!(client.get_pot(&pot_id).raised, 0);
        assert_eq!(balance(&env, &token_id, &contract_id), 0);
        assert_eq!(balance(&env, &token_id, &donor_a), 100);
        assert_eq!(balance(&env, &token_id, &donor_b), 100);
    }

    // Extra (static review 12 Dec): over-long title -> TitleTooLong.
    #[test]
    fn create_rejected_title_too_long() {
        let (env, contract_id, _token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let long = String::from_str(
            &env,
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );
        assert_eq!(
            client.try_create_pot(&creator, &long, &100, &(NOW + 3600)),
            Err(Ok(Error::TitleTooLong))
        );
        assert_eq!(client.pot_count(), 0);
    }

    // Extra (static review 12 Dec malam): negative goal/amount hit the
    // same <= 0 guards as zero; title exactly at the 128-byte cap is
    // accepted (cap is >, not >=).
    #[test]
    fn negative_inputs_and_title_at_cap() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 100);
        let at_cap = String::from_str(&env, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(at_cap.len(), 128);
        assert_eq!(
            client.try_create_pot(&creator, &title(&env), &-5, &(NOW + 3600)),
            Err(Ok(Error::GoalNotPositive))
        );
        let pot_id = client.create_pot(&creator, &at_cap, &100, &(NOW + 3600));
        assert_eq!(
            client.try_contribute(&donor, &pot_id, &-10),
            Err(Ok(Error::AmountNotPositive))
        );
        assert_eq!(client.get_pot(&pot_id).raised, 0);
    }

    // Extra (static review 12 Dec malam): two pots are independent —
    // claiming pot A does not touch pot B escrow, and pot B can still
    // refund after its deadline. Guards against pot_id mix-ups in the
    // Donor/Pot storage keys.
    #[test]
    fn two_pots_independent_claim_and_refund() {
        let (env, contract_id, token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        let donor = Address::generate(&env);
        mint(&env, &token_id, &donor, 200);
        let pot_a = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        let pot_b = client.create_pot(&creator, &title(&env), &100, &(NOW + 3600));
        client.contribute(&donor, &pot_a, &100);
        client.contribute(&donor, &pot_b, &30);
        client.claim(&pot_a);
        assert_eq!(balance(&env, &token_id, &contract_id), 30);
        assert!(!client.get_pot(&pot_b).claimed);
        env.ledger().set_timestamp(NOW + 3601);
        client.refund(&donor, &pot_b);
        assert_eq!(balance(&env, &token_id, &contract_id), 0);
        assert_eq!(balance(&env, &token_id, &creator), 100);
        assert_eq!(balance(&env, &token_id, &donor), 100);
    }

    // Extra (audit 14 Dec malam): whitespace-only title is TitleEmpty,
    // not a blank-titled pot; a title with real content plus spaces is
    // still accepted verbatim.
    #[test]
    fn create_rejected_whitespace_only_title() {
        let (env, contract_id, _token_id) = setup();
        let client = OrbitPotClient::new(&env, &contract_id);
        let creator = Address::generate(&env);
        for blank in ["   ", "\t\n", " \r "] {
            assert_eq!(
                client.try_create_pot(
                    &creator,
                    &String::from_str(&env, blank),
                    &100,
                    &(NOW + 3600)
                ),
                Err(Ok(Error::TitleEmpty))
            );
        }
        assert_eq!(client.pot_count(), 0);
        let pot_id = client.create_pot(
            &creator,
            &String::from_str(&env, "  Arisan  "),
            &100,
            &(NOW + 3600),
        );
        assert_eq!(client.get_pot(&pot_id).title, String::from_str(&env, "  Arisan  "));
    }
}
