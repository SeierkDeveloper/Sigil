// Sigil for LangChain.js and LangGraph.js: what your app learns about each
// user, kept encrypted in that user's own Sigil vault.
//
//   import { createAgent } from "langchain";
//   import { SigilClient } from "sigil-memory";
//   import { SigilRetriever, sigilContext, sigilTools } from "sigil-memory-langchain";
//
//   const sigil = new SigilClient({ vault: "https://sigilvault.fun", appKey, appName: "Tutor" });
//   const agent = createAgent({ model, tools: sigilTools(sigil), middleware: [sigilContext(sigil)] });
//   const retriever = new SigilRetriever({ client: sigil, k: 5 });   // memories as Documents

import type { CallbackManagerForRetrieverRun } from "@langchain/core/callbacks/manager";
import { Document } from "@langchain/core/documents";
import { SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseRetriever, type BaseRetrieverInput } from "@langchain/core/retrievers";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import { createMiddleware, type AgentMiddleware } from "langchain";
import type { FullMemory } from "sigil-memory";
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
  type ContextOptions,
  type SigilMemoryClient,
  type ToolOptions,
} from "./memory.js";

export type { ContextOptions, SigilMemoryClient, ToolOptions } from "./memory.js";

/**
 * sigil_remember, sigil_recall and (unless `forget: false`) sigil_forget, as
 * LangChain tools for createAgent, a LangGraph ToolNode or bindTools. Each
 * returns plain text for the model; a refusal from the vault comes back as a
 * fixed sentence, never in the vault's own words.
 */
export function sigilTools(client: SigilMemoryClient, opts: ToolOptions = {}): StructuredToolInterface[] {
  const prefix = opts.prefix ?? "sigil";
  const tools: StructuredToolInterface[] = [
    tool(({ text, tags }) => remember(client, text, tags), {
      name: `${prefix}_remember`,
      description: REMEMBER_DESCRIPTION,
      schema: z.object({
        text: z.string().describe(ARGUMENTS.text),
        tags: z.array(z.string()).optional().describe(ARGUMENTS.tags),
      }),
    }),
    tool(({ query, limit }) => recall(client, query ?? "", limit ?? 5), {
      name: `${prefix}_recall`,
      description: RECALL_DESCRIPTION,
      schema: z.object({
        query: z.string().optional().describe(ARGUMENTS.query),
        limit: z.number().int().min(1).max(20).optional().describe(ARGUMENTS.limit),
      }),
    }),
  ];
  if (opts.forget !== false) {
    tools.push(
      tool(({ ids }) => forget(client, ids), {
        name: `${prefix}_forget`,
        description: FORGET_DESCRIPTION,
        schema: z.object({ ids: z.array(z.string()).describe(ARGUMENTS.ids) }),
      }),
    );
  }
  return tools;
}

/** A memory as a LangChain Document: its text as the page content, the rest as metadata. */
export function toDocument(m: FullMemory): Document {
  return new Document({
    pageContent: m.body,
    id: m.id,
    metadata: { id: m.id, title: m.title, folder: m.folder, tags: m.tags, source: m.source, createdAt: m.createdAt, editedAt: m.editedAt },
  });
}

export interface SigilRetrieverInput extends BaseRetrieverInput {
  client: SigilMemoryClient;
  /** How many memories at most. Five by default, twenty at most. */
  k?: number;
  /** Only this folder, by name or id. */
  folder?: string;
  /** For a question nothing matches, the newest memories instead. On by default. */
  newestIfNone?: boolean;
}

/**
 * Recalls from the user's vault: the app's own folder and any folder the user
 * let it read. The search runs here, over titles, tags and first lines; the
 * question is never sent. Every word of the question must appear in a memory.
 * With `newestIfNone` (on by default), a question nothing matches gives the
 * newest memories instead.
 */
export class SigilRetriever extends BaseRetriever {
  static lc_name() {
    return "SigilRetriever";
  }

  lc_namespace = ["sigil_memory_langchain", "retrievers"];
  client: SigilMemoryClient;
  k: number;
  folder?: string;
  newestIfNone: boolean;

  constructor(fields: SigilRetrieverInput) {
    super(fields);
    this.client = fields.client;
    this.k = fields.k ?? 5;
    this.folder = fields.folder;
    this.newestIfNone = fields.newestIfNone ?? true;
  }

  async _getRelevantDocuments(query: string, _runManager?: CallbackManagerForRetrieverRun): Promise<Document[]> {
    const opts = { limit: this.k, ...(this.folder ? { folder: this.folder } : {}) };
    let found = await this.client.recall(query, opts);
    if (!found.length && this.newestIfNone && query.trim()) found = await this.client.recall("", opts);
    return found.map(toDocument);
  }
}

/** The text of the last human message. */
export function latestUserText(messages: BaseMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].getType() === "human") return messages[i].text;
  }
  return "";
}

/**
 * A middleware for createAgent: before each call to the model, what the
 * user's vault holds that bears on their latest message goes into the system
 * message, after your own system prompt.
 *
 * The search runs here, over titles, tags and first lines, and the message is
 * never sent. When nothing matches every word, the newest memories stand in.
 * The model calls of one turn ask about the same message, so it is looked up
 * once. Nothing is added when the vault holds nothing this app may read or
 * cannot be reached.
 */
export function sigilContext(client: SigilMemoryClient, opts: ContextOptions = {}): AgentMiddleware {
  const lookUp = contextCache(client, opts);
  return createMiddleware({
    name: "SigilContext",
    wrapModelCall: async (request, handler) => {
      const block = await lookUp(latestUserText(request.messages));
      if (!block) return handler(request);
      const system = request.systemMessage;
      return handler({ ...request, systemMessage: system?.text.trim() ? system.concat(`\n\n${block}`) : new SystemMessage(block) });
    },
  });
}

