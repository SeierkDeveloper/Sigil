// The title each kind of Kept's sealed records shows in the list on a token's page.

const THREAT: Record<string, string> = { token: "Copy token recorded", site: "Lookalike site recorded", x: "Fake X account recorded" };

export function recordTitle(kind: string, record: Record<string, unknown>): string {
  switch (kind) {
    case "claim":
      return "Claim verified";
    case "promise":
      return "Promise approved";
    case "period":
      return record.result === "kept" ? "Promise period kept" : record.result === "broken" ? "Promise period broken" : "Promise period checked";
    case "revoked":
      return "Verification withdrawn";
    case "launch":
      return record.preclaim ? "Verified from block one" : "Launch on QHooks recorded";
    case "preclaim":
      return "Pre-claim approved";
    case "update":
      return "Update signed";
    case "link":
      return "Official link listed";
    case "wallet":
      if (record.found !== "chain") return "Team wallet named";
      return record.label === "Early buyer" ? "Early buyer found on chain" : "Wallet found on chain";
    case "withdrawn":
      return "Promise withdrawn";
    case "clean":
      return "Clean supply confirmed";
    case "unclean":
      return "Clean mark lost";
    case "bond":
      return "SIGIL bonded behind a promise";
    case "threat":
      return THREAT[String(record.kind)] ?? "Threat recorded";
    default:
      return "Record sealed";
  }
}
