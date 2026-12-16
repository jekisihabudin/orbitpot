// Pure helpers for the OrbitPot demo. Zero dependencies on purpose: these
// are unit-tested with `npm test` (node --test) without installing
// @stellar/stellar-sdk and without any network, so the demo's guard rails
// are verified even before the first testnet run.

/**
 * Stellar contract ids are StrKeys: 'C' + 55 base32 characters.
 * Format check only (no checksum): it catches mistyped/pasted-wrong ids
 * early with a clear message instead of an obscure RPC error.
 */
export function isValidContractIdFormat(id) {
  return typeof id === "string" && /^C[A-Z2-7]{55}$/.test(id);
}

/**
 * This demo is testnet-only (Friendbot-funded throwaway keys, testnet
 * passphrase). Fail closed: an RPC URL is allowed only when it
 * positively identifies as testnet (hostname or path contains
 * "testnet", e.g. https://soroban-testnet.stellar.org or a provider's
 * .../stellar_testnet path) or is a loopback endpoint (local node).
 * The old denylist let any URL that simply omitted the words
 * mainnet/public through — including a mainnet RPC endpoint that
 * doesn't spell "mainnet" in its hostname — and ignored the query
 * string, so ?network=mainnet passed too. Plain http is allowed only
 * on loopback; a remote http RPC can be tampered with in transit.
 */
export function rpcUrlError(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    // Never echo the raw value: a provider RPC URL can embed an API key
    // in userinfo, path, or query, and this message is printed to logs.
    return "STELLAR_RPC_URL is not a valid URL.";
  }
  // Hostname only in messages — same credential-leak reason as above.
  const shown = `STELLAR_RPC_URL (host: ${parsed.hostname})`;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return `${shown} must be http(s).`;
  }
  const hostname = parsed.hostname.toLowerCase();
  // Exact loopback only. The URL parser normalizes IPv4 spellings
  // (127.1, 0177.0.0.1, 2130706433) to dotted quad, so a strict
  // 127.x.x.x match is safe; a bare "127." prefix also matched remote
  // hostnames like 127.evil.com, which bypassed both the https rule
  // and the testnet-identification rule. IPv6 hostnames keep their
  // brackets in Node's URL, so "[::1]" is the loopback spelling.
  const loopback =
    hostname === "localhost" ||
    hostname === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname);
  if (parsed.protocol === "http:" && !loopback) {
    return `${shown} must be https (http is allowed only for a local node).`;
  }
  const whole = url.toLowerCase();
  if (whole.includes("mainnet")) {
    return `${shown} looks like mainnet. This demo is testnet only.`;
  }
  // A testnet-looking host/path must not override an explicit network
  // selector in the query/fragment: ?network=public (or #public) on a
  // .../testnet URL previously passed, because only hostname+path were
  // checked for "public". Inspect decoded parameter values / fragment
  // as whole tokens so an unrelated API key merely containing the
  // substring is not rejected.
  const selectors = [...parsed.searchParams.values(), parsed.hash.slice(1)]
    .map((value) => {
      try { return decodeURIComponent(value).toLowerCase(); }
      catch { return value.toLowerCase(); }
    });
  // Selector in key position (?public=1) bypassed the value check.
  // Exact key only: an innocent ?public_key=... param must stay allowed.
  const selectorKeys = [...parsed.searchParams.keys()].map((key) => {
    try { return decodeURIComponent(key).toLowerCase(); }
    catch { return key.toLowerCase(); }
  });
  // "public-testnet" is a testnet name (allowed in hostname/path above),
  // so strip it before the token check: ?network=public-testnet was
  // rejected while https://public-testnet.example.org was allowed.
  const publicToken = (value) =>
    /(?:^|[^a-z])public(?:$|[^a-z])/.test(value.replace(/public[-_.]testnet/g, ""));
  if (selectorKeys.includes("public") || selectors.some(publicToken)) {
    return `${shown} looks like the public network. This demo is testnet only.`;
  }
  // Same for an encoded mainnet selector (?network=%6dainnet): the raw
  // substring check above cannot see it, the decoded selector can.
  // Key position too (?%6dainnet=1): plain ?mainnet=1 was caught by the
  // raw substring check and encoded ?%70ublic=1 by the key check above,
  // but an encoded mainnet key slipped between the two.
  if (
    selectorKeys.includes("mainnet") ||
    selectors.some((value) => /(?:^|[^a-z])mainnet(?:$|[^a-z])/.test(value))
  ) {
    return `${shown} looks like mainnet. This demo is testnet only.`;
  }
  const haystack = `${hostname}${parsed.pathname}`.toLowerCase();
  if (haystack.includes("public") && !haystack.includes("testnet")) {
    return `${shown} looks like the public network. This demo is testnet only.`;
  }
  if (!loopback && !haystack.includes("testnet")) {
    return `${shown} does not identify as a testnet endpoint. This demo is testnet only.`;
  }
  return null;
}

/**
 * Log-safe rendering of the RPC URL: scheme + host (+port) only.
 * Provider RPC URLs routinely embed an API key in userinfo, path, or
 * query, and the demo's startup banner is exactly the output a user
 * pastes into a bug report or screenshot — printing the raw env value
 * there undid rpcUrlError's careful no-echo rule.
 */
export function rpcUrlDisplay(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "(invalid URL)";
  }
}

/**
 * Ledger close time from an RPC getLatestLedger response, as integer
 * unix seconds, or null when the field is missing/unusable. A garbage
 * string used to become NaN and flow into the pot deadline
 * (u64(NaN) throws an obscure error; the refund wait loop then spun
 * for its full 10 minutes) instead of falling back to wall clock.
 */
export function parseLedgerCloseTime(value, nowSeconds = Math.floor(Date.now() / 1000)) {
  const seconds = typeof value === "string" ? Number(value) : value;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const floored = Math.floor(seconds);
  // Sanity window: a millisecond timestamp (1000x too large) or other
  // unit drift would otherwise set the refund deadline millennia out and
  // hang the demo. Ledger time must be near wall clock; caller falls
  // back to wall clock on null. One day of slack covers clock skew.
  if (floored < nowSeconds - 86400 || floored > nowSeconds + 86400) {
    return null;
  }
  return floored;
}

/**
 * Seconds from pot creation to its deadline in the demo refund cycle.
 * Both the create_pot and the contribute transaction must LAND before the
 * deadline (contribute at/after it reverts PotClosed), and each invoke is
 * simulate + send + poll — on a slow RPC that can take tens of seconds.
 * 90s was too tight a margin for a first run; 180s still keeps the whole
 * demo to a few minutes.
 */
export const REFUND_POT_DEADLINE_SECONDS = 180;

/**
 * Retry an async operation. Retries when fn throws, or when
 * shouldRetry(result) is true (e.g. Soroban RPC sendTransaction answering
 * TRY_AGAIN_LATER). After `attempts` tries, rethrows the last error or
 * returns the last (still-retryable) result so the caller can report it.
 */
export async function retry(fn, { attempts = 5, delayMs = 2000, shouldRetry = null, sleep = defaultSleep } = {}) {
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new RangeError(`retry attempts must be a positive integer, got ${attempts}`);
  }
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const result = await fn(attempt);
      if (!shouldRetry || !shouldRetry(result) || attempt === attempts) {
        return result;
      }
    } catch (err) {
      lastError = err;
      if (attempt === attempts) throw lastError;
    }
    await sleep(delayMs);
  }
  throw lastError; // unreachable: loop returns or throws
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Validate the u64 pot id returned by create_pot. scValToNative decodes
 * u64 as BigInt in current SDKs, but tolerate a safe integer number so an
 * SDK shape change fails with a clear message here instead of an obscure
 * BigInt(undefined) throw when the id is fed into the next invocation.
 */
export function requirePotId(value, label) {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  throw new Error(
    `${label}: create_pot returned no usable pot id (got ${typeof value}); ` +
      "check the SDK return-value shape (README VERIFY list) before trusting this run",
  );
}

function stroopsOrNull(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return null;
}

/**
 * Assert the final on-chain pot state the demo claims in its summary.
 * A SUCCESS tx status alone was previously printed as "claimed/refunded"
 * without reading the pot back, so a wrong contract id / shape drift
 * could produce a confident summary of a cycle that never happened.
 * Missing fields throw too (fail closed) rather than being skipped.
 */
export function assertPotState(pot, label, { claimed, raisedStroops, goalStroops }) {
  if (!pot || typeof pot !== "object") {
    throw new Error(`${label}: get_pot returned no pot object to verify`);
  }
  if (pot.claimed !== claimed) {
    throw new Error(
      `${label}: expected claimed=${claimed}, got claimed=${String(pot.claimed)}`,
    );
  }
  // Goal was previously unchecked: a pot with the right claimed/raised
  // but a different goal (wrong contract / arg drift) still passed the
  // demo's "final state verified" summary.
  if (goalStroops !== undefined) {
    const goal = stroopsOrNull(pot.goal);
    if (goal === null || goal !== BigInt(goalStroops)) {
      throw new Error(
        `${label}: expected goal=${BigInt(goalStroops)} stroops, got ${String(pot.goal)}`,
      );
    }
  }
  const raised = stroopsOrNull(pot.raised);
  if (raised === null || raised !== BigInt(raisedStroops)) {
    throw new Error(
      `${label}: expected raised=${BigInt(raisedStroops)} stroops, got ${String(pot.raised)}`,
    );
  }
  return pot;
}

/** Assert one donor's recorded contribution (0 after a refund). */
export function assertDonorAmount(value, label, expectedStroops) {
  const amount = stroopsOrNull(value);
  if (amount === null || amount !== BigInt(expectedStroops)) {
    throw new Error(
      `${label}: expected donor amount ${BigInt(expectedStroops)} stroops, got ${String(value)}`,
    );
  }
  return amount;
}
