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

/**
 * The relays named in a zap request that a receipt may go to: well-known public relays. The
 * payer chooses the request's relays, and the relay pool resolves a name again when it connects,
 * so a DNS check before connecting cannot stop a name that answers public, then private (DNS
 * rebinding). Lite connects only to these names and to the operator's relays.
 */
export const KNOWN_PUBLIC_RELAYS: readonly string[] = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.nostr.band",
  "wss://relay.snort.social",
  "wss://nostr.wine",
  "wss://nostr.mom",
];

/** A relay URL the operator configured: trusted, so any ws or wss URL goes. */
function isOperatorRelayUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "wss:" || protocol === "ws:";
  } catch {
    return false;
  }
}

/**
 * The canonical well-known relay a payer-named URL stands for, or null. Only `wss://` on the
 * default port, without credentials, whose hostname is exactly one of `KNOWN_PUBLIC_RELAYS`
 * (case and a trailing dot aside). Its path and query are dropped: the receipt goes to the
 * canonical URL, never to a string the payer wrote.
 */
function knownPublicRelay(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== "wss:" || url.username || url.password || url.port !== ""
  ) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return KNOWN_PUBLIC_RELAYS.find((relay) =>
    new URL(relay).hostname === host
  ) ??
    null;
}

/**
 * Where a receipt goes: the relays of the zap request that are well-known public relays
 * (`KNOWN_PUBLIC_RELAYS`), as their canonical URLs, then the operator's own relays, which are
 * trusted. Every other relay the payer names is dropped without any lookup, so Lite never
 * opens a socket to a host the payer controls.
 */
export function receiptRelays(
  request: Event,
  options: { defaults?: readonly string[] } = {},
): string[] {
  const relays: string[] = [];
  for (
    const named of request.tags.find(([name]) => name === "relays")?.slice(1) ??
      []
  ) {
    const relay = knownPublicRelay(named);
    if (relay && !relays.includes(relay)) relays.push(relay);
  }
  for (const relay of (options.defaults ?? []).filter(isOperatorRelayUrl)) {
    if (!relays.includes(relay)) relays.push(relay);
  }
  return relays;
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
} = {}): ZapReceiptPublisher {
  const privateKey = options.privateKey ?? NOSTR_NIP57_PRIVATE_KEY;
  const defaultRelays = options.defaultRelays ?? NOSTR_ZAP_RELAYS;
  const createPool = options.createPool ?? (() => new SimplePool());
  // A pool per publish, closed after it: no socket a receipt opens outlives it.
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
    const relays = receiptRelays(request, { defaults: defaultRelays });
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
