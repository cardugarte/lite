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
  MAX_BOLT11_DESCRIPTION_BYTES,
  parseZapRequest,
  receiptRelays,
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

// ---- where the receipt goes ----

Deno.test("relays: the request's relays first, then the defaults, valid and unique, the request's capped", () => {
  const many = Array.from({ length: 15 }, (_, i) => `wss://r${i}.example`);
  const event = signedRequest({
    tags: [["p", RECIPIENT], [
      "relays",
      "wss://one",
      "http://not-a-relay",
      "garbage",
      "wss://one",
      ...many,
    ]],
  });
  const relays = receiptRelays(event, ["wss://default", "wss://one"]);
  expect(relays[0]).toBe("wss://one");
  expect(relays).toContain("wss://default");
  expect(relays.filter((relay) => relay === "wss://one").length).toBe(1);
  expect(relays).not.toContain("http://not-a-relay");
  expect(relays).not.toContain("garbage");
  // 10 from the request (one, r0..r8) plus the default.
  expect(relays.length).toBe(11);
  expect(relays).not.toContain("wss://r9.example");
});

// ---- the publisher ----

type Published = { relays: string[]; event: Event };

function recordingPublisher(
  options: { fail?: boolean | "partial"; defaultRelays?: string[] } = {},
) {
  const published: Published[] = [];
  const publish = createZapReceiptPublisher({
    defaultRelays: options.defaultRelays ?? ["wss://default.example"],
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
