// deno-lint-ignore-file no-explicit-any
import "../test_setup.ts";
import { expect } from "jsr:@std/expect";
import { finalizeEvent, generateSecretKey, getPublicKey } from "@nostr/tools";
import {
  createZapReceiptPublisher,
  KNOWN_PUBLIC_RELAYS,
  receiptRelays,
} from "./zapper.ts";

const sk = generateSecretKey();
const recipient = getPublicKey(generateSecretKey());
const req = (...relays: string[]) =>
  finalizeEvent({
    kind: 9734,
    created_at: 1,
    content: "",
    tags: [["p", recipient], ["amount", "1000"], ["relays", ...relays]],
  }, sk);

Deno.test("URL parser tricks either map to a canonical allowlisted URL or are dropped", () => {
  const out = receiptRelays(req(
    "wss://relay.damus.io:443",
    "wss://relay%2Edamus.io",
    "wss://RELAY.DAMUS.IO./path?q#f",
    "wss://relay.damus.io\t",
    "wss://relay.damus.io@127.0.0.1",
    "wss://127.0.0.1#@relay.damus.io",
    "wss://relay.damus.io\\@127.0.0.1",
    "wss://xn--relay-damus.io",
    "wss:relay.damus.io",
    "WSS://nos.lol",
  ));
  console.log("probe out:", out);
  for (const r of out) expect(KNOWN_PUBLIC_RELAYS).toContain(r);
  expect(out).not.toContain("wss://127.0.0.1");
});

Deno.test("no relays tag keeps only operator relays; nothing configured gives []", () => {
  const e = finalizeEvent({
    kind: 9734,
    created_at: 1,
    content: "",
    tags: [["p", recipient]],
  }, sk);
  expect(receiptRelays(e, { defaults: ["wss://op.example"] })).toEqual([
    "wss://op.example",
  ]);
  expect(receiptRelays(e)).toEqual([]);
});

Deno.test("default transport hands the pool only allowlisted and operator relays; receipt tags intact", async () => {
  let given: string[] = [];
  let ev: any;
  let closed = false;
  const publish = createZapReceiptPublisher({
    defaultRelays: ["wss://op.example"],
    createPool: () =>
      ({
        publish: (r: string[], e: any) => {
          given = r;
          ev = e;
          return r.map(() => Promise.resolve(""));
        },
        close: () => {
          closed = true;
        },
      }) as any,
  } as any);
  const raw = JSON.stringify(
    req("wss://rebind.example", "wss://nostr.mom", "wss://169.254.169.254"),
  );
  await publish({
    zapRequestRaw: raw,
    bolt11: "lnbc1x",
    preimage: "aa".repeat(32),
    paidAt: new Date(2000),
    paymentHash: "bb".repeat(32),
    userId: 1,
  } as any);
  expect(given).toEqual(["wss://nostr.mom", "wss://op.example"]);
  expect(closed).toBe(true);
  expect(ev.kind).toBe(9735);
  const names = ev.tags.map((t: string[]) => t[0]);
  for (const n of ["p", "P", "bolt11", "description", "preimage"]) {
    expect(names).toContain(n);
  }
  expect(ev.tags.find((t: string[]) => t[0] === "description")[1]).toBe(raw);
});
