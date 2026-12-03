"use client";

// Checks a team update's signature right here, in the visitor's browser, against the key the update names.

import { useState } from "react";
import { keptKeyFingerprint, keptUpdateHolds, type KeptUpdateStatement } from "@sigil/core";

export function SignatureCheck({ statement, signature }: { statement: KeptUpdateStatement; signature: string }) {
  const [result, setResult] = useState<boolean | null>(null);
  return result === null ? (
    <button type="button" className="text-button kept-sigcheck" onClick={() => setResult(keptUpdateHolds(statement, signature))}>
      Check the signature
    </button>
  ) : (
    <span className="kept-sigcheck-result" data-ok={result} role="status">
      {result ? `Signature holds, key ${keptKeyFingerprint(statement.signingKey)}` : "The signature does not hold"}
    </span>
  );
}
