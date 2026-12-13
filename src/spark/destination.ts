export function isSparkUser(user: {
  destination?: string | null;
  sparkIdentityPubkey?: string | null;
}): boolean {
  return user.destination === "spark";
}

/** Travelsats rule: a Spark wallet in the app holds at most 2,000,000 sats, so one invoice never asks for more. */
export const SPARK_MAX_RECEIVE_SATS = 2_000_000;
const DEFAULT_MAX_SENDABLE_MSATS = 10_000_000_000;

/** The LNURL-pay maximum for a user: the Spark wallet limit for Spark users, unchanged for NWC. */
export function maxSendableMsats(user: { destination?: string | null }): number {
  return isSparkUser(user) ? SPARK_MAX_RECEIVE_SATS * 1000 : DEFAULT_MAX_SENDABLE_MSATS;
}

export function shouldSubscribeNwc(user: {
  destination?: string | null;
  encryptedConnectionSecret?: string | null;
}): boolean {
  return user.destination === "nwc" && !!user.encryptedConnectionSecret;
}

export type CreateUserBody = {
  connectionSecret?: string;
  sparkIdentityPubkey?: string;
  username?: string;
  nostrPubkey?: string;
};

const SPARK_CREATE_REJECTED =
  "sparkIdentityPubkey is not accepted; register Spark addresses through the signed LNURL register";

export type CreateUserRoute =
  | { kind: "nwc"; connectionSecret: string }
  | { kind: "error"; reason: string; status: 400 };

export function routeCreateUser(body: CreateUserBody): CreateUserRoute {
  if ("sparkIdentityPubkey" in body) {
    return { kind: "error", reason: SPARK_CREATE_REJECTED, status: 400 };
  }
  if (!body.connectionSecret) {
    return {
      kind: "error",
      reason: "no connection secret provided",
      status: 400,
    };
  }
  return { kind: "nwc", connectionSecret: body.connectionSecret };
}
