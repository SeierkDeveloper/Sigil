// Small pieces the Sigil Kept pages share. Times are shown in UTC, the same for every visitor.

import Link from "next/link";
import { serverConfig } from "@/server/config";
import type { KeptRecord } from "@/server/kept";

const compact = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export const usd = (n: number) => (n >= 100_000 ? compact.format(n) : whole.format(n));
export const shortAddr = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;
export const day = (ms: number | string) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export const dayShort = (ms: number | string) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
export const dayTime = (ms: number | string) =>
  `${new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;

export function StatusBadge({ verified }: { verified: boolean }) {
  return verified ? <span className="badge badge-strong kept-verified">Verified</span> : <span className="kept-unclaimed">Not claimed yet</span>;
}

/** Where a record was sealed, with a link to check its proof; or when it will be. */
export function SealedLine({ record, prefix }: { record: KeptRecord | null; prefix?: string }) {
  if (!record) return null;
  const seconds = serverConfig.sealSeconds;
  const start = record.hour * seconds * 1000;
  const label = seconds === 3600 ? `the hour of ${dayTime(start)}` : `the seal of ${dayTime(start)}`;
  return (
    <p className="kept-sealed">
      {prefix ? `${prefix} ` : null}
      {record.sealed ? (
        <>
          Sealed in {label}.{" "}
          <Link href={`/verify?hour=${record.hour}&leaf=${record.leaf}#tool-title`} prefetch={false}>
            Check the proof
          </Link>{" "}
          or{" "}
          <a href={`/api/kept/records/${record.id}`} rel="nofollow">
            read the record
          </a>
          .
        </>
      ) : (
        <>Sealed when this hour ends, with every other record of the hour.</>
      )}
    </p>
  );
}
