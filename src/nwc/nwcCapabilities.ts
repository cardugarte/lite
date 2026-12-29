/**
 * Receive-only policy for an NWC secret Lite is about to store.
 * get_info.methods is the grant of this connection. Kind 13194 is used only
 * when get_info does not return a list. The two lists are never merged.
 * Secrets are not logged.
 */
import { nwc } from "npm:@getalby/sdk";

export const NWC_SPENDING_BIND_ERROR =
  "This connection can spend from your wallet. Create a receive-only connection that can only make and look up invoices, then try again.";

export const NWC_CAPABILITIES_UNAVAILABLE_ERROR =
  "Could not read what this connection is allowed to do. It was not saved. Check the connection and try again.";

export type NwcCapabilityRead =
  | { kind: "methods"; methods: readonly string[] }
  | { kind: "info-event"; capabilities: readonly string[] }
  | { kind: "unavailable" };

/** The slice of an NWC client the check uses. Tests pass a fake. */
export interface NwcCapabilityClient {
  getInfo: () => Promise<{ methods?: readonly string[] | null }>;
  getWalletServiceInfo: () => Promise<{ capabilities?: readonly string[] | null }>;
  close: () => void;
}

export type NwcBindDecision =
  | { ok: true }
  | { ok: false; code: "NWC_SPENDING_NOT_ALLOWED" | "NWC_CAPABILITIES_UNAVAILABLE"; error: string };

export type ReadNwcCapabilities = (connectionSecret: string) => Promise<NwcCapabilityRead>;

/** A method that can move funds, or mint a child connection that can. */
export function isSpendingNwcMethod(method: string): boolean {
  const name = method.trim().toLowerCase();
  if (name.startsWith("pay_") || name.startsWith("multi_pay_")) return true;
  return name === "settle_hold_invoice" || name === "create_connection";
}

function namesOf(values: readonly string[] | null | undefined): string[] {
  if (!values) return [];
  return values.map((value) => value.trim()).filter((value) => value.length > 0);
}

function advertised(read: NwcCapabilityRead): readonly string[] | null {
  if (read.kind === "unavailable") return null;
  const list = read.kind === "methods" ? read.methods : read.capabilities;
  const names = namesOf(list);
  return names.length > 0 ? names : null;
}

/** Fail closed: no list, or any spending method, refuses the write. */
export function assessNwcBindCapabilities(read: NwcCapabilityRead): NwcBindDecision {
  const methods = advertised(read);
  if (!methods) {
    return {
      ok: false,
      code: "NWC_CAPABILITIES_UNAVAILABLE",
      error: NWC_CAPABILITIES_UNAVAILABLE_ERROR,
    };
  }
  if (methods.some(isSpendingNwcMethod)) {
    return { ok: false, code: "NWC_SPENDING_NOT_ALLOWED", error: NWC_SPENDING_BIND_ERROR };
  }
  return { ok: true };
}

export function openNwcCapabilityClient(connectionSecret: string): NwcCapabilityClient {
  return new nwc.NWCClient({ nostrWalletConnectUrl: connectionSecret });
}

/**
 * get_info methods are the grant of this connection. Kind 13194 is used only
 * when get_info does not return a list. The two lists are never merged.
 */
export async function readNwcBindCapabilities(
  connectionSecret: string,
  openClient: (
    connectionSecret: string,
  ) => NwcCapabilityClient | Promise<NwcCapabilityClient> = openNwcCapabilityClient,
): Promise<NwcCapabilityRead> {
  let client: NwcCapabilityClient;
  try {
    client = await openClient(connectionSecret);
  } catch {
    return { kind: "unavailable" };
  }
  try {
    try {
      const info = await client.getInfo();
      const methods = namesOf(info?.methods);
      if (methods.length > 0) return { kind: "methods", methods };
    } catch {
      // The error can embed the connection string. Do not log it.
    }
    try {
      const info = await client.getWalletServiceInfo();
      const capabilities = namesOf(info?.capabilities);
      if (capabilities.length > 0) return { kind: "info-event", capabilities };
    } catch {
      // Neither source answered. Do not log the error.
    }
    return { kind: "unavailable" };
  } finally {
    try {
      client.close();
    } catch {
      // Closing a relay must not hide the decision above.
    }
  }
}
