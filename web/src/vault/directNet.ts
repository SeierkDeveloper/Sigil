// Direct sync in the browser: finding the vault's other devices and opening a
// WebRTC data channel to each.
//
//   through the node   every few seconds this device asks the node which other
//                      devices of the vault are open and whether one of them
//                      sent an introduction. Of two devices, the one with the
//                      smaller id offers; the other answers.
//   by code            when the node cannot be reached, one device shows its
//                      offer as a code and the other shows its answer.
//
// No server outside takes part: the connection is made with `iceServers: []`,
// so it only names addresses of the two devices themselves. That works when
// both are on the same network. Anywhere else no connection comes about; it is
// given up after a few seconds without a word, and changes go through the node
// as before. A browser may hide its local address behind a name only the same
// network resolves (mDNS); when the other device cannot resolve it, the same
// quiet give-up applies.

import {
  DIRECT_LIMITS,
  directCodeUrl,
  DirectError,
  directTranscript,
  fingerprintsMatch,
  introHash,
  openDirectIntro,
  parseDirectCode,
  randomId,
  sealDirectIntro,
  type DirectIntro,
  type IntroKind,
} from "@sigil/core";
import { ApiError, type Api } from "./api";
import type { DirectEngine, DirectLink, NodeDevice } from "./directEngine";

const POLL_FAST = 1500;
const POLL_SEEKING = 4000;
const POLL_STEADY = 15_000;
const POLL_ALONE = 30_000;
const GATHER_MS = 2500;
/** After a connection that did not come about, how long before the same device is tried again. */
const BACK_OFF = [30_000, 120_000, 600_000];

interface Poll {
  devices: NodeDevice[];
  present: string[];
  intros: { id: string; from: string; kind: IntroKind; sealed: string }[];
}

interface Attempt {
  device: string | null;
  role: IntroKind;
  pc: RTCPeerConnection;
  channel: RTCDataChannel | null;
  session: string;
  offer: string;
  answer: string | null;
  peerIntro: DirectIntro | null;
  timer: number;
  done: boolean;
  /** For a connection by code: told when it opens or fails. */
  settle?: { resolve(device: string): void; reject(err: Error): void };
}

export function rtcAvailable(): boolean {
  return typeof RTCPeerConnection !== "undefined";
}

/** Waits until the browser has listed the device's own addresses, or long enough. */
function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const t = window.setTimeout(done, GATHER_MS);
    function done() {
      window.clearTimeout(t);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    }
    function check() {
      if (pc.iceGatheringState === "complete") done();
    }
    pc.addEventListener("icegatheringstatechange", check);
  });
}

function linkOf(channel: RTCDataChannel): DirectLink {
  channel.bufferedAmountLowThreshold = 256 * 1024;
  const link: DirectLink = {
    onmessage: null,
    onclose: null,
    send: (text) => channel.send(text),
    close: () => channel.close(),
    drain: () =>
      channel.bufferedAmount <= 1024 * 1024 || channel.readyState !== "open"
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const done = () => {
              channel.removeEventListener("bufferedamountlow", done);
              channel.removeEventListener("close", done);
              resolve();
            };
            channel.addEventListener("bufferedamountlow", done);
            channel.addEventListener("close", done);
          }),
  };
  channel.onmessage = (e) => link.onmessage?.(e.data);
  channel.onclose = () => link.onclose?.();
  return link;
}

export interface CodeShown {
  /** The text to copy, and the same as a link for a QR code. */
  text: string;
  url: string;
  expiresAt: number;
}

export class DirectNet {
  private attempts = new Map<string, Attempt>();
  private failures = new Map<string, { n: number; until: number }>();
  private timer = 0;
  private running = false;
  private busy = false;
  private code: Attempt | null = null;
  /** The last thing that did not work, in words for the screen. Cleared by the next success. */
  note: string | null = null;
  /** Set when the node said this device was taken off the list. */
  removed = false;

  constructor(
    private engine: DirectEngine,
    private api: Api,
    private opts: { origin: string; changed(): void; visible(): boolean },
  ) {}

  start(): void {
    if (this.running || !rtcAvailable()) return;
    this.running = true;
    this.schedule(300);
  }

  stop(): void {
    this.running = false;
    window.clearTimeout(this.timer);
    for (const a of [...this.attempts.values()]) this.end(a, false);
    if (this.code) this.end(this.code, false);
  }

  /** The network came back, or the owner asked: try now, and forget earlier failures. */
  wake(): void {
    this.failures.clear();
    if (this.running) this.schedule(0);
  }

  private schedule(ms: number): void {
    window.clearTimeout(this.timer);
    if (!this.running) return;
    this.timer = window.setTimeout(() => void this.poll(), ms);
  }

  private nextDelay(): number {
    if ([...this.attempts.values()].some((a) => !a.done)) return POLL_FAST;
    const others = this.engine.devices().filter((d) => !d.me);
    if (!others.length) return POLL_ALONE;
    const seeking = others.some((d) => d.state === "present" && !this.backedOff(d.id));
    return seeking ? POLL_SEEKING : POLL_STEADY;
  }

  private backedOff(device: string): boolean {
    const f = this.failures.get(device);
    return !!f && f.until > Date.now();
  }

  private async poll(): Promise<void> {
    if (!this.running || this.busy) return;
    if (!this.opts.visible() && !this.engine.connectedCount()) {
      // A page nobody looks at does not keep asking; it starts again when it is looked at.
      this.schedule(POLL_STEADY);
      return;
    }
    this.busy = true;
    try {
      const r = await this.api.post<Poll>("direct/poll", { device: this.engine.me });
      this.engine.nodeReachable = true;
      await this.engine.takeRoster(r.devices, r.present);
      for (const intro of r.intros) await this.introduced(intro);
      for (const id of r.present) {
        if (this.engine.connected(id) || this.attempts.has(id) || this.backedOff(id) || this.engine.blocked(id) || !this.engine.allowed(id)) continue;
        if (this.engine.peerCount() + this.attempts.size >= DIRECT_LIMITS.peers) break;
        // Of two devices, the one with the smaller id starts.
        if (this.engine.me < id) await this.offerTo(id);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 0) this.engine.nodeReachable = false;
        if (err.code === "direct_removed") {
          this.removed = true;
          this.stop();
          await this.engine.forgetIdentity();
          this.opts.changed();
          return;
        }
        if (err.code === "direct_unknown") {
          // The list does not hold this device (first time, or the node lost it): it is put on again by the hook.
          this.opts.changed();
        }
      }
    } finally {
      this.busy = false;
    }
    this.opts.changed();
    this.schedule(this.nextDelay());
  }

  private newPc(): RTCPeerConnection {
    // No STUN and no TURN server of anybody: only the two devices' own addresses.
    return new RTCPeerConnection({ iceServers: [] });
  }

  private watch(a: Attempt): void {
    const open = (channel: RTCDataChannel) => {
      a.channel = channel;
      const ready = () => {
        if (a.done) return;
        const remote = a.pc.remoteDescription?.sdp ?? "";
        // The connection the browser made carries the certificate the introduction signed, or it is not used.
        if (!a.peerIntro || !a.answer || !fingerprintsMatch(a.peerIntro, remote)) return this.end(a, true, new DirectError("fingerprint"));
        a.done = true;
        window.clearTimeout(a.timer);
        const device = a.peerIntro.from;
        if (a.device) this.attempts.delete(a.device);
        this.failures.delete(device);
        this.note = null;
        channel.addEventListener("close", () => a.pc.close());
        this.engine.attach(linkOf(channel), device, a.role, directTranscript(a.offer, a.answer));
        a.settle?.resolve(device);
        if (this.code === a) this.code = null;
        this.opts.changed();
        this.schedule(POLL_FAST);
      };
      if (channel.readyState === "open") ready();
      else channel.addEventListener("open", ready, { once: true });
    };
    if (a.channel) open(a.channel);
    else a.pc.ondatachannel = (e) => open(e.channel);
    a.pc.addEventListener("connectionstatechange", () => {
      if (a.pc.connectionState === "failed" && !a.done) this.end(a, true);
    });
  }

  /** Gives an attempt up. Quietly: a connection that does not come about is the usual case away from home. */
  private end(a: Attempt, failed: boolean, err?: Error): void {
    window.clearTimeout(a.timer);
    const wasDone = a.done;
    a.done = true;
    if (a.device && this.attempts.get(a.device) === a) this.attempts.delete(a.device);
    if (this.code === a) this.code = null;
    if (!wasDone) {
      try {
        a.pc.close();
      } catch {
        // Already closed.
      }
    }
    if (failed && !wasDone) {
      if (a.device) {
        const f = this.failures.get(a.device) ?? { n: 0, until: 0 };
        f.until = Date.now() + BACK_OFF[Math.min(f.n, BACK_OFF.length - 1)];
        f.n++;
        this.failures.set(a.device, f);
        this.note = "not-near";
      }
      a.settle?.reject(err ?? new Error("The two devices could not reach each other. Direct sync needs both on the same network."));
    }
    this.opts.changed();
  }

  private async offerTo(device: string | null): Promise<Attempt> {
    const pc = this.newPc();
    const channel = pc.createDataChannel("sigil-direct", { ordered: true });
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    const session = randomId();
    const offer = sealDirectIntro(this.engine.introKey, this.engine.identity!, { kind: "offer", to: device, session, re: null, sdp: pc.localDescription!.sdp });
    const a: Attempt = { device, role: "offer", pc, channel, session, offer, answer: null, peerIntro: null, timer: 0, done: false };
    this.watch(a);
    if (device) {
      this.attempts.set(device, a);
      // The answer has to come back while the node still keeps the offer, and the connection has to open soon after.
      a.timer = window.setTimeout(() => this.end(a, true), DIRECT_LIMITS.introSeconds * 1000);
      try {
        await this.api.post("direct/intros", { from: this.engine.me, to: device, kind: "offer", sealed: offer });
      } catch {
        this.end(a, false);
      }
    }
    return a;
  }

  /** An introduction arrived through the node. */
  private async introduced(intro: { from: string; kind: IntroKind; sealed: string }): Promise<void> {
    try {
      if (intro.kind === "offer") {
        if (this.engine.blocked(intro.from) || this.engine.peerCount() + this.attempts.size >= DIRECT_LIMITS.peers) return;
        // Both started at once: the smaller id's offer stands.
        const mine = this.attempts.get(intro.from);
        if (mine && this.engine.me < intro.from) return;
        if (mine) this.end(mine, false);
        const opened = openDirectIntro(this.engine.introKey, intro.sealed, { roster: this.engine.rosterNow(), me: this.engine.me, expect: "offer" });
        if (opened.from !== intro.from) throw new DirectError("signature");
        const a = await this.answerTo(opened, intro.sealed);
        this.attempts.set(opened.from, a);
        await this.api.post("direct/intros", { from: this.engine.me, to: opened.from, kind: "answer", sealed: a.answer });
      } else {
        const a = this.attempts.get(intro.from);
        if (!a || a.role !== "offer" || a.answer) return;
        await this.acceptAnswer(a, intro.sealed);
      }
    } catch {
      // Not a valid introduction for this device: nothing is tried, and nothing is shown.
    }
  }

  private async answerTo(offer: DirectIntro, sealedOffer: string): Promise<Attempt> {
    const pc = this.newPc();
    const a: Attempt = { device: offer.from, role: "answer", pc, channel: null, session: offer.session, offer: sealedOffer, answer: null, peerIntro: offer, timer: 0, done: false };
    this.watch(a);
    await pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    a.answer = sealDirectIntro(this.engine.introKey, this.engine.identity!, { kind: "answer", to: offer.from, session: offer.session, re: introHash(sealedOffer), sdp: pc.localDescription!.sdp });
    a.timer = window.setTimeout(() => this.end(a, true), DIRECT_LIMITS.connectMs + (offer.to === null ? DIRECT_LIMITS.introSeconds * 1000 : POLL_SEEKING * 2));
    return a;
  }

  private async acceptAnswer(a: Attempt, sealedAnswer: string): Promise<void> {
    const opened = openDirectIntro(this.engine.introKey, sealedAnswer, { roster: this.engine.rosterNow(), me: this.engine.me, expect: "answer", offer: { sealed: a.offer, session: a.session, to: a.device } });
    a.answer = sealedAnswer;
    a.peerIntro = opened;
    window.clearTimeout(a.timer);
    a.timer = window.setTimeout(() => this.end(a, true), DIRECT_LIMITS.connectMs);
    await a.pc.setRemoteDescription({ type: "answer", sdp: opened.sdp });
  }

  // ---------------------------------------------------------------- by code, when the node cannot be reached

  /** This device shows a code any device of the vault can answer. */
  async showCode(): Promise<CodeShown> {
    if (!this.engine.identity) throw new Error("Turn direct sync on first.");
    if (this.code) this.end(this.code, false);
    const a = await this.offerTo(null);
    this.code = a;
    a.timer = window.setTimeout(() => this.end(a, true, new Error("The code ran out. Show a new one.")), DIRECT_LIMITS.introSeconds * 1000);
    return { text: `o.${a.offer}`, url: directCodeUrl(this.opts.origin, "offer", a.offer), expiresAt: Date.now() + DIRECT_LIMITS.introSeconds * 1000 };
  }

  /** The other device's answer, scanned or pasted on the device that showed the code. Resolves with the device once connected. */
  async takeAnswer(text: string): Promise<string> {
    const a = this.code;
    if (!a || a.done) throw new Error("Show a code on this device first.");
    const parsed = parseDirectCode(text);
    if (parsed.kind !== "answer") throw new DirectError("wrong_kind");
    const opened = new Promise<string>((resolve, reject) => (a.settle = { resolve, reject }));
    await this.acceptAnswer(a, parsed.sealed);
    return opened;
  }

  /** A code scanned or pasted from another device: this device answers it. `opened` resolves once the first device took the answer. */
  async answerCode(text: string): Promise<CodeShown & { opened: Promise<string>; from: string }> {
    if (!this.engine.identity) throw new Error("Turn direct sync on first.");
    const parsed = parseDirectCode(text);
    if (parsed.kind !== "offer") throw new DirectError("wrong_kind");
    const offer = openDirectIntro(this.engine.introKey, parsed.sealed, { roster: this.engine.rosterNow(), me: this.engine.me, expect: "offer" });
    const before = this.attempts.get(offer.from);
    if (before) this.end(before, false);
    const a = await this.answerTo(offer, parsed.sealed);
    this.attempts.set(offer.from, a);
    const opened = new Promise<string>((resolve, reject) => (a.settle = { resolve, reject }));
    // Nobody may be waiting on it; a failure is shown where the code is shown.
    opened.catch(() => undefined);
    return { text: `a.${a.answer}`, url: directCodeUrl(this.opts.origin, "answer", a.answer!), expiresAt: Date.now() + DIRECT_LIMITS.introSeconds * 1000, opened, from: offer.from };
  }

  cancelCode(): void {
    if (this.code) this.end(this.code, false);
  }
}
