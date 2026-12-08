// Early buyers Kept finds on the chain are watched apart from team wallets: their
// moves are never called a team wallet's, and they raise no team-wallet warning.
// Every kind of sealed record has a title of its own, never "Period undefined".

import { describe, expect, it } from "vitest";
import { harness } from "./helpers";
import { alertsOf, EARLY_BUYER, isEarlyBuyer, trackKeptWatch, walletRole } from "../src/server/keptwatch";
import { recordTitle } from "../src/lib/keptRecords";
import type { RecordKind } from "../src/server/kept";

const TOKEN = "0x9aa68a205954083361669187e79809b459658c14";

describe("an early buyer", () => {
  it("is not a team wallet, by its label and source", () => {
    expect(isEarlyBuyer({ source: "chain", label: EARLY_BUYER })).toBe(true);
    expect(walletRole({ source: "chain", label: EARLY_BUYER })).toBe("early buyer");
    for (const w of [
      { source: "chain", label: "Creator wallet" },
      { source: "chain", label: "Launch supply" },
      { source: "team", label: EARLY_BUYER },
    ]) {
      expect(isEarlyBuyer(w)).toBe(false);
      expect(walletRole(w)).toBe("team wallet");
    }
  });

  it("has its earlier moves retitled, and raises no team-wallet warning", () => {
    const h = harness();
    const now = Date.now();
    const ins = h.db.prepare("INSERT INTO kept_wallets (id, address, claim_id, wallet, label, created_at, record_id, watch_from, source, reason) VALUES (?, ?, 'c', ?, ?, ?, 'r', ?, ?, 'x')");
    ins.run("w-early", TOKEN, "0x1d2bfec0994308b88ef9c92e71bafe87c5e39513", EARLY_BUYER, new Date(now).toISOString(), now, "chain");
    ins.run("w-team", TOKEN, "0x965cb523f66463815afdad01bc8c816849bba0e6", "Creator wallet", new Date(now).toISOString(), now, "chain");
    const ev = h.db.prepare("INSERT INTO kept_events (id, address, kind, ref, title, body, url, at) VALUES (?, ?, 'move', ?, ?, 'b', '/u', ?)");
    ev.run("e1", TOKEN, "w-early:0xabc:1", "TensorGrid, team wallet sold TGRD", now - 1000);
    ev.run("e2", TOKEN, "w-team:0xdef:2", "TensorGrid, team wallet sold TGRD", now - 2000);
    trackKeptWatch(h.db);
    const titles = Object.fromEntries((h.db.prepare("SELECT id, title FROM kept_events").all() as { id: string; title: string }[]).map((r) => [r.id, r.title]));
    expect(titles).toEqual({ e1: "TensorGrid, early buyer sold TGRD", e2: "TensorGrid, team wallet sold TGRD" });
    expect(alertsOf(h.db, TOKEN, now).map((a) => a.title)).toEqual(["TensorGrid, team wallet sold TGRD"]);
  });
});

describe("the sealed record list", () => {
  it("names every kind of record, and the clean supply record as such", () => {
    const kinds: RecordKind[] = ["claim", "promise", "period", "revoked", "launch", "update", "link", "wallet", "withdrawn", "clean", "unclean", "bond", "preclaim", "threat"];
    for (const k of kinds) expect(recordTitle(k, {})).not.toMatch(/undefined|Period /);
    expect(recordTitle("clean", { clean: true })).toBe("Clean supply confirmed");
    expect(recordTitle("period", { result: "kept" })).toBe("Promise period kept");
    expect(recordTitle("wallet", { found: "chain", label: EARLY_BUYER })).toBe("Early buyer found on chain");
    expect(recordTitle("wallet", { found: "chain", label: "Creator wallet" })).toBe("Wallet found on chain");
    expect(recordTitle("wallet", {})).toBe("Team wallet named");
    expect(recordTitle("threat", { kind: "x" })).toBe("Fake X account recorded");
  });
});
