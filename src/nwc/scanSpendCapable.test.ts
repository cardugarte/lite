import { expect } from "jsr:@std/expect";
import type { ReadNwcCapabilities } from "./nwcCapabilities.ts";
import {
  formatNwcScanFinding,
  nwcDestinationRows,
  scanNwcSpendCapabilities,
} from "./scanSpendCapable.ts";

const PUBKEY = "aa".repeat(32);
const OTHER = "bb".repeat(32);
const SECRET = "nostr+walletconnect://abc?relay=wss://relay.example&secret=sentinel-do-not-print";

function user(partial: {
  id: number;
  nostrPubkey?: string;
  destination: string;
  encryptedConnectionSecret: string | null;
}) {
  return {
    id: partial.id,
    nostrPubkey: partial.nostrPubkey ?? PUBKEY,
    destination: partial.destination,
    encryptedConnectionSecret: partial.encryptedConnectionSecret,
    username: "should-not-be-printed",
  };
}

Deno.test("the scan keeps only destination nwc rows", () => {
  const rows = nwcDestinationRows([
    user({ id: 1, destination: "nwc", encryptedConnectionSecret: "enc-nwc" }),
    user({ id: 2, destination: "spark", encryptedConnectionSecret: "enc-spark" }),
    user({ id: 3, destination: "nwc", encryptedConnectionSecret: null }),
  ]);
  expect(rows).toEqual([
    { id: 1, nostrPubkey: PUBKEY, encryptedConnectionSecret: "enc-nwc" },
    { id: 3, nostrPubkey: PUBKEY, encryptedConnectionSecret: null },
  ]);
  expect(JSON.stringify(rows).includes("should-not-be-printed")).toEqual(false);
  expect(JSON.stringify(rows).includes("enc-spark")).toEqual(false);
});

Deno.test("the scan reports offending method names and skips a receive-only row", async () => {
  const decrypted: string[] = [];
  const findings = await scanNwcSpendCapabilities({
    rows: [
      { id: 1, nostrPubkey: PUBKEY, encryptedConnectionSecret: "enc-spend" },
      { id: 2, nostrPubkey: OTHER, encryptedConnectionSecret: "enc-ok" },
    ],
    decryptSecret: async (ciphertext) => {
      decrypted.push(ciphertext);
      return ciphertext === "enc-spend" ? SECRET : "receive-only-secret";
    },
    readCapabilities: async (secret) => {
      if (secret === SECRET) {
        return { kind: "methods", methods: ["make_invoice", "PAY_INVOICE", "get_balance"] };
      }
      return { kind: "methods", methods: ["make_invoice", "lookup_invoice", "notifications"] };
    },
  });
  expect(findings).toEqual([
    { id: 1, nostrPubkey: PUBKEY, offendingMethods: ["PAY_INVOICE"] },
  ]);
  expect(decrypted).toEqual(["enc-spend", "enc-ok"]);
  const line = formatNwcScanFinding(findings[0]);
  expect(line).toEqual(JSON.stringify({
    id: 1,
    nostrPubkey: PUBKEY,
    offendingMethods: ["PAY_INVOICE"],
  }));
  expect(line.includes(SECRET)).toEqual(false);
  expect(line.includes("sentinel-do-not-print")).toEqual(false);
  expect(line.includes("enc-spend")).toEqual(false);
});

Deno.test("an unreadable nwc row is reported with no method names and no secret", async () => {
  const reads: string[] = [];
  const reader: ReadNwcCapabilities = async (secret) => {
    reads.push(secret);
    if (secret === "plain-unreadable") throw new Error(`down ${SECRET}`);
    return { kind: "unavailable" };
  };
  const findings = await scanNwcSpendCapabilities({
    rows: [
      { id: 4, nostrPubkey: PUBKEY, encryptedConnectionSecret: null },
      { id: 5, nostrPubkey: OTHER, encryptedConnectionSecret: "enc-bad" },
      { id: 6, nostrPubkey: "cc".repeat(32), encryptedConnectionSecret: "enc-throw" },
    ],
    decryptSecret: async (ciphertext) => {
      if (ciphertext === "enc-bad") throw new Error(`decrypt failed ${SECRET}`);
      return "plain-unreadable";
    },
    readCapabilities: reader,
  });
  expect(findings).toEqual([
    { id: 4, nostrPubkey: PUBKEY, offendingMethods: [] },
    { id: 5, nostrPubkey: OTHER, offendingMethods: [] },
    { id: 6, nostrPubkey: "cc".repeat(32), offendingMethods: [] },
  ]);
  expect(reads).toEqual(["plain-unreadable"]);
  const printed = findings.map(formatNwcScanFinding).join("\n");
  expect(printed.includes(SECRET)).toEqual(false);
  expect(printed.includes("sentinel-do-not-print")).toEqual(false);
  expect(printed.includes("enc-bad")).toEqual(false);
  expect(printed.includes("plain-unreadable")).toEqual(false);
});

Deno.test("kind 13194 spending methods are the ones the scan prints", async () => {
  const findings = await scanNwcSpendCapabilities({
    rows: [{ id: 9, nostrPubkey: PUBKEY, encryptedConnectionSecret: "enc" }],
    decryptSecret: async () => SECRET,
    readCapabilities: async () => ({
      kind: "info-event",
      capabilities: ["get_info", "pay_keysend", "multi_pay_invoice"],
    }),
  });
  expect(findings).toEqual([{
    id: 9,
    nostrPubkey: PUBKEY,
    offendingMethods: ["pay_keysend", "multi_pay_invoice"],
  }]);
  expect(Object.keys(findings[0]).sort()).toEqual(["id", "nostrPubkey", "offendingMethods"].sort());
});
