import "../test_setup.ts";
import { expect } from "jsr:@std/expect";
import { sha256 } from "npm:@noble/hashes@1.3.1/sha256";
import { bytesToHex } from "npm:@noble/hashes@1.3.1/utils";
import {
  type Event,
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
} from "@nostr/tools";
import { NOSTR_NIP57_PUBLIC_KEY } from "../constants.ts";
import { captureLogs, entriesFor } from "../test_logs.ts";
import {
  advertisesZaps,
  buildZapReceipt,
  createSparkZapReceiptHook,
  createZapReceiptPublisher,
  fitsBolt11Description,
  isPublicRelayUrl,
  isReservedAddress,
  MAX_BOLT11_DESCRIPTION_BYTES,
  parseZapRequest,
  receiptRelays,
  type ResolveHost,
  runSettledHook,
  type ZapReceiptInput,
  zapRequestDescriptionHash,
} from "./zapper.ts";

const SENDER_KEY = generateSecretKey();
const SENDER = getPublicKey(SENDER_KEY);
const RECIPIENT = "aa".repeat(32);
const NOTE = "bb".repeat(32);
const PREIMAGE = "cd".repeat(32);
const HASH = bytesToHex(sha256(new TextEncoder().encode("x")));
const PAID_AT = new Date("2026-12-15T12:00:00Z");

function signedRequest(
  over: { content?: string; kind?: number; tags?: string[][] } = {},
): Event {
  return finalizeEvent({
    kind: over.kind ?? 9734,
    created_at: 1_790_000_000,
    content: over.content ?? "",
    tags: over.tags ?? [
      ["p", RECIPIENT],
      ["e", NOTE],
      ["amount", "21000"],
      ["relays", "wss://relay.one", "wss://relay.two"],
    ],
  }, SENDER_KEY);
}

const rawOf = (event: Event) => JSON.stringify(event);

// ---- parseZapRequest: the NIP-57 server checks ----

Deno.test("a valid zap request is accepted and its raw string is kept byte for byte", () => {
  const event = signedRequest({ content: "100% á 🚀" });
  // Pretty-printed on purpose: any re-serialization would change these bytes.
  const raw = JSON.stringify(event, null, 1);
  const parsed = parseZapRequest(raw, 21000);
  expect(parsed).toEqual({ ok: true, zap: { event: JSON.parse(raw), raw } });
});

Deno.test("a zap request without an amount tag is accepted for any callback amount", () => {
  const event = signedRequest({
    tags: [["p", RECIPIENT], ["relays", "wss://relay.one"]],
  });
  expect(parseZapRequest(rawOf(event), 5000).ok).toBe(true);
});

Deno.test("a zap request is refused for each way it can be invalid", () => {
  const good = signedRequest();
  const tampered = { ...good, content: "tampered" };
  const reasons = (raw: string, amount = 21000) => {
    const parsed = parseZapRequest(raw, amount);
    return parsed.ok ? null : parsed.reason;
  };
  expect(reasons("not json")).toBe("Invalid zap request JSON.");
  expect(reasons(JSON.stringify(tampered))).toBe(
    "Invalid signature on zap request.",
  );
  expect(reasons(rawOf(signedRequest({ kind: 1 })))).toBe(
    "Zap request is not kind 9734.",
  );
  expect(reasons(rawOf(signedRequest({ tags: [["relays", "wss://r"]] })))).toBe(
    "Zap request doesn't have a 'p' tag.",
  );
  expect(
    reasons(
      rawOf(
        signedRequest({
          tags: [["p", RECIPIENT], ["p", NOTE], ["relays", "wss://r"]],
        }),
      ),
    ),
  )
    .toBe("Zap request must have exactly one 'p' tag.");
  expect(
    reasons(
      rawOf(
        signedRequest({
          tags: [["p", RECIPIENT], ["e", NOTE], ["e", NOTE], [
            "relays",
            "wss://r",
          ]],
        }),
      ),
    ),
  )
    .toBe("Zap request must have at most one 'e' tag.");
  expect(
    reasons(
      rawOf(signedRequest({ tags: [["p", RECIPIENT], ["amount", "21000"]] })),
    ),
  )
    .toBe("Zap request doesn't have a 'relays' tag.");
  expect(reasons(rawOf(good), 22000)).toBe(
    "Zap request amount does not match the requested amount.",
  );
  expect(
    reasons(
      rawOf(
        signedRequest({
          tags: [["p", RECIPIENT], ["amount", "abc"], ["relays", "wss://r"]],
        }),
      ),
    ),
  )
    .toBe("Zap request amount does not match the requested amount.");
});

// ---- the commitment ----

Deno.test("the description hash is the sha256 of the exact raw string", () => {
  const raw = JSON.stringify(signedRequest(), null, 2);
  expect(zapRequestDescriptionHash(raw)).toBe(
    bytesToHex(sha256(new TextEncoder().encode(raw))),
  );
  expect(zapRequestDescriptionHash(raw)).not.toBe(
    zapRequestDescriptionHash(raw.trim() + " "),
  );
});

Deno.test("a BOLT11 description fits up to 639 bytes, counted as UTF-8", () => {
  expect(MAX_BOLT11_DESCRIPTION_BYTES).toBe(639);
  expect(fitsBolt11Description("a".repeat(639))).toBe(true);
  expect(fitsBolt11Description("a".repeat(640))).toBe(false);
  // 320 two-byte characters are 640 bytes although only 320 characters long.
  expect(fitsBolt11Description("á".repeat(319))).toBe(true);
  expect(fitsBolt11Description("á".repeat(320))).toBe(false);
});

// ---- the receipt ----

Deno.test("the receipt copies the request tags, names the author as P and carries the raw request", () => {
  const event = signedRequest({
    tags: [
      ["p", RECIPIENT],
      ["e", NOTE],
      ["a", `30023:${RECIPIENT}:post`],
      ["k", "1"],
      ["amount", "21000"],
      ["relays", "wss://relay.one"],
    ],
  });
  const raw = rawOf(event);
  const receipt = buildZapReceipt({
    zapRequestRaw: raw,
    bolt11: "lnbc1invoice",
    preimage: PREIMAGE,
    paidAt: PAID_AT,
  });
  expect(receipt.kind).toBe(9735);
  expect(receipt.content).toBe("");
  expect(receipt.created_at).toBe(Math.round(PAID_AT.getTime() / 1000));
  expect(receipt.tags).toEqual([
    ["p", RECIPIENT],
    ["e", NOTE],
    ["a", `30023:${RECIPIENT}:post`],
    ["k", "1"],
    ["P", SENDER],
    ["bolt11", "lnbc1invoice"],
    ["description", raw],
    ["preimage", PREIMAGE],
  ]);
});

Deno.test("the receipt leaves out the optional tags the request does not have", () => {
  const raw = rawOf(
    signedRequest({ tags: [["p", RECIPIENT], ["relays", "wss://relay.one"]] }),
  );
  const receipt = buildZapReceipt({
    zapRequestRaw: raw,
    bolt11: "lnbc1invoice",
    paidAt: PAID_AT,
  });
  expect(receipt.tags.map(([name]) => name)).toEqual([
    "p",
    "P",
    "bolt11",
    "description",
  ]);
});

// ---- where the receipt goes: the relays come from the payer, so they are untrusted ----

type Lookup = Record<string, { A?: string[] | Error; AAAA?: string[] | Error }>;

/** A resolver that answers from a table and records every question. An absent record type is a NotFound. */
function fakeDns(table: Lookup) {
  const asked: string[] = [];
  const resolveHost: ResolveHost = (hostname, type) => {
    asked.push(`${hostname} ${type}`);
    const answer = table[hostname]?.[type];
    if (answer instanceof Error) return Promise.reject(answer);
    if (!answer) return Promise.reject(new Deno.errors.NotFound("no record"));
    return Promise.resolve(answer);
  };
  return { resolveHost, asked };
}

const relaysTag = (...urls: string[]) =>
  signedRequest({ tags: [["p", RECIPIENT], ["relays", ...urls]] });

Deno.test("a relay URL is public only as wss, without credentials, a literal IP or a local name", () => {
  for (
    const ok of [
      "wss://relay.example",
      "wss://relay.example:8443/path?x=1",
      "wss://one",
    ]
  ) expect({ ok, result: isPublicRelayUrl(ok) }).toEqual({ ok, result: true });
  for (
    const bad of [
      "ws://relay.example",
      "https://relay.example",
      "garbage",
      "",
      "wss://user:pw@relay.example",
      "wss://:pw@relay.example",
      "wss://127.0.0.1",
      "wss://10.0.0.1:7777",
      "wss://8.8.8.8",
      "wss://2130706433",
      "wss://0x7f.1",
      "wss://[::1]",
      "wss://[::ffff:127.0.0.1]",
      "wss://localhost",
      "wss://localhost.",
      "wss://LOCALHOST:7000",
      "wss://app.localhost",
      "wss://box.local",
      "wss://db.internal",
      "wss://db.internal.",
    ]
  ) {
    expect({ bad, result: isPublicRelayUrl(bad) }).toEqual({
      bad,
      result: false,
    });
  }
});

Deno.test("reserved addresses: loopback, private, link-local, CGNAT, multicast, unspecified, reserved, mapped IPv6", () => {
  for (
    const reserved of [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.1",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:169.254.169.254",
      "::127.0.0.1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      "2001:db8::1",
      "2001::1",
      "2002:7f00:1::",
      "64:ff9b::7f00:1",
      "100::1",
      "not-an-address",
      "",
    ]
  ) {
    expect({ reserved, result: isReservedAddress(reserved) }).toEqual({
      reserved,
      result: true,
    });
  }
  for (
    const open of [
      "1.1.1.1",
      "8.8.8.8",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.169.0.1",
      "198.17.0.1",
      "198.20.0.1",
      "223.255.255.255",
      "::ffff:8.8.8.8",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "2a00:1450:4001::200e",
    ]
  ) {
    expect({ open, result: isReservedAddress(open) }).toEqual({
      open,
      result: false,
    });
  }
});

Deno.test("relays: a public name is kept, in the request's order, then the operator's relays", async () => {
  const dns = fakeDns({
    "relay.one": { A: ["1.2.3.4"] },
    "relay.two": { A: ["1.2.3.5"], AAAA: ["2606:4700:4700::1111"] },
  });
  const relays = await receiptRelays(
    relaysTag("wss://relay.one", "wss://relay.two"),
    { defaults: ["wss://default.example"], resolveHost: dns.resolveHost },
  );
  expect(relays).toEqual([
    "wss://relay.one",
    "wss://relay.two",
    "wss://default.example",
  ]);
});

Deno.test("relays: a private IP literal, ws:, localhost and credentials are dropped without any lookup", async () => {
  const dns = fakeDns({});
  const relays = await receiptRelays(
    relaysTag(
      "wss://10.0.0.1",
      "wss://[::1]",
      "ws://relay.one",
      "wss://localhost:7777",
      "wss://u:p@relay.one",
      "http://not-a-relay",
      "garbage",
    ),
    { resolveHost: dns.resolveHost },
  );
  expect(relays).toEqual([]);
  expect(dns.asked).toEqual([]);
});

Deno.test("relays: a name that resolves to a private, mapped or reserved address is dropped, whichever record says so", async () => {
  const dns = fakeDns({
    "lan.example": { A: ["10.0.0.1"] },
    "mapped.example": { AAAA: ["::ffff:127.0.0.1"] },
    "mixed.example": { A: ["1.2.3.4"], AAAA: ["fd00::1"] },
    "meta.example": { A: ["8.8.8.8", "169.254.169.254"] },
    "ok.example": { A: ["1.2.3.4"] },
  });
  const relays = await receiptRelays(
    relaysTag(
      "wss://lan.example",
      "wss://mapped.example",
      "wss://mixed.example",
      "wss://meta.example",
      "wss://ok.example",
    ),
    { resolveHost: dns.resolveHost },
  );
  expect(relays).toEqual(["wss://ok.example"]);
});

Deno.test("relays: a name that does not resolve, fails to resolve or times out is dropped; one record type missing is fine", async () => {
  const dns = fakeDns({
    "v6only.example": { AAAA: ["2606:4700:4700::1111"] },
    "servfail.example": { A: new Error("SERVFAIL") },
    "halfbroken.example": { A: ["1.2.3.4"], AAAA: new Error("timeout") },
  });
  const never: ResolveHost = (hostname, type, signal) =>
    hostname === "slow.example"
      ? new Promise(() => {})
      : dns.resolveHost(hostname, type, signal);
  const relays = await receiptRelays(
    relaysTag(
      "wss://v6only.example",
      "wss://nxdomain.example",
      "wss://servfail.example",
      "wss://halfbroken.example",
      "wss://slow.example",
    ),
    { resolveHost: never, timeoutMs: 20 },
  );
  expect(relays).toEqual(["wss://v6only.example"]);
});

Deno.test("relays: the operator's relays are trusted and never looked up, even a local one", async () => {
  const dns = fakeDns({});
  const relays = await receiptRelays(relaysTag("wss://nxdomain.example"), {
    defaults: ["ws://localhost:7777", "wss://10.0.0.5", "wss://relay.internal"],
    resolveHost: dns.resolveHost,
  });
  expect(relays).toEqual([
    "ws://localhost:7777",
    "wss://10.0.0.5",
    "wss://relay.internal",
  ]);
  expect(dns.asked.every((question) => question.startsWith("nxdomain.example")))
    .toBe(true);
});

Deno.test("relays: unique, and the request's own are capped at 10 whatever the operator adds", async () => {
  const names = Array.from({ length: 15 }, (_, i) => `r${i}.example`);
  const dns = fakeDns(
    Object.fromEntries(names.map((name) => [name, { A: ["1.2.3.4"] }])),
  );
  const relays = await receiptRelays(
    relaysTag(
      "wss://r0.example",
      "wss://r0.example",
      ...names.map((name) => `wss://${name}`),
    ),
    {
      defaults: ["wss://default.example", "wss://r1.example"],
      resolveHost: dns.resolveHost,
    },
  );
  expect(relays.length).toBe(11);
  expect(relays.slice(0, 10)).toEqual(
    names.slice(0, 10).map((name) => `wss://${name}`),
  );
  expect(relays[10]).toBe("wss://default.example");
  expect(dns.asked.some((question) => question.startsWith("r10.example"))).toBe(
    false,
  );
});

// ---- the publisher ----

type Published = { relays: string[]; event: Event };

/** Every name resolves to a public address. */
const publicResolver: ResolveHost = () => Promise.resolve(["1.2.3.4"]);

function recordingPublisher(
  options: { fail?: boolean | "partial"; defaultRelays?: string[] } = {},
) {
  const published: Published[] = [];
  const publish = createZapReceiptPublisher({
    defaultRelays: options.defaultRelays ?? ["wss://default.example"],
    resolveHost: publicResolver,
    publishToRelays: (relays, event) => {
      published.push({ relays, event });
      return Promise.resolve(
        relays.map((_, index): PromiseSettledResult<string> =>
          options.fail === true || (options.fail === "partial" && index === 0)
            ? { status: "rejected", reason: new Error("relay down") }
            : { status: "fulfilled", value: "" }
        ),
      );
    },
  });
  return { publish, published };
}

function recordingPublisherWith(options: { resolveHost: ResolveHost }) {
  const published: Published[] = [];
  const publish = createZapReceiptPublisher({
    defaultRelays: ["wss://default.example"],
    resolveHost: options.resolveHost,
    publishToRelays: (relays, event) => {
      published.push({ relays, event });
      return Promise.resolve(
        relays.map(() => ({ status: "fulfilled" as const, value: "" })),
      );
    },
  });
  return { publish, published };
}

const input = (
  raw: string,
  over: Partial<ZapReceiptInput> = {},
): ZapReceiptInput => ({
  zapRequestRaw: raw,
  bolt11: "lnbc1invoice",
  preimage: PREIMAGE,
  paidAt: PAID_AT,
  paymentHash: HASH,
  userId: 7,
  ...over,
});

Deno.test("the publisher signs with the advertised key and publishes to the request's relays and the defaults", async () => {
  const { publish, published } = recordingPublisher();
  const raw = rawOf(signedRequest());
  await publish(input(raw));
  expect(published.length).toBe(1);
  const { relays, event } = published[0];
  expect(relays).toEqual([
    "wss://relay.one",
    "wss://relay.two",
    "wss://default.example",
  ]);
  expect(event.kind).toBe(9735);
  expect(event.pubkey).toBe(NOSTR_NIP57_PUBLIC_KEY);
  expect(verifyEvent(event)).toBe(true);
  const description = event.tags.find(([name]) => name === "description")?.[1];
  expect(description).toBe(raw);
  // The commitment the invoice carries is the hash of exactly this string.
  expect(zapRequestDescriptionHash(description!)).toBe(
    zapRequestDescriptionHash(raw),
  );
});

Deno.test("a publisher with every relay failing logs the failure and does not throw", async () => {
  const { publish } = recordingPublisher({ fail: true });
  const { entries, raw } = await captureLogs(() =>
    publish(input(rawOf(signedRequest())))
  );
  expect(entriesFor(entries, "zap_receipt_publish_failed").length).toBe(1);
  expect(raw).not.toContain(PREIMAGE);
});

Deno.test("a publisher with some relays failing does not log a failure", async () => {
  const { publish } = recordingPublisher({ fail: "partial" });
  const { entries } = await captureLogs(() =>
    publish(input(rawOf(signedRequest())))
  );
  expect(entriesFor(entries, "zap_receipt_publish_failed")).toEqual([]);
});

Deno.test("the publisher never connects to a relay that resolves to a private address", async () => {
  const { publish, published } = recordingPublisherWith({
    resolveHost: (hostname) =>
      Promise.resolve(hostname === "relay.two" ? ["10.0.0.1"] : ["1.2.3.4"]),
  });
  await publish(input(rawOf(signedRequest())));
  expect(published[0].relays).toEqual([
    "wss://relay.one",
    "wss://default.example",
  ]);
});

Deno.test("the publisher publishes to the operator's relays alone when every request relay is refused", async () => {
  const { publish, published } = recordingPublisherWith({
    resolveHost: () => Promise.resolve(["127.0.0.1"]),
  });
  await publish(input(rawOf(signedRequest())));
  expect(published[0].relays).toEqual(["wss://default.example"]);
});

Deno.test("the default transport closes its connections to those relays after publishing, also when publishing fails", async () => {
  for (const failing of [false, true]) {
    const closed: string[][] = [];
    const opened: string[][] = [];
    const publish = createZapReceiptPublisher({
      defaultRelays: [],
      resolveHost: publicResolver,
      createPool: () => ({
        publish: (relays) => {
          opened.push(relays);
          return relays.map(() =>
            failing ? Promise.reject(new Error("down")) : Promise.resolve("")
          );
        },
        close: (relays) => {
          closed.push(relays);
        },
      }),
    });
    await captureLogs(() => publish(input(rawOf(signedRequest()))));
    expect({ failing, opened }).toEqual({
      failing,
      opened: [["wss://relay.one", "wss://relay.two"]],
    });
    expect({ failing, closed }).toEqual({ failing, closed: opened });
  }
});

// ---- the Spark settlement hook ----

type Row = {
  userId: number;
  mintedBy: string;
  paymentRequest: string;
  preimage: string | null;
  settledAt: Date | null;
  metadata: unknown;
};

function hookHarness(row: Row | null, publishThrows = false) {
  const receipts: ZapReceiptInput[] = [];
  const hook = createSparkZapReceiptHook({
    db: { findInvoiceByPaymentHash: async () => row },
    publish: async (receipt) => {
      if (publishThrows) throw new Error("relay pool exploded");
      receipts.push(receipt);
    },
    now: () => new Date("2026-12-15T13:00:00Z"),
  });
  return { hook, receipts };
}

const sparkRow = (over: Partial<Row> = {}): Row => ({
  userId: 7,
  mintedBy: "spark",
  paymentRequest: "lnbc1sparkinvoice",
  preimage: PREIMAGE,
  settledAt: PAID_AT,
  metadata: { nostr_raw: rawOf(signedRequest()) },
  ...over,
});

Deno.test("the hook publishes one receipt for a settled Spark invoice that carried a zap request", async () => {
  const row = sparkRow();
  const { hook, receipts } = hookHarness(row);
  await hook(HASH);
  expect(receipts).toEqual([{
    zapRequestRaw: (row.metadata as { nostr_raw: string }).nostr_raw,
    bolt11: "lnbc1sparkinvoice",
    preimage: PREIMAGE,
    paidAt: PAID_AT,
    paymentHash: HASH,
    userId: 7,
  }]);
});

Deno.test("the hook publishes nothing without a stored zap request, an NWC row, a missing row or no preimage", async () => {
  for (
    const row of [
      sparkRow({ metadata: { comment: "tip" } }),
      sparkRow({ metadata: null }),
      sparkRow({ metadata: { nostr: { kind: 9734 } } }),
      sparkRow({ mintedBy: "nwc" }),
      sparkRow({ preimage: null }),
      null,
    ]
  ) {
    const { hook, receipts } = hookHarness(row);
    await hook(HASH);
    expect(receipts).toEqual([]);
  }
});

Deno.test("the hook never throws: a failing publisher or a failing read is logged without the preimage", async () => {
  const failingPublish = hookHarness(sparkRow(), true);
  const failingRead = createSparkZapReceiptHook({
    db: {
      findInvoiceByPaymentHash: () =>
        Promise.reject(new Error("connection refused")),
    },
    publish: async () => {},
  });
  const { entries, raw } = await captureLogs(async () => {
    await failingPublish.hook(HASH);
    await failingRead(HASH);
  });
  expect(entriesFor(entries, "zap_receipt_failed").length).toBe(2);
  expect(raw).not.toContain(PREIMAGE);
});

Deno.test("runSettledHook runs the hook without waiting for it and swallows a throw", async () => {
  const seen: string[] = [];
  const { entries } = await captureLogs(async () => {
    runSettledHook(async (hash) => {
      seen.push(hash);
    }, HASH);
    runSettledHook(() => {
      throw new Error("synchronous failure");
    }, HASH);
    runSettledHook(undefined, HASH);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(seen).toEqual([HASH]);
  expect(entriesFor(entries, "zap_receipt_failed").length).toBe(1);
});

// ---- what the well-known answer advertises ----

Deno.test("zaps are advertised for NWC and Spark users and for no other destination", () => {
  expect(advertisesZaps({ destination: "nwc" })).toBe(true);
  expect(advertisesZaps({ destination: "spark" })).toBe(true);
  expect(advertisesZaps({ destination: "lightning-node" })).toBe(false);
  expect(advertisesZaps({ destination: null })).toBe(false);
  expect(advertisesZaps({})).toBe(false);
});
