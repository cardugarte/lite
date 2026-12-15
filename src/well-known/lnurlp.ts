import { Hono } from "hono";
import { BASE_URL, LNURL_DOMAIN, NOSTR_NIP57_PUBLIC_KEY } from "../constants.ts";
import { DB } from "../db/db.ts";
import { logger } from "../logger.ts";
import { maxSendableMsats } from "../spark/destination.ts";
import { advertisesZaps } from "../zaps/zapper.ts";

function getLnurlMetadata(username: string): string {
  return JSON.stringify([
    ["text/identifier", `${username}@${LNURL_DOMAIN}`],
    ["text/plain", `Sats for ${username}`],
  ])
}

export function createLnurlWellKnownApp(db: DB) {
  const hono = new Hono();

  hono.get("/:username", async (c) => {
    try {
      const username = c.req.param("username");

      logger.debug("LNURLp request", { username });

      // check the user exists
      const user = await db.findUser(username);

      return c.json({
        tag: "payRequest",
        commentAllowed: 255,
        callback: `${BASE_URL}/lnurlp/${username}/callback`,
        minSendable: 1000,
        maxSendable: maxSendableMsats(user),
        metadata: getLnurlMetadata(username),
        payerData: {
          name: {
            mandatory: false
          },
          email: {
            mandatory: false
          },
          pubkey: {
            mandatory: false
          }
        },
        // Only a destination whose payments end in a receipt: NWC and Spark both do.
        ...(advertisesZaps(user) ? {
          nostrPubkey: NOSTR_NIP57_PUBLIC_KEY,
          allowsNostr: true,
        } : {})
      });
    } catch (error) {
      return c.json({ status: "ERROR", reason: "" + error });
    }
  });

  return hono;
}
