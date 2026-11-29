// `npm run kept:seed-sigil -w @sigil/web`: records Sigil's own token in Sigil Kept as
// verified, with its daily burn promise (SIGIL_BURN_POT), in the node's database (SIGIL_DB, or sigil.db in
// SIGIL_DATA_DIR, or web/.data). Safe to run again. Prints the claim key once: keep it,
// it adds promises checked on the chain later through /kept/claim. Needs SIGIL_TOKEN_SYMBOL, as the token page does.

import { it } from "vitest";
import { getDb } from "../src/server/db";
import { burnPotFromEnv, seedSigil, siteFileToken, SIGIL_TOKEN, tickerFromEnv } from "../src/server/keptseed";

it("records Sigil's own token in Sigil Kept", () => {
  const r = seedSigil(getDb(), siteFileToken(), tickerFromEnv(), burnPotFromEnv());
  process.stdout.write(
    r.created
      ? `\nSigil's token ${SIGIL_TOKEN} is verified in Sigil Kept, with its daily burn promise.\nClaim key (shown once, keep it): ${r.key}\n`
      : `\nSigil's token is verified in Sigil Kept already. Nothing was changed.\n`,
  );
});
