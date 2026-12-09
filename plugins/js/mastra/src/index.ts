// Sigil for Mastra: what your agent learns about each user, kept encrypted in
// that user's own Sigil vault.
//
//   import { Agent } from "@mastra/core/agent";
//   import { SigilClient } from "sigil-memory";
//   import { sigilContext, sigilTools } from "sigil-memory-mastra";
//
//   const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey, appName: "Tutor" });
//   const agent = new Agent({
//     id: "tutor", name: "Tutor", instructions: "Teach Spanish.", model,
//     tools: sigilTools(sigil),                  // remember, recall, forget
//     inputProcessors: [sigilContext(sigil)],    // what the vault knows, before the model is called
//   });

import type { MastraDBMessage } from "@mastra/core/agent";
import type { ProcessInputArgs, ProcessInputResult, Processor } from "@mastra/core/processors";
import { createTool, type ToolAction } from "@mastra/core/tools";
import { z } from "zod";
import {
  ARGUMENTS,
  context,
  FORGET_DESCRIPTION,
  forget,
  recall,
  RECALL_DESCRIPTION,
  remember,
  REMEMBER_DESCRIPTION,
  type ContextOptions,
  type SigilMemoryClient,
  type ToolOptions,
} from "./memory.js";

export type { ContextOptions, SigilMemoryClient, ToolOptions } from "./memory.js";

// What a tool set holds, the way an Agent takes it.
type AnyTool = ToolAction<any, any, any, any, any, any, any>;

/**
 * sigil_remember, sigil_recall and (unless `forget: false`) sigil_forget, as
 * Mastra tools keyed by name, for an Agent's `tools`. Each returns plain text
 * for the model; a refusal from the vault comes back as a fixed sentence, never
 * in the vault's own words.
 */
export function sigilTools(client: SigilMemoryClient, opts: ToolOptions = {}): Record<string, AnyTool> {
  const prefix = opts.prefix ?? "sigil";
  const tools: Record<string, AnyTool> = {
    [`${prefix}_remember`]: createTool({
      id: `${prefix}_remember`,
      description: REMEMBER_DESCRIPTION,
      inputSchema: z.object({
        text: z.string().describe(ARGUMENTS.text),
        tags: z.array(z.string()).optional().describe(ARGUMENTS.tags),
      }),
      execute: ({ text, tags }) => remember(client, text, tags),
    }),
    [`${prefix}_recall`]: createTool({
      id: `${prefix}_recall`,
      description: RECALL_DESCRIPTION,
      inputSchema: z.object({
        query: z.string().optional().describe(ARGUMENTS.query),
        limit: z.number().int().min(1).max(20).optional().describe(ARGUMENTS.limit),
      }),
      execute: ({ query, limit }) => recall(client, query ?? "", limit ?? 5),
    }),
  };
  if (opts.forget !== false) {
    tools[`${prefix}_forget`] = createTool({
      id: `${prefix}_forget`,
      description: FORGET_DESCRIPTION,
      inputSchema: z.object({ ids: z.array(z.string()).describe(ARGUMENTS.ids) }),
      execute: ({ ids }) => forget(client, ids),
    });
  }
  return tools;
}

/** The text of a Mastra message: its text parts, or the flat content of an older one. */
export function messageText(message: MastraDBMessage): string {
  const parts = (message.content.parts ?? []).flatMap((p) => (p.type === "text" && typeof p.text === "string" ? [p.text] : []));
  if (parts.length) return parts.join(" ");
  return typeof message.content.content === "string" ? message.content.content : "";
}

/** The text of the last user message. */
export function latestUserText(messages: MastraDBMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messageText(messages[i]);
  }
  return "";
}

/**
 * An input processor for an Agent's `inputProcessors`: once per request,
 * before the model is called, what the user's vault holds that bears on their
 * latest message is added as a system message, after the agent's own
 * instructions. Nothing is saved to the conversation's history.
 *
 * The search runs here, over titles, tags and first lines, and the message is
 * never sent. When nothing matches every word, the newest memories stand in.
 * Nothing is added when the vault holds nothing this app may read or cannot be
 * reached.
 */
export class SigilContextProcessor implements Processor<"sigil-context"> {
  readonly id = "sigil-context" as const;
  readonly name = "Sigil context";
  readonly description = "What the user's Sigil vault says that may bear on their latest message.";

  constructor(
    private readonly client: SigilMemoryClient,
    private readonly opts: ContextOptions = {},
  ) {}

  async processInput({ messages, systemMessages }: ProcessInputArgs): Promise<ProcessInputResult> {
    const block = await context(this.client, latestUserText(messages), this.opts);
    return block ? { messages, systemMessages: [...systemMessages, { role: "system", content: block }] } : { messages, systemMessages };
  }
}

/** The input processor that puts what the vault knows in front of the model. See SigilContextProcessor. */
export function sigilContext(client: SigilMemoryClient, opts: ContextOptions = {}): SigilContextProcessor {
  return new SigilContextProcessor(client, opts);
}
