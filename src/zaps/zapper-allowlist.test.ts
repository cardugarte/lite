import "../test_setup.ts";
import { expect } from "jsr:@std/expect";
import {
  createZapReceiptPublisher,
  KNOWN_PUBLIC_RELAYS,
  receiptRelays,
} from "./zapper.ts";

const ADVERSARIAL = [
  "wss://RELAY.DAMUS.IO",
  "wss://relay.damus.io.",
  "wss://relay.damus.io:443",
  "wss://relay.damus.io:444",
  "wss://relay.damus.io:80",
  "ws://relay.damus.io",
  "https://relay.damus.io",
  "wss://user:pw@relay.damus.io",
  "wss://relay.damus.io@127.0.0.1",
  "wss://127.0.0.1@relay.damus.io",
  "wss://relay.damus.io.evil.example",
  "wss://evil.example#relay.damus.io",
  "wss://evil.example/relay.damus.io",
  "wss://evil.example?h=relay.damus.io",
  "wss://evil.example\\@relay.damus.io",
  "wss://relay.dаmus.io", // Cyrillic a
  "wss://xn--relay-damus-io",
  "wss://ｒelay.damus.io", // fullwidth r, IDNA maps to ascii
  "wss://relay.damus.io/../../internal",
  "wss://relay.damus.io/path?q=1#frag",
  "wss://127.0.0.1",
  "wss://2130706433",
  "wss://0x7f.1",
  "wss://0177.0.0.1",
  "wss://0.0.0.0",
  "wss://[::1]",
  "wss://[::ffff:127.0.0.1]",
  "wss://[fc00::1]",
  "wss://[fe80::1]",
  "wss://169.254.169.254",
  "wss://100.64.0.1",
  "wss://localhost",
  "wss://rebind.example",
  "wss://nos.lol.",
  "WSS://NOS.LOL",
  " wss://nos.lol ",
  "wss://nos.lol\t",
  "",
  "not a url",
];

Deno.test("every kept payer relay is exactly a canonical allowlist entry", () => {
  const request = {
    kind: 9734,
    tags: [["relays", ...ADVERSARIAL]],
  } as never;
  const relays = receiptRelays(request, { defaults: [] });
  for (const relay of relays) expect(KNOWN_PUBLIC_RELAYS).toContain(relay);
  // Canonical forms only, de-duplicated.
  expect(new Set(relays).size).toBe(relays.length);
  console.log("kept:", relays);
});

Deno.test("non-string and odd tag entries never throw and are dropped", () => {
  const request = {
    tags: [["relays", 1, null, {}, ["wss://127.0.0.1"], "wss://nos.lol"], [
      "relays",
      "wss://127.0.0.1",
    ]],
  } as never;
  expect(receiptRelays(request)).toEqual(["wss://nos.lol"]);
});

Deno.test("rebinding names never reach the pool or DNS; only allowlist + operator", async () => {
  const original = Deno.resolveDns;
  const looked: string[] = [];
  // deno-lint-ignore no-explicit-any
  (Deno as any).resolveDns = (host: string) => {
    looked.push(host);
    return Promise.resolve(
      looked.filter((h) => h === host).length === 1
        ? ["93.184.216.34"]
        : ["127.0.0.1"],
    );
  };
  const seen: string[][] = [];
  try {
    const sk = "01".repeat(32);
    const publish = createZapReceiptPublisher({
      privateKey: sk,
      defaultRelays: ["wss://operator.example"],
      createPool: () => ({
        publish: (relays) => {
          seen.push([...relays]);
          return relays.map(() => Promise.resolve("ok"));
        },
        close: () => {},
      }),
    });
    const zapRequest = {
      kind: 9734,
      pubkey: "02".repeat(32),
      created_at: 1,
      content: "",
      tags: [["relays", ...ADVERSARIAL], ["p", "00".repeat(32)]],
    };
    await publish({
      zapRequestRaw: JSON.stringify(zapRequest),
      bolt11: "lnbc1",
      preimage: "aa".repeat(32),
      paidAt: new Date(0),
      paymentHash: "bb".repeat(32),
      userId: 1,
    });
  } finally {
    // deno-lint-ignore no-explicit-any
    (Deno as any).resolveDns = original;
  }
  expect(looked).toEqual([]);
  expect(seen.length).toBe(1);
  for (const relay of seen[0]) {
    expect([...KNOWN_PUBLIC_RELAYS, "wss://operator.example"]).toContain(relay);
  }
  console.log("pool got:", seen[0]);
});
