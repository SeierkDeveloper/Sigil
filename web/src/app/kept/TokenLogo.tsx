// A token's logo, served from this site (/kept/logo/<address>), or a flat square with its first letter.

import type { CSSProperties } from "react";

export function TokenLogo({ token, size = 36 }: { token: { address: string; name: string; symbol: string; logo: string | null }; size?: number }) {
  const style = { "--logo": `${size}px` } as CSSProperties;
  if (token.logo) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className="kept-logo" src={`/kept/logo/${token.address}?v=${token.logo}`} width={size} height={size} alt="" loading="lazy" decoding="async" style={style} />;
  }
  const letter = (token.symbol.replace(/^\$/, "") || token.name).trim().charAt(0).toUpperCase() || "?";
  return (
    <span className="kept-logo kept-logo-letter" style={style} aria-hidden="true">
      {letter}
    </span>
  );
}
