// Every test runs against a vault in memory and a scripted model: nothing may
// reach the network. A socket that tries to connect, or a fetch that is not the
// fake vault's, throws, and the test that tried fails even if it caught that.

import net from "node:net";
import { afterEach, expect } from "vitest";

const attempts: string[] = [];

function refuse(what: string): never {
  attempts.push(what);
  throw new Error(`no network in tests (${what})`);
}

net.Socket.prototype.connect = function connect(this: net.Socket, ...args: unknown[]): never {
  // net.connect hands its arguments over as one array: [options, callback].
  const raw = Array.isArray(args[0]) ? args[0][0] : args[0];
  const first = raw as { host?: string; port?: number; path?: string } | number | string | undefined;
  return refuse(typeof first === "object" && first ? (first.path ?? `${first.host ?? "localhost"}:${first.port ?? ""}`) : String(first));
} as typeof net.Socket.prototype.connect;

globalThis.fetch = (async (input: string | URL | Request) => refuse(String(input instanceof Request ? input.url : input))) as typeof fetch;

afterEach(() => {
  const seen = attempts.splice(0);
  expect(seen, "something tried to reach the network").toEqual([]);
});

/** For the test that checks this guard itself: what was tried, taken out so it does not fail that test. */
export function takeAttempts(): string[] {
  return attempts.splice(0);
}
