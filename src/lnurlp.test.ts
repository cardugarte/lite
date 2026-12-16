import "./test_setup.ts";
import { expect } from "jsr:@std/expect";
import { finalizeEvent, generateSecretKey } from "@nostr/tools";
import { nwc } from "npm:@getalby/sdk";
import { sha256 } from "npm:@noble/hashes@1.3.1/sha256";
import { bytesToHex, hexToBytes } from "npm:@noble/hashes@1.3.1/utils";
import { INVOICE_EXPIRY_SECS } from "./constants.ts";
import { descriptionFromBolt11, descriptionHashFromBolt11 } from "./spark/bolt11.ts";
import type { DB } from "./db/db.ts";
import { createLnurlApp } from "./lnurlp.ts";
import { logger } from "./logger.ts";
import type { SparkMinter } from "./spark/minter.ts";
import { makeInvoice } from "./test_bolt11.ts";
import { captureLogs, entriesFor } from "./test_logs.ts";

/** The payment hash a preimage proves, computed here and not by the code under test. */
const hashOf = (preimage: string) => bytesToHex(sha256(hexToBytes(preimage)));

const ROW_PUBKEY =
  "02bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ATTACKER =
  "02cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const PREIMAGE = "cd".repeat(32);
const PAYMENT_HASH = "ee".repeat(32);

function sparkUser() {
  return {
    id: 7,
    nostrPubkey: "aa".repeat(32),
    connectionSecret: null,
    destination: "spark",
    sparkIdentityPubkey: ROW_PUBKEY,
  };
}

Deno.test("LNURL callback mints with the row identity pubkey and ignores request destination", async () => {
  const minted: Array<{
    receiverIdentityPubkey: string;
    amountSats: number;
    memo: string;
    expirySecs: number;
  }> = [];
  const invoices: unknown[] = [];
  const minter: SparkMinter = {
    async createInvoice(input) {
      minted.push(input);
      return { invoice: "lnbc1sparkinvoice", paymentHash: PAYMENT_HASH, receiverPubkey: ROW_PUBKEY };
    },
  };
  const db = {
    findUser: async () => sparkUser(),
    createInvoice: async (
      userId: number,
      transaction: { invoice: string },
      minted?: { by: string; receiverPubkey?: string },
    ) => {
      invoices.push({ userId, invoice: transaction.invoice, minted });
    },
  } as unknown as DB;

  const app = createLnurlApp(db, minter);
  const res = await app.request(
    `/alice/callback?amount=2500000&destination=${ATTACKER}&comment=hi`,
  );
  expect(res.status).toEqual(200);
  expect(await res.json()).toEqual({
    verify: `http://lnaddr.test/lnurlp/alice/verify/${PAYMENT_HASH}`,
    routes: [],
    pr: "lnbc1sparkinvoice",
  });
  expect(minted).toEqual([
    { receiverIdentityPubkey: ROW_PUBKEY, amountSats: 2500, memo: "hi", expirySecs: INVOICE_EXPIRY_SECS },
  ]);
  expect(invoices).toEqual([{
    userId: 7,
    invoice: "lnbc1sparkinvoice",
    minted: { by: "spark", receiverPubkey: ROW_PUBKEY },
  }]);
});

Deno.test("LUD-21 spark verify returns settled from persisted preimage without lookupInvoice", async () => {
  let lookupCalls = 0;
  const db = {
    findUser: async () => sparkUser(),
    findInvoice: async () => ({
      userId: 7,
      settledAt: new Date("2026-03-09T12:00:06Z"),
      preimage: PREIMAGE,
      paymentRequest: "lnbc1sparkinvoice",
      paymentHash: PAYMENT_HASH,
      mintedBy: "spark",
      createdAt: new Date("2026-03-09T12:00:00Z"),
    }),
    markInvoiceSettled: async () => {
      throw new Error("NWC markInvoiceSettled must not run");
    },
  } as unknown as DB;

  const app = createLnurlApp(db, {
    createInvoice: async () => {
      throw new Error("mint must not run on verify");
    },
  });

  const originalLookup = globalThis.fetch;
  try {
    const res = await app.request(`/alice/verify/${PAYMENT_HASH}`);
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({
      status: "OK",
      settled: true,
      preimage: PREIMAGE,
      pr: "lnbc1sparkinvoice",
      payment_status: "paid",
    });
    expect(lookupCalls).toBe(0);
  } finally {
    globalThis.fetch = originalLookup;
  }
});

Deno.test("LUD-21 spark unpaid verify does not construct NWC lookupInvoice", async () => {
  const db = {
    findUser: async () => sparkUser(),
    findInvoice: async () => ({
      userId: 7,
      settledAt: null,
      preimage: null,
      paymentRequest: "lnbc1sparkinvoice",
      paymentHash: PAYMENT_HASH,
      mintedBy: "spark",
      createdAt: new Date(),
    }),
    markInvoiceSettled: async () => {
      throw new Error("persist must not run");
    },
  } as unknown as DB;

  const app = createLnurlApp(db, {
    createInvoice: async () => {
      throw new Error("mint must not run on verify");
    },
  });
  const res = await app.request(`/alice/verify/${PAYMENT_HASH}`);
  expect(await res.json()).toEqual({
    status: "OK",
    settled: false,
    preimage: null,
    pr: "lnbc1sparkinvoice",
    payment_status: "pending",
  });
});

const NWC_URL =
  "nostr+walletconnect://0ba9d3de7e3e201aad29ee6b9fca20da0e5fc638c4b0513671eaea9c16a3989f?relay=wss://relay.getalby.com/v1&secret=bdaec8619bcf63a7c797043092ef72a6f62270c0f832561faf8f51f0cfdfce33";
const NWC_SECRET = "bdaec8619bcf63a7c797043092ef72a6f62270c0f832561faf8f51f0cfdfce33";

function nwcUser() {
  return {
    id: 3,
    nostrPubkey: "aa".repeat(32),
    connectionSecret: NWC_URL,
    destination: "nwc",
    sparkIdentityPubkey: null,
  };
}

function minterThatMustNotRun(): SparkMinter {
  return {
    async createInvoice() {
      throw new Error("spark mint must not run for an NWC user");
    },
  };
}

Deno.test("LNURL callback for an NWC user uses makeInvoice and returns that invoice", async () => {
  const calls: Array<{ secret?: string; amount?: number; description?: string; expiry?: number }> = [];
  const original = nwc.NWCClient.prototype.makeInvoice;
  nwc.NWCClient.prototype.makeInvoice = async function (
    this: { secret?: string },
    request: { amount?: number; description?: string; expiry?: number },
  ) {
    calls.push({
      secret: this.secret,
      amount: request.amount,
      description: request.description,
      expiry: request.expiry,
    });
    return {
      invoice: "lnbc1nwcinvoice",
      payment_hash: PAYMENT_HASH,
      amount: request.amount ?? 0,
      description: request.description ?? "",
    } as nwc.Nip47Transaction;
  } as typeof nwc.NWCClient.prototype.makeInvoice;

  const invoices: Array<{
    userId: number;
    invoice: string;
    paymentHash: string;
    minted?: { by: string; receiverPubkey?: string | null };
  }> = [];
  const db = {
    findUser: async () => nwcUser(),
    createInvoice: async (
      userId: number,
      transaction: { invoice: string; payment_hash: string },
      minted?: { by: string; receiverPubkey?: string | null },
    ) => {
      invoices.push({
        userId,
        invoice: transaction.invoice,
        paymentHash: transaction.payment_hash,
        minted,
      });
    },
  } as unknown as DB;

  try {
    const app = createLnurlApp(db, minterThatMustNotRun());
    const res = await app.request("/bob/callback?amount=2500000&comment=hi");
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({
      verify: `http://lnaddr.test/lnurlp/bob/verify/${PAYMENT_HASH}`,
      routes: [],
      pr: "lnbc1nwcinvoice",
    });
    expect(calls).toEqual([{
      secret: NWC_SECRET,
      amount: 2500000,
      description: "hi",
      expiry: INVOICE_EXPIRY_SECS,
    }]);
    expect(invoices).toEqual([{
      userId: 3,
      invoice: "lnbc1nwcinvoice",
      paymentHash: PAYMENT_HASH,
      minted: { by: "nwc" },
    }]);
  } finally {
    nwc.NWCClient.prototype.makeInvoice = original;
  }
});

Deno.test("unpaid NWC LUD-21 verify calls owner lookupInvoice and settles the preimage", async () => {
  const preimage = "cc".repeat(32);
  const paymentHash = hashOf(preimage);
  const lookups: Array<{ secret?: string; paymentHash?: string }> = [];
  const settled: Array<{ userId: number; preimage?: string; paymentHash?: string }> = [];
  const original = nwc.NWCClient.prototype.lookupInvoice;
  nwc.NWCClient.prototype.lookupInvoice = async function (
    this: { secret?: string },
    request: { payment_hash?: string },
  ) {
    lookups.push({ secret: this.secret, paymentHash: request.payment_hash });
    return {
      preimage,
      settled_at: 1_700_000_000,
      state: "settled",
      payment_hash: request.payment_hash,
      invoice: "lnbc1nwcinvoice",
    } as unknown as nwc.Nip47Transaction;
  } as typeof nwc.NWCClient.prototype.lookupInvoice;

  const db = {
    findUser: async () => nwcUser(),
    findInvoice: async () => ({
      userId: 3,
      settledAt: null,
      preimage: null,
      paymentRequest: "lnbc1nwcinvoice",
      paymentHash,
      mintedBy: "nwc",
      createdAt: new Date(),
    }),
    markInvoiceSettled: async (
      userId: number,
      transaction: { preimage?: string; payment_hash?: string },
    ) => {
      settled.push({
        userId,
        preimage: transaction.preimage,
        paymentHash: transaction.payment_hash,
      });
    },
  } as unknown as DB;

  try {
    const app = createLnurlApp(db, minterThatMustNotRun());
    const res = await app.request(`/bob/verify/${paymentHash}`);
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({
      status: "OK",
      settled: true,
      preimage,
      pr: "lnbc1nwcinvoice",
      payment_status: "paid",
    });
    expect(lookups).toEqual([{ secret: NWC_SECRET, paymentHash }]);
    expect(settled).toEqual([{
      userId: 3,
      preimage,
      paymentHash,
    }]);
  } finally {
    nwc.NWCClient.prototype.lookupInvoice = original;
  }
});

// ---------------------------------------------------------------------------
// L9.3: verify follows the invoice, not the user's current credential.
// ---------------------------------------------------------------------------

const UNPAID_SPARK = {
  status: "OK",
  settled: false,
  preimage: null,
  pr: "lnbc1sparkinvoice",
  payment_status: "pending",
};

function storedInvoice(overrides: Record<string, unknown> = {}) {
  return {
    userId: 3,
    settledAt: null,
    preimage: null,
    paymentRequest: "lnbc1sparkinvoice",
    paymentHash: PAYMENT_HASH,
    mintedBy: "spark",
    createdAt: new Date(),
    ...overrides,
  };
}

/** Replaces the NWC client methods with spies that record calls and, for lookup, answer a preimage. */
function spyOnNwcLookup() {
  const calls: string[] = [];
  const original = nwc.NWCClient.prototype.lookupInvoice;
  nwc.NWCClient.prototype.lookupInvoice = async function () {
    calls.push("lookupInvoice");
    return { preimage: PREIMAGE, settled_at: 1_700_000_000, state: "settled" } as unknown as nwc.Nip47Transaction;
  } as typeof nwc.NWCClient.prototype.lookupInvoice;
  return {
    calls,
    restore: () => {
      nwc.NWCClient.prototype.lookupInvoice = original;
    },
  };
}

function minterWithSdkSpies() {
  const calls: string[] = [];
  const minter = {
    createInvoice: async () => {
      throw new Error("mint must not run on verify");
    },
    getPayment: () => void calls.push("getPayment"),
    listPayments: () => void calls.push("listPayments"),
  } as unknown as SparkMinter;
  return { minter, calls };
}

Deno.test("a Spark invoice of a user now on NWC is never looked up on the NWC wallet or the SDK", async () => {
  const spy = spyOnNwcLookup();
  const { minter, calls } = minterWithSdkSpies();
  try {
    const db = {
      findUser: async () => nwcUser(),
      findInvoice: async () => storedInvoice(),
      markInvoiceSettled: async () => {
        throw new Error("persist must not run");
      },
    } as unknown as DB;
    const res = await createLnurlApp(db, minter).request(`/bob/verify/${PAYMENT_HASH}`);
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual(UNPAID_SPARK);
    expect(spy.calls).toEqual([]);
    expect(calls).toEqual([]);
  } finally {
    spy.restore();
  }
});

// Settlement used to be webhook-only, so a Spark invoice was looked up nowhere.
// The SSP list is now the second source (ADR 0014): it is reached through the
// reconciler and nowhere else. The NWC wallet and the SDK stay off limits.
Deno.test("a Spark invoice of a user now on NWC is reconciled through the SSP, never on the NWC wallet or the SDK", async () => {
  const spy = spyOnNwcLookup();
  const { minter, calls } = minterWithSdkSpies();
  const asked: string[] = [];
  try {
    const db = {
      findUser: async () => nwcUser(),
      findInvoice: async () => storedInvoice(),
      markInvoiceSettled: async () => {
        throw new Error("persist must not run");
      },
    } as unknown as DB;
    const sparkReconciler = async (stored: { paymentHash: string }) => {
      asked.push(stored.paymentHash);
      return { kind: "unpaid" as const };
    };
    const res = await createLnurlApp(db, minter, undefined, { sparkReconciler }).request(`/bob/verify/${PAYMENT_HASH}`);
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual(UNPAID_SPARK);
    expect(asked).toEqual([PAYMENT_HASH]);
    expect(spy.calls).toEqual([]);
    expect(calls).toEqual([]);
  } finally {
    spy.restore();
  }
});

Deno.test("a lost webhook is recovered at verify time: the reconciler's proof answers settled with the preimage", async () => {
  const db = {
    findUser: async () => ({ ...sparkUser(), id: 3 }),
    findInvoice: async () => storedInvoice(),
  } as unknown as DB;
  const sparkReconciler = async () => ({ kind: "paid" as const, preimage: PREIMAGE });
  const res = await createLnurlApp(db, minterWithSdkSpies().minter, undefined, { sparkReconciler })
    .request(`/alice/verify/${PAYMENT_HASH}`);
  expect(res.status).toEqual(200);
  expect(await res.json()).toEqual({
    status: "OK",
    settled: true,
    preimage: PREIMAGE,
    pr: "lnbc1sparkinvoice",
    payment_status: "paid",
  });
});

Deno.test("a reconciler that fails answers HTTP 200 pending, never an error", async () => {
  const db = {
    findUser: async () => ({ ...sparkUser(), id: 3 }),
    findInvoice: async () => storedInvoice(),
  } as unknown as DB;
  let asked = 0;
  const sparkReconciler = async () => {
    asked += 1;
    throw new Error("ssp unreachable");
  };
  const res = await createLnurlApp(db, minterWithSdkSpies().minter, undefined, { sparkReconciler })
    .request(`/alice/verify/${PAYMENT_HASH}`);
  expect(res.status).toEqual(200);
  expect(await res.json()).toEqual(UNPAID_SPARK);
  expect(asked).toEqual(1);
});

Deno.test("a Spark invoice settled by webhook verifies as settled after the owner switched to NWC", async () => {
  const spy = spyOnNwcLookup();
  try {
    const db = {
      findUser: async () => nwcUser(),
      findInvoice: async () =>
        storedInvoice({ settledAt: new Date("2026-03-09T12:00:06Z"), preimage: PREIMAGE }),
    } as unknown as DB;
    const res = await createLnurlApp(db, minterWithSdkSpies().minter).request(`/bob/verify/${PAYMENT_HASH}`);
    expect(await res.json()).toEqual({
      status: "OK",
      settled: true,
      preimage: PREIMAGE,
      pr: "lnbc1sparkinvoice",
      payment_status: "paid",
    });
    expect(spy.calls).toEqual([]);
  } finally {
    spy.restore();
  }
});

Deno.test("an NWC invoice of a user now on Spark makes no lookup and answers unpaid", async () => {
  const spy = spyOnNwcLookup();
  try {
    const db = {
      findUser: async () => ({ ...sparkUser(), id: 3 }),
      findInvoice: async () => storedInvoice({ mintedBy: "nwc", paymentRequest: "lnbc1nwcinvoice" }),
      markInvoiceSettled: async () => {
        throw new Error("persist must not run");
      },
    } as unknown as DB;
    const res = await createLnurlApp(db, minterWithSdkSpies().minter).request(`/alice/verify/${PAYMENT_HASH}`);
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({
      status: "OK",
      settled: false,
      preimage: null,
      pr: "lnbc1nwcinvoice",
      payment_status: "pending",
    });
    expect(spy.calls).toEqual([]);
  } finally {
    spy.restore();
  }
});

Deno.test("a thrown NWC lookup answers HTTP 200 unpaid, and another user's invoice is Not found", async () => {
  const original = nwc.NWCClient.prototype.lookupInvoice;
  nwc.NWCClient.prototype.lookupInvoice = async function () {
    throw new Error("relay timeout");
  } as typeof nwc.NWCClient.prototype.lookupInvoice;
  try {
    const db = {
      findUser: async () => nwcUser(),
      findInvoice: async () => storedInvoice({ mintedBy: "nwc", paymentRequest: "lnbc1nwcinvoice" }),
    } as unknown as DB;
    const res = await createLnurlApp(db).request(`/bob/verify/${PAYMENT_HASH}`);
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({
      status: "OK",
      settled: false,
      preimage: null,
      pr: "lnbc1nwcinvoice",
      payment_status: "pending",
    });

    const other = {
      findUser: async () => nwcUser(),
      findInvoice: async () => storedInvoice({ userId: 99, mintedBy: "nwc" }),
    } as unknown as DB;
    const notFound = await createLnurlApp(other).request(`/bob/verify/${PAYMENT_HASH}`);
    expect(notFound.status).toEqual(200);
    expect(await notFound.json()).toEqual({ status: "ERROR", reason: "Not found" });
  } finally {
    nwc.NWCClient.prototype.lookupInvoice = original;
  }
});

Deno.test("verify logs spark_settlement_missing once per hash for an old unsettled Spark invoice", async () => {
  const now = new Date("2026-03-09T12:10:00Z");
  const writable = logger as unknown as { levelName: string; handlers: Array<{ levelName: string }> };
  const previousLevel = writable.levelName;
  const previousHandlers = writable.handlers.map((handler) => handler.levelName);
  writable.levelName = "DEBUG";
  for (const handler of writable.handlers) handler.levelName = "DEBUG";
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
  };
  try {
    const ageOf = (seconds: number) => new Date(now.getTime() - seconds * 1000);
    for (const [seconds, calls] of [[360, 3], [240, 1], [300, 1]] as const) {
      const db = {
        findUser: async () => ({ ...sparkUser(), id: 3 }),
        findInvoice: async () => storedInvoice({ createdAt: ageOf(seconds), paymentHash: `${seconds}` }),
      } as unknown as DB;
      const app = createLnurlApp(db, minterWithSdkSpies().minter, () => now);
      for (let i = 0; i < calls; i++) {
        const res = await app.request(`/alice/verify/${seconds}`);
        expect(await res.json()).toEqual(UNPAID_SPARK);
      }
    }
  } finally {
    console.log = original;
    writable.levelName = previousLevel;
    writable.handlers.forEach((handler, index) => {
      handler.levelName = previousHandlers[index];
    });
  }
  const missing = lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((entry) => entry?.args?.event === "spark_settlement_missing");
  expect(missing.length).toEqual(1);
  expect(missing[0].level).toEqual("WARN");
  expect(missing[0].args.payment_hash).toEqual("360");
  expect(missing[0].args.age_seconds).toEqual(360);
  expect(lines.join("\n")).not.toContain(PREIMAGE);
});

Deno.test("the mint records the receiver key the minter reports, not a value read from elsewhere", async () => {
  const reported = "02dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";
  const minter: SparkMinter = {
    async createInvoice() {
      return { invoice: "lnbc1sparkinvoice", paymentHash: PAYMENT_HASH, receiverPubkey: reported };
    },
  };
  const written: Array<{ by: string; receiverPubkey?: string }> = [];
  const db = {
    findUser: async () => sparkUser(),
    createInvoice: async (_userId: number, _tx: unknown, minted: { by: string; receiverPubkey?: string }) => {
      written.push(minted);
    },
  } as unknown as DB;
  const res = await createLnurlApp(db, minter).request("/alice/callback?amount=1000000");
  expect(res.status).toEqual(200);
  expect(written).toEqual([{ by: "spark", receiverPubkey: reported }]);
});

// ---------------------------------------------------------------------------
// Every invoice carries the configured expiry, so it ends when the payment
// countdown does. One setting feeds both mint paths.
// ---------------------------------------------------------------------------

Deno.test("a configured invoice expiry reaches the Spark minter as expirySecs", async () => {
  const seen: number[] = [];
  const minter: SparkMinter = {
    async createInvoice(input) {
      seen.push(input.expirySecs);
      return { invoice: "lnbc1sparkinvoice", paymentHash: PAYMENT_HASH, receiverPubkey: ROW_PUBKEY };
    },
  };
  const db = {
    findUser: async () => sparkUser(),
    createInvoice: async () => {},
  } as unknown as DB;
  const app = createLnurlApp(db, minter, undefined, { invoiceExpirySecs: 120 });
  expect((await app.request("/alice/callback?amount=1000000")).status).toEqual(200);
  expect(seen).toEqual([120]);
});

Deno.test("a configured invoice expiry reaches the NWC wallet as expiry", async () => {
  const seen: Array<number | undefined> = [];
  const original = nwc.NWCClient.prototype.makeInvoice;
  nwc.NWCClient.prototype.makeInvoice = async function (request: { amount?: number; expiry?: number }) {
    seen.push(request.expiry);
    return {
      invoice: "lnbc1nwcinvoice",
      payment_hash: PAYMENT_HASH,
      amount: request.amount ?? 0,
    } as nwc.Nip47Transaction;
  } as typeof nwc.NWCClient.prototype.makeInvoice;
  try {
    const db = { findUser: async () => nwcUser(), createInvoice: async () => {} } as unknown as DB;
    const app = createLnurlApp(db, undefined, undefined, { invoiceExpirySecs: 120 });
    expect((await app.request("/bob/callback?amount=1000000")).status).toEqual(200);
    expect(seen).toEqual([120]);
  } finally {
    nwc.NWCClient.prototype.makeInvoice = original;
  }
});

// ---------------------------------------------------------------------------
// An NWC lookup settles an invoice only when the wallet reports it settled
// (`settled_at` or `state`) and the preimage's sha256 is the payment hash. A
// preimage alone is not proof: NIP-47 makes it optional "if unpaid", and the
// wallet that created an invoice knows it before anyone pays.
// ---------------------------------------------------------------------------

/** Runs GET /verify for an unpaid NWC invoice whose wallet answers `lookup_invoice` with `wallet`. */
async function verifyWithWalletAnswer(wallet: Record<string, unknown>, paymentHash: string) {
  const original = nwc.NWCClient.prototype.lookupInvoice;
  nwc.NWCClient.prototype.lookupInvoice = async function () {
    return wallet as unknown as nwc.Nip47Transaction;
  } as typeof nwc.NWCClient.prototype.lookupInvoice;
  try {
    const cached: Array<{ preimage?: string; settled_at?: number }> = [];
    const db = {
      findUser: async () => nwcUser(),
      findInvoice: async () => storedInvoice({ mintedBy: "nwc", paymentRequest: "lnbc1nwcinvoice", paymentHash }),
      markInvoiceSettled: async (_userId: number, transaction: { preimage?: string; settled_at?: number }) => {
        cached.push(transaction);
      },
    } as unknown as DB;
    const res = await createLnurlApp(db).request(`/bob/verify/${paymentHash}`);
    return { http: res.status, body: await res.json(), cached };
  } finally {
    nwc.NWCClient.prototype.lookupInvoice = original;
  }
}

Deno.test("an NWC wallet that returns the preimage of an unpaid invoice answers pending and caches nothing", async () => {
  const preimage = "cc".repeat(32);
  const paymentHash = hashOf(preimage);
  const unsettledAnswers = [{ preimage }, { preimage, settled_at: 0 }, { preimage, state: "pending" }];
  for (const wallet of unsettledAnswers) {
    const { http, body, cached } = await verifyWithWalletAnswer(wallet, paymentHash);
    expect({ wallet, http, body, cached }).toEqual({
      wallet,
      http: 200,
      body: { status: "OK", settled: false, preimage: null, pr: "lnbc1nwcinvoice", payment_status: "pending" },
      cached: [],
    });
  }
});

Deno.test("an NWC wallet that reports the invoice settled, by settled_at or by state, settles it and the preimage is cached", async () => {
  const preimage = "cc".repeat(32);
  const paymentHash = hashOf(preimage);
  for (const wallet of [{ preimage, settled_at: 1_700_000_000 }, { preimage, state: "settled" }]) {
    const { http, body, cached } = await verifyWithWalletAnswer(wallet, paymentHash);
    expect({ wallet, http, body }).toEqual({
      wallet,
      http: 200,
      body: { status: "OK", settled: true, preimage, pr: "lnbc1nwcinvoice", payment_status: "paid" },
    });
    // Lite's own clock stands in when the wallet reports the state but no time.
    expect(cached.map((entry) => [entry.preimage, (entry.settled_at ?? 0) > 0])).toEqual([[preimage, true]]);
  }
});

Deno.test("an NWC lookup preimage that hashes to another value answers unpaid, caches nothing and logs the mismatch", async () => {
  const preimage = "cc".repeat(32);
  const wrong = "dd".repeat(32);
  const paymentHash = hashOf(preimage);
  const original = nwc.NWCClient.prototype.lookupInvoice;
  nwc.NWCClient.prototype.lookupInvoice = async function () {
    return { preimage: wrong, settled_at: 1_700_000_000, state: "settled" } as unknown as nwc.Nip47Transaction;
  } as typeof nwc.NWCClient.prototype.lookupInvoice;
  try {
    const db = {
      findUser: async () => nwcUser(),
      findInvoice: async () => storedInvoice({ mintedBy: "nwc", paymentRequest: "lnbc1nwcinvoice", paymentHash }),
      markInvoiceSettled: async () => {
        throw new Error("persist must not run");
      },
    } as unknown as DB;
    const { result: res, entries, raw } = await captureLogs(async () =>
      await createLnurlApp(db).request(`/bob/verify/${paymentHash}`)
    );
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({
      status: "OK",
      settled: false,
      preimage: null,
      pr: "lnbc1nwcinvoice",
      payment_status: "pending",
    });
    const mismatches = entriesFor(entries, "nwc_preimage_mismatch");
    expect(mismatches.length).toEqual(1);
    expect(mismatches[0].level).toEqual("WARN");
    expect(mismatches[0].args?.payment_hash).toEqual(paymentHash);
    expect(raw).not.toContain(wrong);
  } finally {
    nwc.NWCClient.prototype.lookupInvoice = original;
  }
});

// ---------------------------------------------------------------------------
// The answer is paid, pending or expired, read from the stored BOLT11.
// ---------------------------------------------------------------------------

const MINTED_AT_S = 1_790_000_000;

async function statusesAt(
  lookup: () => Promise<nwc.Nip47Transaction>,
  secondsAfterMint: number[],
): Promise<Array<{ http: number; settled: unknown; status: unknown }>> {
  const original = nwc.NWCClient.prototype.lookupInvoice;
  nwc.NWCClient.prototype.lookupInvoice = lookup as typeof nwc.NWCClient.prototype.lookupInvoice;
  try {
    const paymentRequest = makeInvoice({ paymentHash: PAYMENT_HASH, timestamp: MINTED_AT_S, expirySecs: 300 });
    const db = {
      findUser: async () => nwcUser(),
      findInvoice: async () => storedInvoice({ mintedBy: "nwc", paymentRequest }),
    } as unknown as DB;
    const answers = [];
    for (const seconds of secondsAfterMint) {
      const app = createLnurlApp(db, undefined, () => new Date((MINTED_AT_S + seconds) * 1000));
      const res = await app.request(`/bob/verify/${PAYMENT_HASH}`);
      const body = await res.json();
      answers.push({ http: res.status, settled: body.settled, status: body.payment_status });
    }
    return answers;
  } finally {
    nwc.NWCClient.prototype.lookupInvoice = original;
  }
}

Deno.test("verify answers pending before the BOLT11 expiry and expired from it", async () => {
  const answers = await statusesAt(
    async () => ({ state: "pending", preimage: null }) as unknown as nwc.Nip47Transaction,
    [0, 299, 300, 900],
  );
  expect(answers).toEqual([
    { http: 200, settled: false, status: "pending" },
    { http: 200, settled: false, status: "pending" },
    { http: 200, settled: false, status: "expired" },
    { http: 200, settled: false, status: "expired" },
  ]);
});

Deno.test("verify answers pending, with HTTP 200, when the wallet cannot be asked, even past the expiry", async () => {
  const answers = await statusesAt(async () => {
    throw new Error("relay timeout");
  }, [0, 900]);
  expect(answers).toEqual([
    { http: 200, settled: false, status: "pending" },
    { http: 200, settled: false, status: "pending" },
  ]);
});

Deno.test("a Spark invoice above the Travelsats wallet limit is refused and nothing is minted", async () => {
  let mints = 0;
  let stored = 0;
  const minter: SparkMinter = {
    async createInvoice() {
      mints++;
      return { invoice: "lnbc1sparkinvoice", paymentHash: PAYMENT_HASH, receiverPubkey: ROW_PUBKEY };
    },
  };
  const db = {
    findUser: async () => sparkUser(),
    createInvoice: async () => {
      stored++;
    },
  } as unknown as DB;
  const res = await createLnurlApp(db, minter).request("/alice/callback?amount=2000001000");
  expect(res.status).toEqual(200);
  const body = await res.json();
  expect(body.status).toEqual("ERROR");
  expect(body.reason).toContain("2000000");
  expect(body.pr).toBeUndefined();
  expect(mints).toEqual(0);
  expect(stored).toEqual(0);
});

Deno.test("a Spark invoice exactly at the Travelsats wallet limit is minted", async () => {
  const minted: Array<{ amountSats: number }> = [];
  const minter: SparkMinter = {
    async createInvoice(input) {
      minted.push(input);
      return { invoice: "lnbc1sparkinvoice", paymentHash: PAYMENT_HASH, receiverPubkey: ROW_PUBKEY };
    },
  };
  const db = { findUser: async () => sparkUser(), createInvoice: async () => {} } as unknown as DB;
  const res = await createLnurlApp(db, minter).request("/alice/callback?amount=2000000000");
  expect((await res.json()).pr).toEqual("lnbc1sparkinvoice");
  expect(minted.map((m) => m.amountSats)).toEqual([2_000_000]);
});

// ---------------------------------------------------------------------------
// Zaps (NIP-57). The invoice commits to the exact zap request the payer sent:
// an NWC invoice by `description_hash`, a Spark invoice (the SDK cannot set a
// hash) by carrying the raw request as its description. Lite never mints an
// invoice that does not carry the commitment.
// ---------------------------------------------------------------------------

const ZAP_KEY = generateSecretKey();
const ZAP_AMOUNT_MSATS = 21_000;
const TIMESTAMP = 1_790_000_000;

function zapRequestRaw(content: string, over: { amount?: string; tamper?: boolean } = {}): string {
  const event = finalizeEvent({
    kind: 9734,
    created_at: TIMESTAMP,
    content,
    tags: [
      ["p", "aa".repeat(32)],
      ["e", "bb".repeat(32)],
      ["amount", over.amount ?? String(ZAP_AMOUNT_MSATS)],
      ["relays", "wss://relay.one"],
    ],
  }, ZAP_KEY);
  return JSON.stringify(over.tamper ? { ...event, content: content + "!" } : event);
}

const zapCallback = (username: string, raw: string, amount = ZAP_AMOUNT_MSATS) =>
  `/${username}/callback?amount=${amount}&nostr=${encodeURIComponent(raw)}`;

// A request with characters that a second decodeURIComponent would corrupt or reject.
const AWKWARD_CONTENT = "100% sure \u00e1\u00e9 \ud83d\ude80 a+b";

type StoredZapInvoice = { description?: string; invoice: string; metadata?: unknown };

function sparkZapHarness(over: { invoice?: (memo: string) => string } = {}) {
  const memos: string[] = [];
  const stored: StoredZapInvoice[] = [];
  const minter: SparkMinter = {
    async createInvoice(input) {
      memos.push(input.memo);
      const invoice = over.invoice
        ? over.invoice(input.memo)
        : makeInvoice({ paymentHash: PAYMENT_HASH, timestamp: TIMESTAMP, description: input.memo });
      return { invoice, paymentHash: PAYMENT_HASH, receiverPubkey: ROW_PUBKEY };
    },
  };
  const db = {
    findUser: async () => sparkUser(),
    createInvoice: async (_userId: number, transaction: StoredZapInvoice) => {
      stored.push(transaction);
    },
  } as unknown as DB;
  return { app: createLnurlApp(db, minter), memos, stored };
}

Deno.test("a Spark zap is minted with the raw zap request, byte for byte, as the invoice description", async () => {
  const { app, memos, stored } = sparkZapHarness();
  const raw = zapRequestRaw(AWKWARD_CONTENT);
  const res = await app.request(zapCallback("alice", raw));
  const body = await res.json();
  expect(body.status).toBeUndefined();
  expect(memos).toEqual([raw]);
  expect(stored.length).toEqual(1);
  expect(stored[0].description).toEqual(raw);
  expect(descriptionFromBolt11(stored[0].invoice)).toEqual(raw);
  expect((stored[0].metadata as { nostr_raw: string }).nostr_raw).toEqual(raw);
});

Deno.test("a Spark zap request too long for a BOLT11 description is refused and nothing is minted", async () => {
  const { app, memos, stored } = sparkZapHarness();
  const raw = zapRequestRaw("x".repeat(700));
  expect(new TextEncoder().encode(raw).length).toBeGreaterThan(639);
  const body = await (await app.request(zapCallback("alice", raw))).json();
  expect(body).toEqual({ status: "ERROR", reason: "Zap request too long for this wallet" });
  expect(memos).toEqual([]);
  expect(stored).toEqual([]);
});

Deno.test("a Spark invoice whose description is not the zap request is never returned or stored", async () => {
  const { app, stored } = sparkZapHarness({
    invoice: () => makeInvoice({ paymentHash: PAYMENT_HASH, timestamp: TIMESTAMP, description: "something else" }),
  });
  const body = await (await app.request(zapCallback("alice", zapRequestRaw("hi")))).json();
  expect(body.status).toEqual("ERROR");
  expect(body.pr).toBeUndefined();
  expect(stored).toEqual([]);
});

function nwcZapHarness(over: { invoice?: (descriptionHash: string | undefined) => string } = {}) {
  const requests: Array<{ description?: string; description_hash?: string; metadata?: unknown }> = [];
  const stored: StoredZapInvoice[] = [];
  const original = nwc.NWCClient.prototype.makeInvoice;
  nwc.NWCClient.prototype.makeInvoice = async function (
    request: { amount?: number; description?: string; description_hash?: string; metadata?: unknown },
  ) {
    requests.push({
      description: request.description,
      description_hash: request.description_hash,
      metadata: request.metadata,
    });
    const invoice = over.invoice
      ? over.invoice(request.description_hash)
      : makeInvoice({ paymentHash: PAYMENT_HASH, timestamp: TIMESTAMP, descriptionHash: request.description_hash });
    return { invoice, payment_hash: PAYMENT_HASH, amount: request.amount ?? 0 } as nwc.Nip47Transaction;
  } as typeof nwc.NWCClient.prototype.makeInvoice;
  const db = {
    findUser: async () => nwcUser(),
    createInvoice: async (_userId: number, transaction: StoredZapInvoice) => {
      stored.push(transaction);
    },
  } as unknown as DB;
  return {
    app: createLnurlApp(db, minterThatMustNotRun()),
    requests,
    stored,
    restore: () => {
      nwc.NWCClient.prototype.makeInvoice = original;
    },
  };
}

Deno.test("an NWC zap is minted with description_hash set to the sha256 of the raw zap request", async () => {
  const h = nwcZapHarness();
  try {
    const raw = zapRequestRaw(AWKWARD_CONTENT);
    const body = await (await h.app.request(zapCallback("bob", raw))).json();
    expect(body.status).toBeUndefined();
    expect(h.requests.length).toEqual(1);
    expect(h.requests[0].description_hash).toEqual(hashOfText(raw));
    expect((h.requests[0].metadata as { nostr_raw: string }).nostr_raw).toEqual(raw);
    expect(descriptionHashFromBolt11(h.stored[0].invoice)).toEqual(hashOfText(raw));
  } finally {
    h.restore();
  }
});

Deno.test("an NWC wallet that ignores description_hash never has its invoice returned or stored", async () => {
  const h = nwcZapHarness({ invoice: () => makeInvoice({ paymentHash: PAYMENT_HASH, timestamp: TIMESTAMP }) });
  try {
    const body = await (await h.app.request(zapCallback("bob", zapRequestRaw("hi")))).json();
    expect(body.status).toEqual("ERROR");
    expect(body.pr).toBeUndefined();
    expect(h.stored).toEqual([]);
  } finally {
    h.restore();
  }
});

Deno.test("an invalid zap request or one whose amount differs from the callback is refused before any mint", async () => {
  const spark = sparkZapHarness();
  const nwcH = nwcZapHarness();
  try {
    const cases: Array<[string, string, number]> = [
      ["a request whose signature does not match", zapRequestRaw("hi", { tamper: true }), ZAP_AMOUNT_MSATS],
      ["an amount tag that is not the callback amount", zapRequestRaw("hi", { amount: "22000" }), ZAP_AMOUNT_MSATS],
      ["not JSON", "not json", ZAP_AMOUNT_MSATS],
    ];
    for (const [label, raw, amount] of cases) {
      for (const harness of [spark, nwcH]) {
        const username = harness === spark ? "alice" : "bob";
        const body = await (await harness.app.request(zapCallback(username, raw, amount))).json();
        expect({ label, status: body.status, reason: typeof body.reason, pr: body.pr }).toEqual({
          label,
          status: "ERROR",
          reason: "string",
          pr: undefined,
        });
      }
    }
    expect(spark.memos).toEqual([]);
    expect(nwcH.requests).toEqual([]);
    expect(spark.stored).toEqual([]);
    expect(nwcH.stored).toEqual([]);
    const mismatch = await (await spark.app.request(zapCallback("alice", zapRequestRaw("hi", { amount: "22000" })))).json();
    expect(mismatch.reason).toEqual("Zap request amount does not match the requested amount.");
  } finally {
    nwcH.restore();
  }
});

Deno.test("a callback without a zap request keeps the comment as the description, for NWC and Spark", async () => {
  const spark = sparkZapHarness({ invoice: () => "lnbc1sparkinvoice" });
  const body = await (await spark.app.request("/alice/callback?amount=21000&comment=hi")).json();
  expect(body.pr).toEqual("lnbc1sparkinvoice");
  expect(spark.memos).toEqual(["hi"]);
  expect((spark.stored[0].metadata as Record<string, unknown>).nostr_raw).toBeUndefined();

  const h = nwcZapHarness({ invoice: () => "lnbc1nwcinvoice" });
  try {
    expect((await (await h.app.request("/bob/callback?amount=21000&comment=hi")).json()).pr).toEqual("lnbc1nwcinvoice");
    expect(h.requests).toEqual([{ description: "hi", description_hash: undefined, metadata: { comment: "hi" } }]);
  } finally {
    h.restore();
  }
});

const hashOfText = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));
