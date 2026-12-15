import {
  type Event,
  type EventTemplate,
  finalizeEvent,
  SimplePool,
  type VerifiedEvent,
} from "@nostr/tools";
import { validateZapRequest } from "@nostr/tools/nip57";
import { sha256 } from "npm:@noble/hashes@1.3.1/sha256";
import { bytesToHex, hexToBytes } from "npm:@noble/hashes@1.3.1/utils";
import {
  NOSTR_NIP57_PRIVATE_KEY,
  NOSTR_NIP57_PUBLIC_KEY,
  NOSTR_ZAP_RELAYS,
} from "../constants.ts";
import { logger } from "../logger.ts";

// NIP-57 on the server side: validating a zap request, committing an invoice to it, and
// publishing the receipt once the invoice is paid. Both wallet kinds use this module, so the
// receipt is the same event whichever way the invoice settled.

/**
 * The most a BOLT11 `d` field holds: its length is 10 bits of 5-bit groups, so 1023 groups,
 * which is floor(1023 * 5 / 8) = 639 bytes.
 */
export const MAX_BOLT11_DESCRIPTION_BYTES = 639;
/** How many of a zap request's own relays a receipt goes to. The service's default relays come on top. */
export const MAX_REQUEST_RELAYS = 10;

export type ParsedZapRequest = {
  event: Event;
  /** The exact string the payer sent. Every hash and every receipt is made from these bytes. */
  raw: string;
};

export type ZapRequestResult =
  | { ok: true; zap: ParsedZapRequest }
  | { ok: false; reason: string };

/**
 * The server-side checks of NIP-57 Appendix D on the `nostr` query value: a valid, signed
 * kind 9734 event with exactly one `p` tag, at most one `e` tag, a `relays` tag, and an
 * `amount` tag (when present) equal to the callback amount in millisatoshis.
 */
export function parseZapRequest(
  raw: string,
  amountMsats: number,
): ZapRequestResult {
  const invalid = validateZapRequest(raw);
  if (invalid) return { ok: false, reason: invalid };
  const event = JSON.parse(raw) as Event;
  if (event.kind !== 9734) {
    return { ok: false, reason: "Zap request is not kind 9734." };
  }
  if (event.tags.filter(([name]) => name === "p").length !== 1) {
    return { ok: false, reason: "Zap request must have exactly one 'p' tag." };
  }
  if (event.tags.filter(([name]) => name === "e").length > 1) {
    return { ok: false, reason: "Zap request must have at most one 'e' tag." };
  }
  const amount = event.tags.find(([name]) => name === "amount");
  if (
    amount &&
    !(/^\d+$/.test(amount[1] ?? "") && Number(amount[1]) === amountMsats)
  ) {
    return {
      ok: false,
      reason: "Zap request amount does not match the requested amount.",
    };
  }
  return { ok: true, zap: { event, raw } };
}

/** The invoice's `description_hash` for a zap: sha256 of the raw zap request, lowercase hex. */
export function zapRequestDescriptionHash(raw: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(raw)));
}

/** True when `text` fits a BOLT11 description, counted as UTF-8 bytes. */
export function fitsBolt11Description(text: string): boolean {
  return new TextEncoder().encode(text).length <= MAX_BOLT11_DESCRIPTION_BYTES;
}

/** The raw zap request stored with an invoice (`metadata.nostr_raw`), or null. */
export function zapRequestFromMetadata(metadata: unknown): string | null {
  if (
    typeof metadata !== "object" || metadata === null || Array.isArray(metadata)
  ) return null;
  const raw = (metadata as Record<string, unknown>).nostr_raw;
  return typeof raw === "string" && raw !== "" ? raw : null;
}

/** The receipt of a paid zap (NIP-57 Appendix E), unsigned. Its `description` is the raw request. */
export function buildZapReceipt(input: {
  zapRequestRaw: string;
  bolt11: string;
  preimage?: string | null;
  paidAt: Date;
}): EventTemplate {
  const request = JSON.parse(input.zapRequestRaw) as Event;
  const tags: string[][] = [];
  for (const name of ["p", "e", "a", "k"]) {
    const tag = request.tags.find(([tagName, value]) =>
      tagName === name && value
    );
    if (tag) tags.push([name, tag[1]]);
  }
  tags.push(["P", request.pubkey], ["bolt11", input.bolt11], [
    "description",
    input.zapRequestRaw,
  ]);
  if (input.preimage) tags.push(["preimage", input.preimage]);
  return {
    kind: 9735,
    created_at: Math.round(input.paidAt.getTime() / 1000),
    content: "",
    tags,
  };
}

/** A relay URL the operator configured: trusted, so any ws or wss URL goes. */
function isOperatorRelayUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "wss:" || protocol === "ws:";
  } catch {
    return false;
  }
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal"];

/**
 * The shape a relay named in a zap request must have. The payer chooses these URLs, so Lite
 * must not be steered at its own network: wss only, no credentials, no literal IP address
 * (URL parsing has already turned `2130706433` and `0x7f.1` into `127.0.0.1`), no local name.
 * Whatever passes still has to resolve to public addresses (`receiptRelays`).
 */
export function isPublicRelayUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "wss:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    host === "" || host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host)
  ) {
    return false;
  }
  return host !== "localhost" &&
    !LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function parseIpv4(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) =>
    /^\d{1,3}$/.test(part) ? Number(part) : NaN
  );
  return octets.every((octet) => octet <= 255) ? octets : null;
}

/** The eight 16-bit groups of an IPv6 address, or null. An embedded dotted IPv4 tail is supported. */
function parseIpv6(text: string): number[] | null {
  if (!text.includes(":")) return null;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    const pieces = part.split(":");
    for (const [index, piece] of pieces.entries()) {
      if (piece.includes(".")) {
        const v4 = index === pieces.length - 1 ? parseIpv4(piece) : null;
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
        groups.push(parseInt(piece, 16));
      } else {
        return null;
      }
    }
    return groups;
  };
  const head = groupsOf(halves[0]);
  const tail = halves.length === 2 ? groupsOf(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  return missing >= 1
    ? [...head, ...new Array<number>(missing).fill(0), ...tail]
    : null;
}

/** [first address, prefix length] of every IPv4 range a relay must never resolve to. */
const RESERVED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network", unspecified
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

const ipv4Number = (octets: number[]) =>
  ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;

function isReservedIpv4(octets: number[]): boolean {
  const address = ipv4Number(octets);
  return RESERVED_IPV4.some(([first, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (address & mask) >>> 0 ===
      (ipv4Number(parseIpv4(first)!) & mask) >>> 0;
  });
}

/**
 * True for an address Lite must not connect to: loopback, private, link-local, unique-local,
 * CGNAT, multicast, unspecified or otherwise reserved, IPv4 or IPv6 (an IPv4-mapped IPv6
 * address is judged as its IPv4). Anything that is not an address counts as reserved.
 */
export function isReservedAddress(address: string): boolean {
  const v4 = parseIpv4(address);
  if (v4) return isReservedIpv4(v4);
  const g = parseIpv6(address);
  if (!g) return true;
  const embedded = (hi: number, lo: number) =>
    isReservedIpv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  // ::ffff:a.b.c.d is the IPv4 address a.b.c.d.
  if (g.slice(0, 5).every((group) => group === 0) && g[5] === 0xffff) {
    return embedded(g[6], g[7]);
  }
  // Only global unicast, 2000::/3, is ever a public host; that leaves ::/96 (unspecified,
  // loopback, IPv4-compatible), fc00::/7, fe80::/10, ff00::/8 and NAT64 out.
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && (g[1] < 0x0200 || g[1] === 0x0db8)) return true; // IETF assignments, Teredo, documentation
  if (g[0] === 0x2002) return embedded(g[1], g[2]); // 6to4 carries an IPv4 address
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return true; // documentation
  return false;
}

/** Resolves one record type of a hostname. A missing record rejects with `Deno.errors.NotFound`. */
export type ResolveHost = (
  hostname: string,
  type: "A" | "AAAA",
  signal: AbortSignal,
) => Promise<string[]>;

const defaultResolveHost: ResolveHost = (hostname, type, signal) =>
  Deno.resolveDns(hostname, type, { signal });

/** How long the DNS lookups of one relay may take. */
export const RELAY_RESOLVE_TIMEOUT_MS = 2000;

/**
 * True when the hostname has at least one address and every address, A and AAAA, is public.
 * A record type with no data is fine; any other failure, a timeout included, is a refusal.
 */
async function resolvesToPublicAddresses(
  hostname: string,
  resolveHost: ResolveHost,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });
  try {
    const lookups = Promise.allSettled(
      (["A", "AAAA"] as const).map((type) =>
        resolveHost(hostname, type, controller.signal)
      ),
    );
    const settled = await Promise.race([lookups, timedOut]);
    if (!settled) return false;
    const addresses: string[] = [];
    for (const result of settled) {
      if (result.status === "fulfilled") addresses.push(...result.value);
      else if (!(result.reason instanceof Deno.errors.NotFound)) return false;
    }
    return addresses.length > 0 && !addresses.some(isReservedAddress);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Where a receipt goes: the relays of the zap request that are public (shape and DNS),
 * unique and at most `MAX_REQUEST_RELAYS`, then the operator's own relays, which are trusted
 * and not checked. The request's relays are chosen by the payer: a relay that resolves to a
 * private address, or does not resolve, is never connected to.
 */
export async function receiptRelays(
  request: Event,
  options: {
    defaults?: readonly string[];
    resolveHost?: ResolveHost;
    timeoutMs?: number;
  } = {},
): Promise<string[]> {
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const timeoutMs = options.timeoutMs ?? RELAY_RESOLVE_TIMEOUT_MS;
  const candidates =
    (request.tags.find(([name]) => name === "relays")?.slice(1) ?? [])
      .filter(isPublicRelayUrl)
      .filter((relay, index, all) => all.indexOf(relay) === index)
      .slice(0, MAX_REQUEST_RELAYS);
  const checked = await Promise.all(candidates.map(async (relay) => {
    const hostname = new URL(relay).hostname.toLowerCase().replace(/\.$/, "");
    return await resolvesToPublicAddresses(hostname, resolveHost, timeoutMs)
      ? relay
      : null;
  }));
  const fromRequest = checked.filter((relay): relay is string =>
    relay !== null
  );
  return [
    ...fromRequest,
    ...(options.defaults ?? []).filter(isOperatorRelayUrl).filter((relay) =>
      !fromRequest.includes(relay)
    ),
  ];
}

export type ZapReceiptInput = {
  zapRequestRaw: string;
  bolt11: string;
  preimage?: string | null;
  paidAt: Date;
  paymentHash: string;
  userId: number;
};

export type ZapReceiptPublisher = (input: ZapReceiptInput) => Promise<void>;

export type PublishToRelays = (
  relays: string[],
  event: VerifiedEvent,
) => Promise<PromiseSettledResult<unknown>[]>;

/** What the default transport needs of a relay pool; `SimplePool` is one. */
export type RelayPool = {
  publish(relays: string[], event: VerifiedEvent): Promise<unknown>[];
  close(relays: string[]): void;
};

/** Signs the receipt with the key the well-known answer advertises and publishes it. Fails only before publishing. */
export function createZapReceiptPublisher(options: {
  privateKey?: string;
  defaultRelays?: readonly string[];
  publishToRelays?: PublishToRelays;
  /** Builds the pool the default transport publishes with. A pool lives for one publish only. */
  createPool?: () => RelayPool;
  resolveHost?: ResolveHost;
  resolveTimeoutMs?: number;
} = {}): ZapReceiptPublisher {
  const privateKey = options.privateKey ?? NOSTR_NIP57_PRIVATE_KEY;
  const defaultRelays = options.defaultRelays ?? NOSTR_ZAP_RELAYS;
  const createPool = options.createPool ?? (() => new SimplePool());
  // A pool per publish, closed after it: no socket to a relay the payer named outlives the receipt.
  const publishToRelays: PublishToRelays = options.publishToRelays ??
    (async (relays, event) => {
      const pool = createPool();
      try {
        return await Promise.allSettled(pool.publish(relays, event));
      } finally {
        pool.close(relays);
      }
    });

  return async (input) => {
    if (!privateKey) {
      throw new Error("NOSTR_NIP57_PRIVATE_KEY is not configured");
    }
    const request = JSON.parse(input.zapRequestRaw) as Event;
    const relays = await receiptRelays(request, {
      defaults: defaultRelays,
      resolveHost: options.resolveHost,
      timeoutMs: options.resolveTimeoutMs,
    });
    if (relays.length === 0) {
      logger.error("no relays for the zap receipt", {
        event: "zap_receipt_no_relays",
        user_id: input.userId,
        payment_hash: input.paymentHash,
      });
      return;
    }
    const receipt = finalizeEvent(
      buildZapReceipt(input),
      hexToBytes(privateKey),
    );
    const results = await publishToRelays(relays, receipt);
    const failed = relays.filter((_, index) =>
      results[index]?.status !== "fulfilled"
    );
    if (failed.length === relays.length) {
      logger.error("failed to publish zap", {
        event: "zap_receipt_publish_failed",
        user_id: input.userId,
        event_id: receipt.id,
        payment_hash: input.paymentHash,
        failed_relays: failed,
      });
      return;
    }
    logger.debug("published zap", {
      event: "zap_receipt_published",
      user_id: input.userId,
      event_id: receipt.id,
      payment_hash: input.paymentHash,
      successful_relays: relays.filter((relay) => !failed.includes(relay)),
      failed_relays: failed,
    });
  };
}

/** Whether a user's destination can produce receipts, so the well-known answer may advertise zaps for it. */
export function advertisesZaps(user: { destination?: string | null }): boolean {
  return !!NOSTR_NIP57_PUBLIC_KEY &&
    (user.destination === "nwc" || user.destination === "spark");
}

/** Called with the payment hash of a Spark invoice at the moment this call settled it. */
export type SparkSettledHook = (paymentHash: string) => Promise<void>;

type SettledInvoiceRow = {
  userId: number;
  mintedBy: string;
  paymentRequest: string;
  preimage: string | null;
  settledAt: Date | null;
  metadata: unknown;
};

/**
 * The receipt of a Spark zap. The settlement is write-once and this runs only for the write that
 * settled the invoice, so a webhook and a reconciliation that both see the payment publish one
 * receipt. It never throws: a failed publish is logged (without the preimage) and lost, as it is for NWC.
 */
export function createSparkZapReceiptHook(deps: {
  db: {
    findInvoiceByPaymentHash(
      paymentHash: string,
    ): Promise<SettledInvoiceRow | null>;
  };
  publish: ZapReceiptPublisher;
  now?: () => Date;
}): SparkSettledHook {
  const now = deps.now ?? (() => new Date());
  return async (paymentHash) => {
    try {
      const invoice = await deps.db.findInvoiceByPaymentHash(paymentHash);
      if (!invoice || invoice.mintedBy !== "spark" || !invoice.preimage) return;
      const zapRequestRaw = zapRequestFromMetadata(invoice.metadata);
      if (!zapRequestRaw) return;
      await deps.publish({
        zapRequestRaw,
        bolt11: invoice.paymentRequest,
        preimage: invoice.preimage,
        paidAt: invoice.settledAt ?? now(),
        paymentHash,
        userId: invoice.userId,
      });
    } catch (error) {
      logger.error("zap receipt failed", {
        event: "zap_receipt_failed",
        payment_hash: paymentHash,
        errorName: error instanceof Error ? error.name : "Error",
      });
    }
  };
}

/** Runs the hook without waiting for it: a settlement never waits on, or fails because of, a relay. */
export function runSettledHook(
  hook: SparkSettledHook | undefined,
  paymentHash: string,
): void {
  if (!hook) return;
  Promise.resolve().then(() => hook(paymentHash)).catch((error) => {
    logger.error("zap receipt failed", {
      event: "zap_receipt_failed",
      payment_hash: paymentHash,
      errorName: error instanceof Error ? error.name : "Error",
    });
  });
}
