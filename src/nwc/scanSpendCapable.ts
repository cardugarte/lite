/**
 * Read-only report of NWC rows whose grant can spend, or could not be read.
 * Prints id, nostr pubkey, and offending method names. Never prints a
 * connection string and never writes a row.
 */
import { assessNwcBindCapabilities, isSpendingNwcMethod, readNwcBindCapabilities } from "./nwcCapabilities.ts";
import type { NwcCapabilityRead, ReadNwcCapabilities } from "./nwcCapabilities.ts";

export type NwcScanSource = {
  id: number;
  nostrPubkey: string;
  destination: string;
  encryptedConnectionSecret: string | null;
};

export type NwcScanRow = {
  id: number;
  nostrPubkey: string;
  encryptedConnectionSecret: string | null;
};

export type NwcScanFinding = {
  id: number;
  nostrPubkey: string;
  /** Spending methods from the judged list. Empty when the grant could not be read. */
  offendingMethods: string[];
};

/** Rows with destination nwc, and only the fields the scan needs. */
export function nwcDestinationRows(users: readonly NwcScanSource[]): NwcScanRow[] {
  return users
    .filter((user) => user.destination === "nwc")
    .map((user) => ({
      id: user.id,
      nostrPubkey: user.nostrPubkey,
      encryptedConnectionSecret: user.encryptedConnectionSecret,
    }));
}

function offendingMethods(read: NwcCapabilityRead): string[] {
  if (read.kind === "unavailable") return [];
  const list = read.kind === "methods" ? read.methods : read.capabilities;
  return list.map((method) => method.trim()).filter((method) => method.length > 0 && isSpendingNwcMethod(method));
}

/**
 * Resolves each row with the same rule as a bind. Receive-only rows are
 * omitted. A row that cannot be decrypted or whose grant cannot be read is
 * reported with an empty method list. Plaintext secrets are not returned.
 */
export async function scanNwcSpendCapabilities(args: {
  rows: readonly NwcScanRow[];
  decryptSecret: (ciphertext: string) => Promise<string>;
  readCapabilities: ReadNwcCapabilities;
}): Promise<NwcScanFinding[]> {
  const findings: NwcScanFinding[] = [];
  for (const row of args.rows) {
    const finding = { id: row.id, nostrPubkey: row.nostrPubkey, offendingMethods: [] as string[] };
    if (!row.encryptedConnectionSecret) {
      findings.push(finding);
      continue;
    }
    let secret: string;
    try {
      secret = await args.decryptSecret(row.encryptedConnectionSecret);
    } catch {
      findings.push(finding);
      continue;
    }
    let read: NwcCapabilityRead;
    try {
      read = await args.readCapabilities(secret);
    } catch {
      read = { kind: "unavailable" };
    }
    if (assessNwcBindCapabilities(read).ok) continue;
    finding.offendingMethods = offendingMethods(read);
    findings.push(finding);
  }
  return findings;
}

/** One stdout line. The three fields are the whole line. */
export function formatNwcScanFinding(finding: NwcScanFinding): string {
  return JSON.stringify({
    id: finding.id,
    nostrPubkey: finding.nostrPubkey,
    offendingMethods: finding.offendingMethods,
  });
}

async function main() {
  const { DB } = await import("../db/db.ts");
  const { decrypt } = await import("../db/aesgcm.ts");
  const db = new DB();
  try {
    const users = await db.getAllUsers();
    const findings = await scanNwcSpendCapabilities({
      rows: nwcDestinationRows(users),
      decryptSecret: decrypt,
      readCapabilities: readNwcBindCapabilities,
    });
    for (const finding of findings) {
      console.log(formatNwcScanFinding(finding));
    }
  } finally {
    await db.close();
  }
}

if (import.meta.main) {
  await main();
}
