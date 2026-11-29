// Types for scripts/telegram-setup.mjs, for the tests that run it.
export declare const COMMANDS: { command: string; description: string }[];
export declare const ALLOWED_UPDATES: string[];
export declare const DESCRIPTION: string;
export declare const SHORT_DESCRIPTION: string;
export declare const INLINE_PLACEHOLDER: string;
export declare class SetupError extends Error {}
export declare function setup(
  env: Record<string, string | undefined>,
  log?: (line: string) => void,
  opts?: { fetch?: (url: string, init?: RequestInit) => Promise<Response>; sleep?: (ms: number) => Promise<void> },
): Promise<string>;
