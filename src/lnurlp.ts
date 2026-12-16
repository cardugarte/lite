import { Hono } from "hono";
import { nwc } from "npm:@getalby/sdk";
import { logger } from "./logger.ts";
import { BASE_URL, INVOICE_EXPIRY_SECS } from "./constants.ts";
import { DB } from "./db/db.ts";
import { createMissingSettlementReporter, verifyInvoiceSettlement } from "./lud21-verify.ts";
import { descriptionFromBolt11, descriptionHashFromBolt11 } from "./spark/bolt11.ts";
import { isSparkUser, SPARK_MAX_RECEIVE_SATS } from "./spark/destination.ts";
import type { SparkMinter } from "./spark/minter.ts";
import type { SparkReconciler } from "./spark/reconcile.ts";
import { fitsBolt11Description, parseZapRequest, zapRequestDescriptionHash } from "./zaps/zapper.ts";

const ZAP_TOO_LONG = "Zap request too long for this wallet";
const ZAP_NOT_COMMITTED = "The wallet did not commit the invoice to the zap request.";

/** True when `read` yields `expected`; an invoice that cannot be decoded is never a match. */
function carries<T>(read: () => T, expected: T): boolean {
  try {
    return read() === expected;
  } catch {
    return false;
  }
}

export type LnurlAppOptions = {
  /** Seconds an invoice stays payable. Defaults to the `INVOICE_EXPIRY_SECS` setting. */
  invoiceExpirySecs?: number;
  /** Settles a Spark invoice whose webhook was lost, from the SSP list. Absent where there is no minter. */
  sparkReconciler?: SparkReconciler;
};

export function createLnurlApp(
  db: DB,
  sparkMinter?: SparkMinter,
  now: () => Date = () => new Date(),
  options: LnurlAppOptions = {},
) {
  const invoiceExpirySecs = options.invoiceExpirySecs ?? INVOICE_EXPIRY_SECS;
  const hono = new Hono();
  // A lost webhook leaves a paid Spark invoice unsettled; this is how it shows up in the logs.
  const reportMissingSettlement = createMissingSettlementReporter({
    now,
    log: (fields) => logger.warn("spark settlement missing", { event: "spark_settlement_missing", ...fields }),
  });

  hono.get("/:username/callback", async (c) => {
    try {
      const username = c.req.param("username");
      const amount = c.req.query("amount");
      const comment = c.req.query("comment") || "";
      const payerData = c.req.query("payerdata") ? JSON.parse(c.req.query("payerdata") || "") : null;
      // Hono has already URL-decoded the value once. These are the exact bytes the payer
      // signed, and the only string a hash or a receipt may be made from.
      const nostr = c.req.query("nostr") || null;

      logger.debug("LNURLp callback", { username, amount, comment, payer_data: payerData, nostr });

      if (!amount) {
        throw new Error("No amount provided");
      }

      const zap = nostr ? parseZapRequest(nostr, +amount) : null;
      if (zap && !zap.ok) {
        return c.json({ status: "ERROR", reason: zap.reason });
      }
      const zapRequest = zap?.ok ? zap.zap : undefined;

      // A zap is minted with the request as the invoice's commitment (NIP-57 Appendix D):
      // a Spark invoice carries it as its description, an NWC invoice as its description hash.
      const description = zapRequest ? zapRequest.event.content : comment;

      const user = await db.findUser(username);
      const amountMsats = Math.floor(+amount / 1000) * 1000;
      const metadata = {
        comment: comment || undefined,
        payer_data: payerData || undefined,
        nostr_raw: zapRequest?.raw,
      };

      if (isSparkUser(user)) {
        if (!user.sparkIdentityPubkey) {
          throw new Error("spark user missing identity pubkey");
        }
        if (!sparkMinter) {
          throw new Error("spark minter is not configured");
        }
        if (Math.floor(+amount / 1000) > SPARK_MAX_RECEIVE_SATS) {
          throw new Error(`amount above the ${SPARK_MAX_RECEIVE_SATS} sat limit of this wallet`);
        }
        // The SDK cannot set a description hash, so the whole request is the description.
        if (zapRequest && !fitsBolt11Description(zapRequest.raw)) {
          return c.json({ status: "ERROR", reason: ZAP_TOO_LONG });
        }
        const sparkDescription = zapRequest ? zapRequest.raw : description;
        const minted = await sparkMinter.createInvoice({
          receiverIdentityPubkey: user.sparkIdentityPubkey,
          amountSats: Math.floor(+amount / 1000),
          memo: sparkDescription,
          expirySecs: invoiceExpirySecs,
        });
        if (zapRequest && !carries(() => descriptionFromBolt11(minted.invoice), zapRequest.raw)) {
          return c.json({ status: "ERROR", reason: ZAP_NOT_COMMITTED });
        }
        await db.createInvoice(user.id, {
          amount: amountMsats,
          description: sparkDescription,
          invoice: minted.invoice,
          payment_hash: minted.paymentHash,
          metadata,
        } as unknown as nwc.Nip47Transaction, {
          by: "spark",
          receiverPubkey: minted.receiverPubkey,
        });
        return c.json({
          verify: `${BASE_URL}/lnurlp/${username}/verify/${minted.paymentHash}`,
          routes: [],
          pr: minted.invoice,
        });
      }

      if (!user.connectionSecret) {
        throw new Error("user missing connection secret");
      }

      const nwcClient = new nwc.NWCClient({
        nostrWalletConnectUrl: user.connectionSecret,
      });

      const descriptionHash = zapRequest ? zapRequestDescriptionHash(zapRequest.raw) : undefined;
      const transaction = await nwcClient.makeInvoice({
        amount: amountMsats,
        description,
        ...(descriptionHash ? { description_hash: descriptionHash } : {}),
        metadata,
        expiry: invoiceExpirySecs,
      });
      // A wallet that ignores `description_hash` would hand back an invoice the payer must reject.
      if (descriptionHash && !carries(() => descriptionHashFromBolt11(transaction.invoice), descriptionHash)) {
        return c.json({ status: "ERROR", reason: ZAP_NOT_COMMITTED });
      }

      await db.createInvoice(user.id, transaction, { by: "nwc" });

      return c.json({
        verify: `${BASE_URL}/lnurlp/${username}/verify/${transaction.payment_hash}`,
        routes: [],
        pr: transaction.invoice,
      });
    } catch (error) {
      return c.json({ status: "ERROR", reason: "" + error });
    }
  });

  hono.get("/:username/verify/:payment_hash", async (c) => {
    const username = c.req.param("username");
    const paymentHash = c.req.param("payment_hash");

    logger.debug("LNURLp verify", { username, payment_hash: paymentHash });

    let invoice = null;
    try {
      invoice = await db.findInvoice(paymentHash);
    } catch {
      invoice = null;
    }

    let user = null;
    try {
      user = await db.findUser(username);
    } catch {
      user = null;
    }

    const body = await verifyInvoiceSettlement({
      invoice,
      ownerUserId: user?.id ?? null,
      ownerDestination: user?.destination ?? null,
      lookupInvoice: async () => {
        // Only reached for an NWC invoice whose owner is still on NWC.
        if (!user?.connectionSecret) return null;
        const nwcClient = new nwc.NWCClient({
          nostrWalletConnectUrl: user.connectionSecret,
        });
        return await nwcClient.lookupInvoice({ payment_hash: paymentHash });
      },
      markSettled: async (lookup) => {
        if (!user || !lookup.preimage) return;
        await db.markInvoiceSettled(user.id, {
          payment_hash: paymentHash,
          preimage: lookup.preimage,
          settled_at: lookup.settled_at ?? Math.floor(Date.now() / 1000),
        } as nwc.Nip47Transaction);
      },
      reconcileSpark: options.sparkReconciler,
      onMissingSettlement: reportMissingSettlement,
      now,
      onPreimageMismatch: (stored) =>
        logger.warn("nwc preimage mismatch", {
          event: "nwc_preimage_mismatch",
          user_id: stored.userId,
          payment_hash: stored.paymentHash,
          source: "lookup",
        }),
    });

    return c.json(body);
  });

  return hono;
}
