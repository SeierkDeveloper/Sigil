// Sigil for the OpenAI Agents SDK: what your agent learns about each user,
// kept encrypted in that user's own Sigil vault.
//
//   import { Agent, run } from "@openai/agents";
//   import { SigilClient } from "sigil-memory";
//   import { sigilContext, sigilTools } from "sigil-memory-openai-agents";
//
//   const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey, appName: "Tutor" });
//   const agent = new Agent({ name: "Tutor", instructions: "Teach Spanish.", tools: sigilTools(sigil) });
//   const result = await run(agent, message, { callModelInputFilter: sigilContext(sigil) });
//
// The Agents SDK keeps the conversation in a Session; Sigil keeps what lasts
// beyond it: facts about the user the agent saves with the tools, and the
// context put in front of each model call. A session's own items are left to
// the session store you already use.

import { tool, type AgentInputItem, type CallModelInputFilter, type Tool } from "@openai/agents";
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

/**
 * sigil_remember, sigil_recall and (unless `forget: false`) sigil_forget, as
 * function tools for an Agent. Their schemas are strict, as the Responses API
 * prefers. Each returns plain text for the model; a refusal from the vault
 * comes back as a fixed sentence, never in the vault's own words.
 */
export function sigilTools<TContext = unknown>(client: SigilMemoryClient, opts: ToolOptions = {}): Tool<TContext>[] {
  const prefix = opts.prefix ?? "sigil";
  const tools: Tool<TContext>[] = [
    tool({
      name: `${prefix}_remember`,
      description: REMEMBER_DESCRIPTION,
      parameters: z.object({
        text: z.string().describe(ARGUMENTS.text),
        tags: z.array(z.string()).nullable().describe(ARGUMENTS.tags),
      }),
      execute: ({ text, tags }) => remember(client, text, tags),
    }),
    tool({
      name: `${prefix}_recall`,
      description: RECALL_DESCRIPTION,
      parameters: z.object({
        query: z.string().describe(ARGUMENTS.query),
        limit: z.number().int().describe(ARGUMENTS.limit),
      }),
      execute: ({ query, limit }) => recall(client, query, limit),
    }),
  ];
  if (opts.forget !== false) {
    tools.push(
      tool({
        name: `${prefix}_forget`,
        description: FORGET_DESCRIPTION,
        parameters: z.object({ ids: z.array(z.string()).describe(ARGUMENTS.ids) }),
        execute: ({ ids }) => forget(client, ids),
      }),
    );
  }
  return tools;
}

/** The text of the last user message among model input items. */
export function latestUserText(items: AgentInputItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as { role?: unknown; content?: unknown };
    if (item.role !== "user") continue;
    if (typeof item.content === "string") return item.content;
    if (Array.isArray(item.content)) {
      return item.content
        .flatMap((part: { type?: string; text?: unknown }) => ((part.type === "input_text" || part.type === "text") && typeof part.text === "string" ? [part.text] : []))
        .join(" ");
    }
    return "";
  }
  return "";
}

/**
 * A `callModelInputFilter` for `run()` or a Runner: before each model call,
 * what the vault holds that bears on the user's latest message is added to
 * the instructions. Within a run the same message is looked up once.
 *
 * The search runs here, over titles, tags and first lines, and the message is
 * never sent. When nothing matches every word, the newest memories stand in.
 * Nothing is added when the vault holds nothing this app may read or cannot be
 * reached.
 */
export function sigilContext<TContext = unknown>(client: SigilMemoryClient, opts: ContextOptions = {}): CallModelInputFilter<TContext> {
  const lookUp = contextCache(client, opts);
  return async ({ modelData }) => {
    const block = await lookUp(latestUserText(modelData.input));
    if (!block) return modelData;
    return { input: modelData.input, instructions: withContext(modelData.instructions, block) };
  };
}
