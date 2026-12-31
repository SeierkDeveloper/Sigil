// Runs once when the server starts. Seals finished hours of the read log on a
// timer (requests also seal lazily), deletes expired memories whose grace
// period is over, writes the legacy warning stages the owners reached, and
// publishes seals on chain only when anchoring is on, and signs each seal with
// the post-quantum key when one is set. It also makes heirs of
// shared memories members once a plan released, and deletes vaults that moved
// to another node once their period of sending links on is over. Once an
// hour it tidies the database: expired sessions out, the write-ahead log folded back.
// Once an hour Sigil Kept lists the chain's active tokens and checks the
// promises of verified ones (server/keptflow.ts).
// Once a night it makes a checked copy of the database (seven are kept), and
// when the server is stopped (an update, a restart) it folds the write-ahead
// log back and closes the database cleanly after the last request is answered.

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { getDb } = await import("./server/db");
  const { sealPending } = await import("./server/seal");
  const { anchorPending, anchorStatus } = await import("./server/anchor");
  const { checkSealKey, signPendingSeals } = await import("./server/sealsign");
  const { serverConfig } = await import("./server/config");
  const { purgeExpired } = await import("./server/store");
  const { cleanQuestions } = await import("./server/self");
  const { legacyTick } = await import("./server/legacy");
  const { capsuleTick } = await import("./server/capsules");
  const { moveTick } = await import("./server/nodes");
  const { heirsTick } = await import("./server/spaces");
  const { immuneTick } = await import("./server/immune");
  const { keptTick } = await import("./server/keptflow");
  const { qhooksTick } = await import("./server/keptqhooks");

  // Clear words at start for the two mistakes that break a hosted node quietly.
  if (process.env.NODE_ENV === "production" && !serverConfig.origin) {
    console.warn("[sigil] SIGIL_ORIGIN is not set: passkeys and same-origin checks follow the request's Host header. Set it to the public address, such as https://sigilvault.fun.");
  }
  try {
    const { dataFile } = await import("./server/db");
    const { accessSync, mkdirSync, constants } = await import("node:fs");
    const dir = (await import("node:path")).dirname(dataFile());
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
  } catch (err) {
    console.error(`[sigil] The data folder cannot be written (${(err as Error).message}). On Railway, set RAILWAY_RUN_UID=0 so the volume at /data is writable.`);
  }

  // Sigil Kept on a fresh node: the list from the last full round, then the logos and the promises at once,
  // so /kept is full from the start; the hourly round replaces every number.
  if (process.env.SIGIL_KEPT !== "off" && process.env.SIGIL_KEPT_SNAPSHOT !== "off") {
    try {
      const { importSnapshot } = await import("./server/kept");
      const snapshot = (await import("./server/kept-snapshot.json")).default as Parameters<typeof importSnapshot>[1];
      const n = importSnapshot(getDb(), snapshot);
      if (n) {
        console.log(`[sigil] kept: ${n} tokens from the last full listing`);
        const { refreshLogos } = await import("./server/keptlogo");
        const { checkPromises } = await import("./server/keptchain");
        void refreshLogos(getDb(), { limit: 2000, concurrency: 6 })
          .then((r) => console.log(`[sigil] kept: logos ${r.found} of ${r.tried}`))
          .then(() => checkPromises(getDb()))
          .catch((err) => console.error("[sigil] kept: first fill failed", err));
      }
    } catch (err) {
      console.error("[sigil] kept: the first listing could not be loaded", err);
    }
  }

  // Sigil's own token in Sigil Kept, recorded once when SIGIL_KEPT_SEED_SIGIL=on (safe to leave on: nothing is written twice).
  if (process.env.SIGIL_KEPT_SEED_SIGIL === "on") {
    try {
      const { burnPotFromEnv, seedSigil, siteFileToken, tickerFromEnv } = await import("./server/keptseed");
      const r = seedSigil(getDb(), siteFileToken(), tickerFromEnv(), burnPotFromEnv());
      if (r.created) console.log("[sigil] kept: Sigil's own token recorded as verified, with its daily burn promise");
    } catch (err) {
      console.error("[sigil] kept: Sigil's own token could not be recorded", err);
    }
  }

  const { housekeeping, dataFile: dbFile } = await import("./server/db");
  const { snapshotTick } = await import("./server/snapshots");
  const { answerSpend, holderTick, wardenAnchorTick } = await import("./server/holders");
  let lastHolderDay = "";

  // A stop (SIGTERM from an update): Next.js stops taking requests, answers the
  // ones already running, then exits; on that exit the database is closed
  // cleanly, with nothing left in the write-ahead log.
  process.once("exit", () => {
    try {
      const db = getDb();
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      db.close();
    } catch {
      /* the process is ending either way */
    }
  });
  // Live connections do not end by themselves, and a stop waits for open requests: they are ended first, and come back to the next process.
  const { closeLive, liveTick, nudgeLive } = await import("./server/livehub");
  process.once("SIGTERM", closeLive);
  process.once("SIGINT", closeLive);
  let lastUpkeep = 0;
  const tick = async () => {
    try {
      const db = getDb();
      sealPending(db);
      // Memories past their grace period after expiry are deleted for real; old relay boxes go too.
      purgeExpired(db);
      cleanQuestions(db);
      legacyTick(db);
      // Time capsules whose date came or whose event happened are unlocked, once each.
      capsuleTick(db);
      // Heirs of shared memories whose member's plan released; vaults that moved away and whose period is over.
      heirsTick(db);
      moveTick(db);
      // Live memory: what the steps above changed, wakes that waited through a restart, and old rows out.
      liveTick(db);
      db.prepare("DELETE FROM device_pairings WHERE expires_at < ?").run(Date.now());
      // Once an hour: expired sessions and challenges out, planner statistics fresh, the write-ahead log folded back.
      if (Date.now() - lastUpkeep >= 3_600_000) {
        lastUpkeep = Date.now();
        housekeeping(db);
      }
      // Holders: wallets read more than a day ago are read again (the tier follows the balance).
      await holderTick(db).catch((err) => console.error("[sigil] holder recheck failed", err));
      // Once a day: Wardens' reads of the day before anchored on chain in one transaction, and the
      // included answers' spend written to the log (no stop on it: the owner of the node adjusts).
      const day = new Date().toISOString().slice(0, 10);
      if (day !== lastHolderDay) {
        lastHolderDay = day;
        const sent = await wardenAnchorTick(db).catch((err) => {
          console.error("[sigil] warden anchor failed", err);
          return null;
        });
        if (sent) console.log(`[sigil] warden anchors sent: ${sent}`);
        const spend = answerSpend(db);
        console.log(`[sigil] included answers ${spend.month}: ${spend.answers} answers, about $${spend.usd.toFixed(2)}`);
      }
      // Once a night (from 02:00 UTC): a full copy of the database, checked, seven kept.
      try {
        const snap = snapshotTick(db, dbFile());
        if (snap) console.log(`[sigil] nightly backup ${snap.day}: ${snap.ok ? "checked" : "FAILED its check"}, ${snap.bytes} bytes, ${snap.ms} ms`);
      } catch (err) {
        console.error("[sigil] nightly backup failed", err);
      }
      // The immune system's public test, once an hour, when it is switched on.
      await immuneTick(db).catch((err) => console.error("[sigil] immune round failed", err));
      // Sigil Kept, once an hour: the token list from the market listings, then every promise checked on the chain.
      // It runs behind the tick, so a slow listing never holds up the seals.
      void keptTick(db)
        .then((summary) => summary && console.log(`[sigil] kept: ${summary}`))
        .catch((err) => console.error("[sigil] kept round failed", err));
      // Kept v2, every few minutes: team wallets read from the chain, broken promises, and followers told of each.
      void import("./server/keptwatch")
        .then((m) => m.keptWatchTick(db))
        .then((summary) => summary && console.log(`[sigil] kept watch: ${summary}`))
        .catch((err) => console.error("[sigil] kept watch round failed", err));
      // Tokens launched on QHooks, every five minutes: each proved by its launch event, its rules read from the chain.
      void qhooksTick(db)
        .then((summary) => summary && console.log(`[sigil] kept: ${summary}`))
        .catch((err) => console.error("[sigil] kept qhooks round failed", err));
      if (anchorStatus().mode === "anchored") await anchorPending(db);
      // Post-quantum signatures on the seals that are now on chain, on a worker thread behind the seal job: a slow or failed signature never holds up a seal.
      void signPendingSeals(db).then((n) => n && console.log(`[sigil] seals signed: ${n}`));
    } catch (err) {
      console.error("[sigil] seal job failed", err);
    }
  };
  // The token page's numbers and burn list, read once at start so no visitor waits on the chain.
  void import("./server/token").then((m) => m.readToken()).catch(() => {});
  // The Telegram bot's timers, every two seconds, only while the bot is set up on this node.
  const { tgConfig } = await import("./server/telegram/config");
  if (tgConfig.enabled) {
    const { telegramTick } = await import("./server/telegram/watch");
    const tg = setInterval(() => void telegramTick(getDb()).finally(() => nudgeLive(getDb())), 2000);
    tg.unref?.();
    console.log(`[sigil] telegram bot on as @${tgConfig.username}`);
  } else if (process.env.NODE_ENV === "production") {
    console.log(`[sigil] telegram bot off (missing ${tgConfig.missing.join(", ")})`);
  }
  // Kept v3: block-by-block alerts, pre-claimed launches, the check queue, bonds, the registry, clean verdicts.
  void import("./server/keptv3").then((m) => m.startKeptV3(getDb)).catch((err) => console.error("[sigil] kept v3 failed to start", err));
  // The seal signing key is checked once at start, and says so loudly in the log when it is not the expected one.
  if (serverConfig.sealSigningKey && anchorStatus().mode === "anchored") {
    void checkSealKey(getDb()).catch((err) => console.error("[sigil] seal signing key check failed; tried again next round", err));
  }
  const every = Math.min(serverConfig.sealSeconds * 1000, 5 * 60_000);
  const timer = setInterval(tick, every);
  timer.unref?.();
  void tick();
}
