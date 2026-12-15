import { expect } from "jsr:@std/expect";
import type { DB } from "../db/db.ts";

// constants.ts reads BASE_URL once at import time, so the dev value is set only
// around the dynamic imports and restored for every other test file.
const previousBaseUrl = Deno.env.get("BASE_URL");
Deno.env.set("BASE_URL", "https://lite-dev.travelsats.ar");
await import("../test_setup.ts");
const { NOSTR_NIP57_PUBLIC_KEY } = await import("../constants.ts");
const { createLnurlWellKnownApp } = await import("./lnurlp.ts");
if (previousBaseUrl === undefined) Deno.env.delete("BASE_URL");
else Deno.env.set("BASE_URL", previousBaseUrl);

const db = {
  findUser: async (username: string) => {
    if (username === "alice") return { id: 1, username: "alice", destination: "nwc" };
    if (username === "sparky") return { id: 2, username: "sparky", destination: "spark" };
    if (username === "odd") return { id: 3, username: "odd", destination: "lightning-node" };
    throw new Error("user not found");
  },
} as unknown as DB;

Deno.test("the LNURL-pay response advertises the LNURL domain and keeps BASE_URL for the callback", async () => {
  const app = createLnurlWellKnownApp(db);
  const res = await app.request("/alice");
  expect(res.status).toEqual(200);
  const body = await res.json();
  expect(body.tag).toEqual("payRequest");
  expect(body.callback).toEqual("https://lite-dev.travelsats.ar/lnurlp/alice/callback");
  expect(JSON.parse(body.metadata)).toEqual([
    ["text/identifier", "alice@lite-dev.travelsats.ar"],
    ["text/plain", "Sats for alice"],
  ]);
});

Deno.test("an unknown user is an LNURL error, not a pay request", async () => {
  const app = createLnurlWellKnownApp(db);
  const res = await app.request("/nobody");
  const body = await res.json();
  expect(body.status).toEqual("ERROR");
  expect(body.tag).toBeUndefined();
});

Deno.test("a Spark address advertises the Travelsats wallet limit as its maximum", async () => {
  const body = await (await createLnurlWellKnownApp(db).request("/sparky")).json();
  expect(body.minSendable).toEqual(1000);
  expect(body.maxSendable).toEqual(2_000_000_000);
});

Deno.test("an NWC address keeps its maximum", async () => {
  const body = await (await createLnurlWellKnownApp(db).request("/alice")).json();
  expect(body.maxSendable).toEqual(10_000_000_000);
});

Deno.test("NWC and Spark addresses advertise zaps with the key that signs the receipts", async () => {
  for (const username of ["alice", "sparky"]) {
    const body = await (await createLnurlWellKnownApp(db).request(`/${username}`)).json();
    expect({ username, allowsNostr: body.allowsNostr, nostrPubkey: body.nostrPubkey }).toEqual({
      username,
      allowsNostr: true,
      nostrPubkey: NOSTR_NIP57_PUBLIC_KEY,
    });
  }
  expect(NOSTR_NIP57_PUBLIC_KEY).toMatch(/^[0-9a-f]{64}$/);
});

Deno.test("an address whose destination cannot produce receipts does not advertise zaps", async () => {
  const body = await (await createLnurlWellKnownApp(db).request("/odd")).json();
  expect(body.tag).toEqual("payRequest");
  expect(body.allowsNostr).toBeUndefined();
  expect(body.nostrPubkey).toBeUndefined();
});
