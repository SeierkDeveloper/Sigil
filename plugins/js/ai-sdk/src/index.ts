// Sigil for the Vercel AI SDK: what your app learns about each user, kept
// encrypted in that user's own Sigil vault.
//
//   import { generateText, wrapLanguageModel } from "ai";
//   import { SigilClient } from "sigil-memory";
//   import { sigilContext, sigilTools } from "sigil-memory-ai-sdk";
//
//   const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey, appName: "Tutor" });
//   const { text } = await generateText({
//     model: wrapLanguageModel({ model, middleware: sigilContext(sigil) }),  // what the vault knows, before each call
//     tools: sigilTools(sigil),                                             // remember, recall, forget
//     prompt: message,
//   });

import { tool, type LanguageModelMiddleware, type ToolSet } from "ai";
import { z } from "zod";
import {
  ARGUMENTS,
  contextCache,
  FORGET_DESCRIPTION,
  forget,
  recall,
  RECALL_DESCRIPTION,
  remember,
  REMEMBER_DESCRIPTION,
  withContext,
  type ContextOptions,
  type SigilMemoryClient,
  type ToolOptions,
} from "./memory.js";

export type { ContextOptions, SigilMemoryClient, ToolOptions } from "./memory.js";

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];
type Prompt = CallOptions["prompt"];

/**
 * sigil_remember, sigil_recall and (unless `forget: false`) sigil_forget, as a
 * tool set for generateText, streamText or an Agent. Each returns plain text
 * for the model; a refusal from the vault comes back as a fixed sentence, never
 * in the vault's own words.
 */
export function sigilTools(client: SigilMemoryClient, opts: ToolOptions = {}): ToolSet {
  const prefix = opts.prefix ?? "sigil";
  const tools: ToolSet = {
    [`${prefix}_remember`]: tool({
      description: REMEMBER_DESCRIPTION,
      inputSchema: z.object({
        text: z.string().describe(ARGUMENTS.text),
        tags: z.array(z.string()).optional().describe(ARGUMENTS.tags),
      }),
      execute: ({ text, tags }) => remember(client, text, tags),
    }),
    [`${prefix}_recall`]: tool({
      description: RECALL_DESCRIPTION,
      inputSchema: z.object({
        query: z.string().optional().describe(ARGUMENTS.query),
        limit: z.number().int().min(1).max(20).optional().describe(ARGUMENTS.limit),
      }),
      execute: ({ query, limit }) => recall(client, query ?? "", limit ?? 5),
    }),
  };
  if (opts.forget !== false) {
    tools[`${prefix}_forget`] = tool({
      description: FORGET_DESCRIPTION,
      inputSchema: z.object({ ids: z.array(z.string()).describe(ARGUMENTS.ids) }),
      execute: ({ ids }) => forget(client, ids),
    });
  }
  return tools;
}

/** The text of the last user message in a prompt. */
export function latestUserText(prompt: Prompt): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const m = prompt[i];
    if (m.role !== "user") continue;
    return m.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

/**
 * A language model middleware: before each call to the model, what the user's
 * vault holds that bears on their latest message goes into the system message
 * (after your own instructions, or as the system message when there is none).
 * Wrap a model with it: `wrapLanguageModel({ model, middleware: sigilContext(sigil) })`.
 *
 * The search runs here, over titles, tags and first lines, and the message is
 * never sent. When nothing matches every word, the newest memories stand in.
 * The steps of one tool loop ask about the same message, so it is looked up
 * once. Nothing is added when the vault holds nothing this app may read or
 * cannot be reached.
 */
export function sigilContext(client: SigilMemoryClient, opts: ContextOptions = {}): LanguageModelMiddleware {
  const lookUp = contextCache(client, opts);
  return {
    specificationVersion: "v4",
    transformParams: async ({ params }) => {
      const block = await lookUp(latestUserText(params.prompt));
      return block ? { ...params, prompt: withSystem(params.prompt, block) } : params;
    },
  };
}

function withSystem(prompt: Prompt, block: string): Prompt {
  const at = prompt.findLastIndex((m) => m.role === "system");
  if (at < 0) return [{ role: "system", content: block }, ...prompt];
  return prompt.map((m, i) => (i === at && m.role === "system" ? { ...m, content: withContext(m.content, block) } : m));
}
