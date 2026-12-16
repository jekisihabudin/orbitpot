// Offline unit tests for demo/lib.mjs — no SDK, no network.
// Run: npm test   (in demo/)
import { test } from "node:test";
import assert from "node:assert/strict";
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

const noSleep = async () => {};

test("contract id format: C + 55 base32 chars accepted", () => {
  assert.equal(isValidContractIdFormat("C" + "A".repeat(55)), true);
  assert.equal(isValidContractIdFormat("C" + "234567".repeat(9) + "2"), true);
});

test("contract id format: wrong prefix/length/alphabet rejected", () => {
  assert.equal(isValidContractIdFormat("G" + "A".repeat(55)), false); // account, not contract
  assert.equal(isValidContractIdFormat("C" + "A".repeat(54)), false);
  assert.equal(isValidContractIdFormat("C" + "A".repeat(56)), false);
  assert.equal(isValidContractIdFormat("C" + "a".repeat(55)), false); // lowercase
  assert.equal(isValidContractIdFormat("C" + "1".repeat(55)), false); // 1 not in base32
  assert.equal(isValidContractIdFormat(""), false);
  assert.equal(isValidContractIdFormat(undefined), false);
});

test("rpc url guard: testnet endpoints allowed, incl. public-testnet", () => {
  assert.equal(rpcUrlError("https://soroban-testnet.stellar.org"), null);
  assert.equal(rpcUrlError("https://public-testnet.example.org/rpc"), null);
  assert.equal(rpcUrlError("http://localhost:8000"), null);
});

test("rpc url guard: mainnet/public/garbage rejected", () => {
  assert.match(rpcUrlError("https://soroban-mainnet.example.org"), /mainnet/);
  assert.match(rpcUrlError("https://example.org/public"), /public network/);
  assert.match(rpcUrlError("not a url"), /not a valid URL/);
  assert.match(rpcUrlError("ftp://soroban-testnet.stellar.org"), /http/);
});

test("refund pot deadline leaves room for create + contribute to land", () => {
  // Each invoke is simulate+send+poll; the deadline must comfortably
  // exceed two slow invokes or contribute reverts PotClosed mid-demo.
  assert.ok(REFUND_POT_DEADLINE_SECONDS >= 180);
});

test("retry: succeeds after transient throws", async () => {
  let calls = 0;
  const result = await retry(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error("account not found (yet)");
      return "ok";
    },
    { attempts: 5, delayMs: 0, sleep: noSleep },
  );
  assert.equal(result, "ok");
  assert.equal(calls, 3);
});

test("retry: retries a retryable result (TRY_AGAIN_LATER), then returns success", async () => {
  const statuses = ["TRY_AGAIN_LATER", "TRY_AGAIN_LATER", "PENDING"];
  const sent = await retry(async () => ({ status: statuses.shift() }), {
    attempts: 10,
    delayMs: 0,
    sleep: noSleep,
    shouldRetry: (r) => r.status === "TRY_AGAIN_LATER",
  });
  assert.equal(sent.status, "PENDING");
});

test("retry: exhausting attempts rethrows the last error", async () => {
  let calls = 0;
  await assert.rejects(
    retry(
      async () => {
        calls += 1;
        throw new Error(`boom ${calls}`);
      },
      { attempts: 3, delayMs: 0, sleep: noSleep },
    ),
    /boom 3/,
  );
  assert.equal(calls, 3);
});

test("retry: exhausting attempts returns last retryable result for caller to report", async () => {
  const sent = await retry(async () => ({ status: "TRY_AGAIN_LATER" }), {
    attempts: 3,
    delayMs: 0,
    sleep: noSleep,
    shouldRetry: (r) => r.status === "TRY_AGAIN_LATER",
  });
  assert.equal(sent.status, "TRY_AGAIN_LATER");
});

test("rpc url guard: fail closed — unidentified endpoints are not testnet", () => {
  // Was: any URL omitting the words mainnet/public passed, including a
  // mainnet RPC hostname that doesn't spell "mainnet", and the query
  // string was never inspected.
  assert.match(rpcUrlError("https://soroban.stellar.org"), /does not identify as a testnet/);
  assert.match(rpcUrlError("https://example.com/rpc"), /does not identify as a testnet/);
  assert.match(rpcUrlError("https://example.com/testnet?network=mainnet"), /mainnet/);
  assert.match(rpcUrlError("http://soroban-testnet.example.org"), /https/);
  assert.equal(rpcUrlError("https://soroban-testnet.stellar.org"), null);
  assert.equal(rpcUrlError("https://rpc.example.org/stellar_testnet"), null);
  assert.equal(rpcUrlError("http://127.0.0.1:8000"), null);
});

test("rpc url guard: loopback is exact — 127.evil.com is remote, [::1] is local", () => {
  // Was: hostname.startsWith("127.") treated the remote host
  // 127.evil.com as loopback, waiving https AND testnet identification;
  // meanwhile real IPv6 loopback was rejected because Node keeps the
  // brackets in URL.hostname ("[::1]", not "::1").
  assert.match(rpcUrlError("http://127.evil.com/rpc"), /https/);
  assert.match(rpcUrlError("https://127.evil.com/rpc"), /does not identify as a testnet/);
  assert.match(rpcUrlError("https://127.0.0.1.evil.com/rpc"), /does not identify as a testnet/);
  assert.equal(rpcUrlError("http://[::1]:8000"), null);
  assert.equal(rpcUrlError("http://127.0.0.1:8000"), null);
  assert.equal(rpcUrlError("http://127.1:8000"), null); // parser-normalized loopback
});

test("rpc url guard: error messages never echo embedded credentials", () => {
  const err = rpcUrlError("https://user:hunter2@soroban-mainnet.example.org/v2/key123?api_key=key456");
  assert.match(err, /mainnet/);
  assert.doesNotMatch(err, /hunter2|key123|key456/);
  assert.doesNotMatch(rpcUrlError("not a url with secretkey789"), /secretkey789/);
});

test("retry: attempts below 1 is a clear error, not a thrown undefined", async () => {
  await assert.rejects(retry(async () => "ok", { attempts: 0, sleep: noSleep }), RangeError);
});

test("rpc url display: startup banner never echoes embedded credentials", () => {
  // The demo used to print the raw STELLAR_RPC_URL at startup, leaking
  // a provider API key from userinfo/path/query into logs/screenshots.
  const shown = rpcUrlDisplay(
    "https://user:hunter2@rpc.example.org/stellar_testnet/key123?api_key=key456",
  );
  assert.equal(shown, "https://rpc.example.org");
  assert.doesNotMatch(shown, /hunter2|key123|key456/);
  assert.equal(rpcUrlDisplay("http://localhost:8000/rpc"), "http://localhost:8000");
  assert.equal(rpcUrlDisplay("not a url"), "(invalid URL)");
});

test("ledger close time: garbage falls back instead of becoming NaN deadline", () => {
  const now = 1_765_000_000;
  assert.equal(parseLedgerCloseTime(now, now), now);
  assert.equal(parseLedgerCloseTime(String(now), now), now);
  assert.equal(parseLedgerCloseTime(now + 0.9, now), now);
  // Unit drift (ms instead of s) and stale times fall back, not hang.
  assert.equal(parseLedgerCloseTime(now * 1000, now), null);
  assert.equal(parseLedgerCloseTime(now - 90000, now), null);
  for (const bad of ["garbage", "", 0, -5, NaN, Infinity, null, undefined, {}]) {
    assert.equal(parseLedgerCloseTime(bad), null, String(bad));
  }
});


test("audit: ?network=public cannot override a testnet-looking RPC URL", () => {
  // Was: only hostname+path were checked for "public", so an explicit
  // public-network selector in the query/fragment passed the guard.
  assert.match(
    rpcUrlError("https://rpc.example.org/testnet?network=public"),
    /public network/,
  );
  assert.match(
    rpcUrlError("https://soroban-testnet.stellar.org/#public"),
    /public network/,
  );
  // Unrelated query values merely containing the substring stay allowed.
  assert.equal(
    rpcUrlError("https://soroban-testnet.stellar.org/?key=publicity123"),
    null,
  );
});

test("audit: pot id and final state are verified, not assumed from tx SUCCESS", () => {
  assert.equal(requirePotId(0n, "pot1"), 0n);
  assert.equal(requirePotId(3, "pot1"), 3n);
  for (const bad of [undefined, null, -1, 1.5, "3", {}]) {
    assert.throws(() => requirePotId(bad, "pot1"), /no usable pot id/, String(bad));
  }
  const claimed = { claimed: true, raised: 1_000_000_000n };
  assert.equal(
    assertPotState(claimed, "pot1", { claimed: true, raisedStroops: 1_000_000_000n }),
    claimed,
  );
  assert.throws(
    () => assertPotState({ claimed: false, raised: 0n }, "pot1",
      { claimed: true, raisedStroops: 0n }),
    /expected claimed=true/,
  );
  assert.throws(
    () => assertPotState({ claimed: false }, "pot2",
      { claimed: false, raisedStroops: 0n }),
    /expected raised=0/,
    "missing raised field fails closed, never skipped",
  );
  assert.equal(assertDonorAmount(0n, "pot2 donor A", 0n), 0n);
  assert.throws(() => assertDonorAmount(10n, "pot2 donor A", 0n), /expected donor amount 0/);
  assert.throws(() => assertDonorAmount(undefined, "pot2 donor A", 0n), /expected donor amount 0/);
});

test("rpc url guard: encoded mainnet selector cannot override testnet host", () => {
  assert.match(
    rpcUrlError("https://soroban-testnet.stellar.org/?network=%6dainnet"),
    /mainnet/,
  );
});

test("rpc url guard: public selector in query-key position is rejected", () => {
  // Was: only query values + fragment were inspected, so ?public=1 on a
  // testnet-looking host passed. Exact key only — ?public_key= is innocent.
  assert.match(
    rpcUrlError("https://soroban-testnet.stellar.org/?public=1"),
    /public network/,
  );
  assert.equal(
    rpcUrlError("https://soroban-testnet.stellar.org/?public_key=GABC"),
    null,
  );
});

test("rpc url guard: ?network=public-testnet is testnet, stellar-public is not", () => {
  // Was: the public-token check rejected public-testnet selectors even
  // though a public-testnet hostname/path is explicitly allowed.
  assert.equal(
    rpcUrlError("https://soroban-testnet.stellar.org/?network=public-testnet"),
    null,
  );
  assert.equal(
    rpcUrlError("https://rpc.example.org/testnet?network=public_testnet"),
    null,
  );
  assert.match(
    rpcUrlError("https://soroban-testnet.stellar.org/?network=stellar-public"),
    /public network/,
  );
});

test("audit: final-state check verifies goal, not only claimed/raised", () => {
  // Was: a pot with matching claimed/raised but a different goal passed
  // the demo's "final state verified" summary.
  const pot = { claimed: true, raised: 1_000_000_000n, goal: 500_000_000n };
  assert.throws(
    () => assertPotState(pot, "pot1", {
      claimed: true, raisedStroops: 1_000_000_000n, goalStroops: 1_000_000_000n,
    }),
    /expected goal=1000000000/,
  );
  assert.equal(
    assertPotState({ ...pot, goal: 1_000_000_000n }, "pot1", {
      claimed: true, raisedStroops: 1_000_000_000n, goalStroops: 1_000_000_000n,
    }).goal,
    1_000_000_000n,
  );
  // Missing goal field fails closed when a goal is expected.
  assert.throws(
    () => assertPotState({ claimed: true, raised: 1n }, "pot1", {
      claimed: true, raisedStroops: 1n, goalStroops: 1n,
    }),
    /expected goal=1/,
  );
});

test("rpc url guard: encoded mainnet selector in query-key position is rejected", () => {
  // Was: ?mainnet=1 was caught by the raw substring check and encoded
  // ?%70ublic=1 by the decoded-key check, but ?%6dainnet=1 slipped
  // between them and passed on a testnet-looking host.
  assert.match(
    rpcUrlError("https://soroban-testnet.stellar.org/?%6dainnet=1"),
    /mainnet/,
  );
  assert.equal(
    rpcUrlError("https://soroban-testnet.stellar.org/?%6dainnet_key=GABC"),
    null,
  );
});
