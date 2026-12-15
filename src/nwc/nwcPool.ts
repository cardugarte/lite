import { nwc } from "npm:@getalby/sdk";
import { decrypt } from "../db/aesgcm.ts";
import { DB } from "../db/db.ts";
import { logger } from "../logger.ts";
import { preimageMatchesPaymentHash } from "../preimage.ts";
import { shouldSubscribeNwc } from "../spark/destination.ts";
import { createZapReceiptPublisher, type ZapReceiptPublisher, zapRequestFromMetadata } from "../zaps/zapper.ts";

/** The transaction with its preimage replaced, safe to log. */
function redactTransaction<T extends { preimage?: unknown }>(transaction: T): T {
  return transaction?.preimage ? { ...transaction, preimage: "[redacted]" } : transaction;
}

type NwcNotificationClient = {
  subscribeNotifications(
    callback: (notification: nwc.Nip47Notification) => Promise<void>,
    types: Array<"payment_received">,
  ): unknown;
  close?: () => void;
};

export class NWCPool {
  private readonly _db: DB;
  private readonly publishReceipt: ZapReceiptPublisher;
  private readonly decryptFn: (secret: string) => Promise<string>;
  private readonly createClient: (connectionSecret: string) => NwcNotificationClient;
  private readonly clients = new Map<number, NwcNotificationClient>();

  constructor(
    db: DB,
    decryptFn: (secret: string) => Promise<string> = decrypt,
    createClient: (connectionSecret: string) => NwcNotificationClient = (connectionSecret) =>
      new nwc.NWCClient({
        nostrWalletConnectUrl: connectionSecret,
      }),
    publishReceipt: ZapReceiptPublisher = createZapReceiptPublisher(),
  ) {
    this._db = db;
    this.publishReceipt = publishReceipt;
    this.decryptFn = decryptFn;
    this.createClient = createClient;
  }

  async init() {
    const users = await this._db.getAllUsers();
    for (const user of users) {
      if (!shouldSubscribeNwc(user)) continue;
      const connectionSecret = await this.decryptFn(user.encryptedConnectionSecret as string);
      this.subscribeUser(connectionSecret, user.id);
    }
  }

  unsubscribeUser(userId: number) {
    const existing = this.clients.get(userId);
    if (!existing) return;
    existing.close?.();
    this.clients.delete(userId);
  }

  subscribeUser(connectionSecret: string, userId: number) {
    this.unsubscribeUser(userId);
    logger.debug("subscribing to user", { userId });
    const nwcClient = this.createClient(connectionSecret);
    this.clients.set(userId, nwcClient);

    nwcClient.subscribeNotifications(
      async (notification) => {
        logger.debug("received notification", {
          userId,
          notification: { ...notification, notification: redactTransaction(notification.notification) },
        });
        if (notification.notification_type === "payment_received") {
          const transaction = notification.notification
          try {
            // A preimage that hashes to another value proves nothing about this
            // invoice: neither settle it nor publish a zap receipt for it.
            if (!preimageMatchesPaymentHash(transaction.preimage, transaction.payment_hash)) {
              logger.warn("nwc preimage mismatch", {
                event: "nwc_preimage_mismatch",
                user_id: userId,
                payment_hash: transaction.payment_hash,
                source: "notification",
              });
              return;
            }
            await this._db.markInvoiceSettled(userId, transaction)
            await this.publishZap(userId, transaction)
          } catch (error) {
            logger.error("error processing payment_received notification", {
              userId,
              transaction: redactTransaction(transaction),
              error,
            });
          }
        }
      },
      ["payment_received"]
    );
  }

  async publishZap(userId: number, transaction: nwc.Nip47Transaction) {
    const metadata = transaction.metadata;
    // Invoices minted before `nostr_raw` was stored kept the parsed event only.
    const zapRequestRaw = zapRequestFromMetadata(metadata) ??
      (metadata?.nostr ? JSON.stringify(metadata.nostr) : null);
    if (!zapRequestRaw) {
      return;
    }

    await this.publishReceipt({
      zapRequestRaw,
      bolt11: transaction.invoice,
      preimage: transaction.preimage,
      paidAt: new Date(transaction.settled_at * 1000),
      paymentHash: transaction.payment_hash,
      userId,
    });
  }
}
