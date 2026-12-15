import { expect } from "jsr:@std/expect";
import {
  NWC_CAPABILITIES_UNAVAILABLE_ERROR,
  NWC_SPENDING_BIND_ERROR,
  assessNwcBindCapabilities,
  isSpendingNwcMethod,
  readNwcBindCapabilities,
  type NwcCapabilityClient,
} from "./nwcCapabilities.ts";

const SECRET = "nostr+walletconnect://abc?relay=wss://relay.example&secret=sentinel-do-not-log";

Deno.test("spending methods are pay_*, multi_pay_*, settle_hold_invoice, and create_connection", () => {
  const spending = [
    "pay_invoice",
    "pay_keysend",
    "PAY_INVOICE",
    " pay_invoice ",
    "multi_pay_invoice",
    "multi_pay_keysend",
    "multi_pay_bolt11",
    "settle_hold_invoice",
    "create_connection",
  ];
  const allowed = [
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
    "payment_received",
  ];
  expect(spending.map((method) => isSpendingNwcMethod(method))).toEqual(spending.map(() => true));
  expect(allowed.map((method) => isSpendingNwcMethod(method))).toEqual(allowed.map(() => false));
});

Deno.test("a non-empty get_info method list is accepted when none of the methods spend", () => {
  expect(assessNwcBindCapabilities({
    kind: "methods",
    methods: [
      "make_invoice",
      "lookup_invoice",
      "get_info",
      "get_balance",
      "list_transactions",
      "make_hold_invoice",
      "cancel_hold_invoice",
      "sign_message",
      "notifications",
    ],
  })).toEqual({ ok: true });
});

Deno.test("any spending method in the judged list refuses the bind", () => {
  for (const method of ["pay_invoice", "pay_keysend", "multi_pay_invoice", "settle_hold_invoice", "create_connection"]) {
    expect(assessNwcBindCapabilities({
      kind: "methods",
      methods: ["make_invoice", method],
    })).toEqual({
      ok: false,
      code: "NWC_SPENDING_NOT_ALLOWED",
      error: NWC_SPENDING_BIND_ERROR,
    });
  }
});

Deno.test("an empty method list is not receive-only proof", () => {
  expect(assessNwcBindCapabilities({ kind: "methods", methods: [] })).toEqual({
    ok: false,
    code: "NWC_CAPABILITIES_UNAVAILABLE",
    error: NWC_CAPABILITIES_UNAVAILABLE_ERROR,
  });
  expect(assessNwcBindCapabilities({ kind: "methods", methods: ["  "] })).toEqual({
    ok: false,
    code: "NWC_CAPABILITIES_UNAVAILABLE",
    error: NWC_CAPABILITIES_UNAVAILABLE_ERROR,
  });
  expect(assessNwcBindCapabilities({ kind: "unavailable" })).toEqual({
    ok: false,
    code: "NWC_CAPABILITIES_UNAVAILABLE",
    error: NWC_CAPABILITIES_UNAVAILABLE_ERROR,
  });
});

function client(partial: Partial<NwcCapabilityClient> & { closed?: { count: number } }): NwcCapabilityClient {
  return {
    getInfo: partial.getInfo ?? (async () => ({ methods: [] })),
    getWalletServiceInfo: partial.getWalletServiceInfo ?? (async () => ({ capabilities: [] })),
    close: () => {
      if (partial.closed) partial.closed.count += 1;
      partial.close?.();
    },
  };
}

Deno.test("get_info methods are judged alone when the list is non-empty", async () => {
  let serviceCalls = 0;
  const closed = { count: 0 };
  const read = await readNwcBindCapabilities(SECRET, () =>
    client({
      closed,
      getInfo: async () => ({ methods: ["make_invoice", "lookup_invoice", "get_info"] }),
      getWalletServiceInfo: async () => {
        serviceCalls += 1;
        return { capabilities: ["pay_invoice", "make_invoice"] };
      },
    }));
  expect(read).toEqual({
    kind: "methods",
    methods: ["make_invoice", "lookup_invoice", "get_info"],
  });
  expect(serviceCalls).toEqual(0);
  expect(assessNwcBindCapabilities(read)).toEqual({ ok: true });
  expect(closed.count).toEqual(1);
});

Deno.test("kind 13194 is the fallback when get_info returns no list", async () => {
  const read = await readNwcBindCapabilities(SECRET, () =>
    client({
      getInfo: async () => ({ methods: [] }),
      getWalletServiceInfo: async () => ({ capabilities: ["pay_invoice", "get_info"] }),
    }));
  expect(read).toEqual({ kind: "info-event", capabilities: ["pay_invoice", "get_info"] });
  expect(assessNwcBindCapabilities(read).ok).toEqual(false);
});

Deno.test("a get_info failure falls through to kind 13194 and still closes the client", async () => {
  const closed = { count: 0 };
  const read = await readNwcBindCapabilities(SECRET, () =>
    client({
      closed,
      getInfo: async () => {
        throw new Error(SECRET);
      },
      getWalletServiceInfo: async () => ({ capabilities: ["make_invoice", "lookup_invoice"] }),
    }));
  expect(read).toEqual({ kind: "info-event", capabilities: ["make_invoice", "lookup_invoice"] });
  expect(closed.count).toEqual(1);
});

Deno.test("capabilities that cannot be fetched are unavailable and the secret is not logged", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" "));
  };
  const closed = { count: 0 };
  try {
    const read = await readNwcBindCapabilities(SECRET, () =>
      client({
        closed,
        getInfo: async () => {
          throw new Error(`get_info failed ${SECRET}`);
        },
        getWalletServiceInfo: async () => {
          throw new Error(`info event failed ${SECRET}`);
        },
      }));
    const opened = await readNwcBindCapabilities(SECRET, () => {
      throw new Error(`open failed ${SECRET}`);
    });
    expect(read).toEqual({ kind: "unavailable" });
    expect(opened).toEqual({ kind: "unavailable" });
    expect(closed.count).toEqual(1);
  } finally {
    console.log = original;
  }
  expect(lines.join("\n").includes(SECRET)).toEqual(false);
  expect(lines.join("\n").includes("sentinel-do-not-log")).toEqual(false);
});
