import "../test_setup.ts";
import { expect } from "jsr:@std/expect";
import { LNURL_DOMAIN } from "../constants.ts";
import type { DB } from "../db/db.ts";
import { logger } from "../logger.ts";
import { NWCPool } from "./nwcPool.ts";
import {
  NWC_CAPABILITIES_UNAVAILABLE_ERROR,
  NWC_SPENDING_BIND_ERROR,
  type NwcCapabilityRead,
  type ReadNwcCapabilities,
} from "./nwcCapabilities.ts";
import { createUsersApp } from "../users.ts";

const NOSTR = "aa".repeat(32);
const NWC_URL =
  "nostr+walletconnect://0ba9d3de7e3e201aad29ee6b9fca20da0e5fc638c4b0513671eaea9c16a3989f?relay=wss://relay.getalby.com/v1&secret=bdaec8619bcf63a7c797043092ef72a6f62270c0f832561faf8f51f0cfdfce33";
const REGISTRATION = "s3cret";
const NPUB_HEADER = "X-Travelsats-Nostr-Pubkey";

const ALLOWED_METHODS = [
  "make_invoice",
  "lookup_invoice",
  "get_info",
  "get_balance",
  "get_budget",
  "list_transactions",
  "make_hold_invoice",
  "cancel_hold_invoice",
  "sign_message",
  "notifications",
];

const SPENDING_METHODS = [
  "pay_invoice",
  "pay_keysend",
  "multi_pay_invoice",
  "multi_pay_keysend",
  "multi_pay_bolt11",
  "settle_hold_invoice",
  "create_connection",
];

function headers() {
  return {
    "Content-Type": "application/json",
    "X-Travelsats-Registration": REGISTRATION,
    [NPUB_HEADER]: NOSTR,
  };
}

function bindDb() {
  const calls: string[] = [];
  const db = {
    bindNwcDestination: async () => {
      calls.push("bind");
      return {
        kind: "bound",
        user: { id: 7, username: "alice", nostrPubkey: NOSTR, destination: "nwc" },
      };
    },
  } as unknown as DB;
  return { db, calls };
}

function createDb() {
  const calls: string[] = [];
  const db = {
    isReservedUsername: async () => false,
    createUser: async () => {
      calls.push("create");
      return {
        kind: "created",
        user: { id: 4, username: "alice", nostrPubkey: NOSTR, destination: "nwc" },
      };
    },
  } as unknown as DB;
  return { db, calls };
}

async function withSecret<T>(fn: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("TRAVELSATS_REGISTRATION_SECRET");
  Deno.env.set("TRAVELSATS_REGISTRATION_SECRET", REGISTRATION);
  try {
    return await fn();
  } finally {
    if (previous == null) Deno.env.delete("TRAVELSATS_REGISTRATION_SECRET");
    else Deno.env.set("TRAVELSATS_REGISTRATION_SECRET", previous);
  }
}

function readOf(read: NwcCapabilityRead): ReadNwcCapabilities {
  return async () => read;
}

async function post(
  path: string,
  body: unknown,
  db: DB,
  readCapabilities: ReadNwcCapabilities,
  pool = { subscribed: [] as string[], subscribeUser(secret: string) { pool.subscribed.push(secret); }, unsubscribeUser() {} },
) {
  const app = createUsersApp(db, pool as unknown as NWCPool, () => new Date("2026-03-01T12:00:00.000Z"), readCapabilities);
  const res = await app.request(path, {
    method: "POST",
    headers: path === "/" ? { ...headers() } : headers(),
    body: JSON.stringify(body),
  });
  return { res, pool };
}

Deno.test("POST /users/nwc-bind rejects a spending grant and does not write the row", async () => {
  await withSecret(async () => {
    for (const method of SPENDING_METHODS) {
      const { db, calls } = bindDb();
      const { res, pool } = await post("/nwc-bind", { connectionSecret: NWC_URL }, db, readOf({
        kind: "methods",
        methods: ["make_invoice", method],
      }));
      expect({ method, status: res.status, body: await res.json(), calls, subscribed: pool.subscribed }).toEqual({
        method,
        status: 400,
        body: { status: "ERROR", reason: NWC_SPENDING_BIND_ERROR, code: "NWC_SPENDING_NOT_ALLOWED" },
        calls: [],
        subscribed: [],
      });
    }
  });
});

Deno.test("POST /users/nwc-bind rejects an unreadable grant and does not write the row", async () => {
  await withSecret(async () => {
    const reads: NwcCapabilityRead[] = [
      { kind: "unavailable" },
      { kind: "methods", methods: [] },
      { kind: "info-event", capabilities: [] },
    ];
    for (const read of reads) {
      const { db, calls } = bindDb();
      const { res, pool } = await post("/nwc-bind", { connectionSecret: NWC_URL }, db, readOf(read));
      expect(res.status).toEqual(400);
      expect(await res.json()).toEqual({
        status: "ERROR",
        reason: NWC_CAPABILITIES_UNAVAILABLE_ERROR,
        code: "NWC_CAPABILITIES_UNAVAILABLE",
      });
      expect(calls).toEqual([]);
      expect(pool.subscribed).toEqual([]);
    }
  });
});

Deno.test("POST /users/nwc-bind stores a receive-only grant that includes non-spending methods", async () => {
  await withSecret(async () => {
    const { db, calls } = bindDb();
    const { res, pool } = await post("/nwc-bind", { connectionSecret: NWC_URL }, db, readOf({
      kind: "methods",
      methods: ALLOWED_METHODS,
    }));
    expect(res.status).toEqual(200);
    expect(await res.json()).toEqual({ lightningAddress: `alice@${LNURL_DOMAIN}` });
    expect(calls).toEqual(["bind"]);
    expect(pool.subscribed).toEqual([NWC_URL]);
  });
});

Deno.test("POST /users/nwc-bind checks the secret format before asking for capabilities", async () => {
  await withSecret(async () => {
    let reads = 0;
    const { db, calls } = bindDb();
    const reader: ReadNwcCapabilities = async () => {
      reads += 1;
      return { kind: "methods", methods: ["make_invoice"] };
    };
    const malformed = "nostr+walletconnect://0ba9d3de7e3e201aad29ee6b9fca20da0e5fc638c4b0513671eaea9c16a3989f?relay=wss://relay.getalby.com/v1";
    const { res } = await post("/nwc-bind", { connectionSecret: malformed }, db, reader);
    expect(res.status).toEqual(400);
    expect((await res.json()).code).toEqual(undefined);
    expect(reads).toEqual(0);
    expect(calls).toEqual([]);
  });
});

Deno.test("POST /users rejects a spending grant and does not create a row", async () => {
  await withSecret(async () => {
    const { db, calls } = createDb();
    const { res, pool } = await post("/", {
      connectionSecret: NWC_URL,
      username: "alice",
      nostrPubkey: NOSTR,
    }, db, readOf({ kind: "info-event", capabilities: ["make_invoice", "pay_invoice"] }));
    expect(res.status).toEqual(400);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: NWC_SPENDING_BIND_ERROR,
      code: "NWC_SPENDING_NOT_ALLOWED",
    });
    expect(calls).toEqual([]);
    expect(pool.subscribed).toEqual([]);
  });
});

Deno.test("POST /users rejects an unreadable grant and does not create a row", async () => {
  await withSecret(async () => {
    const { db, calls } = createDb();
    const reader: ReadNwcCapabilities = async () => {
      throw new Error(`wallet down ${NWC_URL}`);
    };
    const { res, pool } = await post("/", {
      connectionSecret: NWC_URL,
      username: "alice",
      nostrPubkey: NOSTR,
    }, db, reader);
    expect(res.status).toEqual(400);
    expect(await res.json()).toEqual({
      status: "ERROR",
      reason: NWC_CAPABILITIES_UNAVAILABLE_ERROR,
      code: "NWC_CAPABILITIES_UNAVAILABLE",
    });
    expect(calls).toEqual([]);
    expect(pool.subscribed).toEqual([]);
  });
});

Deno.test("a refused NWC write does not log the connection string", async () => {
  await withSecret(async () => {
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
      const { db } = bindDb();
      const reader: ReadNwcCapabilities = async () => {
        throw new Error(`relay rejected ${NWC_URL}`);
      };
      const { res } = await post("/nwc-bind", { connectionSecret: NWC_URL }, db, reader);
      expect(res.status).toEqual(400);
      await res.json();
    } finally {
      console.log = original;
      writable.levelName = previousLevel;
      writable.handlers.forEach((handler, index) => {
        handler.levelName = previousHandlers[index];
      });
    }
    const captured = lines.join("\n");
    expect(captured.includes(NWC_URL)).toEqual(false);
    expect(captured.includes("bdaec8619bcf63a7c797043092ef72a6f62270c0f832561faf8f51f0cfdfce33")).toEqual(false);
  });
});
