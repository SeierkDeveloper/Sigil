import type { Metadata } from "next";
import Link from "next/link";
import { Fragment } from "react";
import { PageHeader } from "@/components/PageHeader";
import { CodeBlock } from "@/components/CodeBlock";
import { buildFromSource, claudeCodeCommand, configLocations, mcpConfig, shellCommand, vscodeConfig, liveCommand } from "@/lib/connector";
import { site } from "@/lib/site";

export const metadata: Metadata = {
  title: "Docs",
  description:
    "Set up the Sigil connector for Claude Desktop, Claude Code, Cursor and ChatGPT, your AI self and ask links, the memory inbox, search by meaning, asking your whole vault one question, memory that thinks, local imports, live sync, meeting transcripts, protected folders, the public AI self, selves meet, the privacy score, the browser extension, Sign in with Sigil, memory plugins for agent frameworks, sharing, legacy, your phone and other devices, direct sync between your own devices, agent vaults and team spaces, proof of a real life, the AI self at work, its identity and wallet, proving a fact, the emergency card, agreements and knowledge packs, voice, capture keys, sessions, shared memory, backups and restoring, running your own node and moving between nodes, Sigil Kept, the open standard, post-quantum seal signatures, the API and the encryption model.",
};

const KEY = "sigil_app.<app id>.<secret>";

const syncEnv = `# Public OAuth client ids for live sync. No client secret on the server.
SIGIL_GOOGLE_CLIENT_ID=<id>.apps.googleusercontent.com
SIGIL_SLACK_CLIENT_ID=<id>`;

const sealCheck = `import { createPublicClient, encodePacked, http, parseAbi, toHex } from "viem";

const site = "${site.url}";
const hour = 499207; // any sealed hour
const chain = createPublicClient({ transport: http("https://rpc.mainnet.chain.robinhood.com") });

// 1. The signature, and the key it was made with, from the site. Compare the key with the one pinned in the README.
const { pq, seal } = await (await fetch(\`\${site}/api/seals/\${hour}\`)).json();

// 2. The seal as the SigilSeal contract holds it, read from the chain, not from the site.
const { root, leaves } = await chain.readContract({
  address: pq.contract,
  abi: parseAbi(["function sealOf(uint64) view returns ((bytes32 root, uint32 leaves, uint64 sealedAt))"]),
  functionName: "sealOf",
  args: [BigInt(hour)],
});

// 3. The 96 bytes that were signed.
const message = encodePacked(
  ["uint256", "address", "uint64", "bytes32", "uint32"],
  [BigInt(pq.chainId), pq.contract, BigInt(hour), root, leaves],
);

// 4. Mortise's SLH-DSA verifier checks the signature on chain. A read: free, no wallet.
const ok = await chain.readContract({
  address: pq.verifier,
  abi: parseAbi(["function verify(bytes pk, bytes ctx, bytes message, bytes signature) view returns (bool)"]),
  functionName: "verify",
  args: [seal.pqPublicKey, toHex(pq.context), message, seal.pqSignature],
});
console.log(ok ? "signed by Sigil's seal key" : "NOT signed");`;

const sealCast = `cast call 0x69f2f5a002ACF42e49c2e3A785576ba1c4A6A4b3 \\
  "verify(bytes,bytes,bytes,bytes)(bool)" \\
  <publicKey> <contextHex> <message> <signature> \\
  --rpc-url https://rpc.mainnet.chain.robinhood.com`;

const appKey = 'os.environ["SIGIL_APP_KEY"]';
const pySigil = `sigil = SigilClient("${site.url}", ${appKey}, app_name="Tutor")`;
const jsSigil = `const sigil = new SigilClient({ vault: "${site.url}", appKey: process.env.SIGIL_APP_KEY, appName: "Tutor" });`;

const frameworks: { id: string; name: string; text: string; install: string; label: string; language: string; code: string }[] = [
  {
    id: "frameworks-python",
    name: "Python, any app",
    text: "sigil-memory for Python: the same client as the JavaScript package, with the same app key. AsyncSigilClient has the same calls for asyncio.",
    install: "pip install sigil-memory",
    label: "Python",
    language: "python",
    code: `import os\nfrom sigil_memory import SigilClient\n\n${pySigil}\n\nsigil.remember("Learning Spanish, prefers short lessons.")\ncontext = sigil.context("plan today's lesson")`,
  },
  {
    id: "frameworks-langchain-python",
    name: "LangChain and LangGraph (Python)",
    text: "Tools for create_agent, a ToolNode or bind_tools, a retriever that gives memories as Documents, and a LangGraph store for a graph's long-term memory.",
    install: 'pip install "sigil-memory-langchain[langgraph]"',
    label: "Python",
    language: "python",
    code: `import os\nfrom sigil_memory import SigilClient\nfrom sigil_memory_langchain import SigilRetriever, SigilStore, sigil_tools\n\n${pySigil}\n\ntools = sigil_tools(sigil)\nretriever = SigilRetriever(sigil, k=5)\ngraph = builder.compile(store=SigilStore(sigil))`,
  },
  {
    id: "frameworks-llamaindex",
    name: "LlamaIndex",
    text: "Tools, a memory block for LlamaIndex's Memory that puts what the vault holds in front of each turn, and a retriever.",
    install: "pip install sigil-memory-llamaindex",
    label: "Python",
    language: "python",
    code: `import os\nfrom llama_index.core.agent.workflow import FunctionAgent\nfrom llama_index.core.memory import Memory\nfrom sigil_memory import SigilClient\nfrom sigil_memory_llamaindex import SigilMemoryBlock, sigil_tools\n\n${pySigil}\n\nmemory = Memory.from_defaults(session_id="chat-1", memory_blocks=[SigilMemoryBlock(client=sigil)])\nagent = FunctionAgent(tools=sigil_tools(sigil), llm=llm)\nresponse = await agent.run(message, memory=memory)`,
  },
  {
    id: "frameworks-crewai",
    name: "CrewAI",
    text: "A Memory for a Crew. Before each task the agents get what the vault holds that bears on it, and CrewAI's memory tools read and write the vault. No embeddings and no model calls.",
    install: "pip install sigil-memory-crewai",
    label: "Python",
    language: "python",
    code: `import os\nfrom crewai import Crew\nfrom sigil_memory import SigilClient\nfrom sigil_memory_crewai import SigilMemory\n\n${pySigil}\n\ncrew = Crew(agents=[planner], tasks=[plan_week], memory=SigilMemory(sigil))\nresult = crew.kickoff()`,
  },
  {
    id: "frameworks-openai-agents-python",
    name: "OpenAI Agents SDK (Python)",
    text: "Function tools, and a call_model_input_filter that adds what the vault holds to the instructions before each model call.",
    install: "pip install sigil-memory-openai-agents",
    label: "Python",
    language: "python",
    code: `import os\nfrom agents import Agent, RunConfig, Runner\nfrom sigil_memory import SigilClient\nfrom sigil_memory_openai_agents import sigil_context, sigil_tools\n\n${pySigil}\n\nagent = Agent(name="Tutor", instructions="Teach Spanish.", tools=sigil_tools(sigil))\nresult = await Runner.run(agent, message, run_config=RunConfig(call_model_input_filter=sigil_context(sigil)))`,
  },
  {
    id: "frameworks-ai-sdk",
    name: "Vercel AI SDK",
    text: "A tool set for generateText, streamText or an Agent, and a language model middleware that adds what the vault holds to the system message.",
    install: "npm install sigil-memory sigil-memory-ai-sdk ai zod",
    label: "JavaScript",
    language: "js",
    code: `import { generateText, stepCountIs, wrapLanguageModel } from "ai";\nimport { SigilClient } from "sigil-memory";\nimport { sigilContext, sigilTools } from "sigil-memory-ai-sdk";\n\n${jsSigil}\n\nconst { text } = await generateText({\n  model: wrapLanguageModel({ model, middleware: sigilContext(sigil) }),\n  tools: sigilTools(sigil),\n  prompt: message,\n  stopWhen: stepCountIs(5),\n});`,
  },
  {
    id: "frameworks-langchain-js",
    name: "LangChain.js and LangGraph.js",
    text: "Tools for createAgent, a ToolNode or bindTools, a middleware for createAgent, and a retriever that gives memories as Documents.",
    install: "npm install sigil-memory sigil-memory-langchain langchain @langchain/core zod",
    label: "JavaScript",
    language: "js",
    code: `import { createAgent } from "langchain";\nimport { SigilClient } from "sigil-memory";\nimport { sigilContext, sigilTools } from "sigil-memory-langchain";\n\n${jsSigil}\n\nconst agent = createAgent({ model, tools: sigilTools(sigil), middleware: [sigilContext(sigil)] });\nawait agent.invoke({ messages: [{ role: "user", content: message }] });`,
  },
  {
    id: "frameworks-mastra",
    name: "Mastra",
    text: "Tools for an Agent, and an input processor that adds what the vault holds as a system message, once per request.",
    install: "npm install sigil-memory sigil-memory-mastra @mastra/core zod",
    label: "JavaScript",
    language: "js",
    code: `import { Agent } from "@mastra/core/agent";\nimport { SigilClient } from "sigil-memory";\nimport { sigilContext, sigilTools } from "sigil-memory-mastra";\n\n${jsSigil}\n\nconst agent = new Agent({ id: "tutor", name: "Tutor", instructions: "Teach Spanish.", model, tools: sigilTools(sigil), inputProcessors: [sigilContext(sigil)] });\nconst { text } = await agent.generate(message);`,
  },
  {
    id: "frameworks-openai-agents-js",
    name: "OpenAI Agents SDK (JavaScript)",
    text: "Function tools with strict schemas, and a callModelInputFilter that adds what the vault holds to the instructions before each model call.",
    install: "npm install sigil-memory sigil-memory-openai-agents @openai/agents zod",
    label: "JavaScript",
    language: "js",
    code: `import { Agent, run } from "@openai/agents";\nimport { SigilClient } from "sigil-memory";\nimport { sigilContext, sigilTools } from "sigil-memory-openai-agents";\n\n${jsSigil}\n\nconst agent = new Agent({ name: "Tutor", instructions: "Teach Spanish.", tools: sigilTools(sigil) });\nconst result = await run(agent, message, { callModelInputFilter: sigilContext(sigil) });`,
  },
];

const toc = [
  ["quick-start", "Quick start"],
  ["connector", "The connector"],
  ["claude-desktop", "Claude Desktop"],
  ["cursor", "Cursor"],
  ["chatgpt", "ChatGPT"],
  ["other-clients", "Other MCP clients"],
  ["tools", "Tools"],
  ["ai-self", "Your AI self"],
  ["raeto", "Raeto: every model, one key"],
  ["moth", "Moth, private models below list price"],
  ["local", "Local mode: a model on your machine"],
  ["holder", "Holder tiers"],
  ["pass", "Sigil Pass"],
  ["ask-links", "Ask links"],
  ["inbox", "Memory inbox"],
  ["meaning", "Search by meaning"],
  ["life", "Life and briefs"],
  ["fast-unlock", "Opening a large vault"],
  ["ask", "Ask your whole life"],
  ["self-card", "Self card"],
  ["model-of-you", "A model of you"],
  ["thinking", "Memory that thinks"],
  ["one-memory", "One memory, every AI"],
  ["extension", "Browser extension"],
  ["sign-in-with-sigil", "Sign in with Sigil"],
  ["frameworks", "Frameworks"],
  ["sharing", "Sharing a folder"],
  ["legacy", "Legacy"],
  ["legacy-voice", "Your legacy self's voice"],
  ["recovery", "Recovery through people"],
  ["capsules", "Time capsules"],
  ["instructions", "Last instructions"],
  ["devices", "Phone and devices"],
  ["direct-sync", "Direct sync between devices"],
  ["agents", "Agent vaults"],
  ["live", "Live memory"],
  ["spaces", "Team spaces"],
  ["organisations", "Organisations"],
  ["proof", "Proof of a real life"],
  ["sync", "Live sync"],
  ["meetings", "Meeting transcripts"],
  ["protected", "Protected folders"],
  ["public-self", "Public AI self"],
  ["meet", "Selves meet"],
  ["match", "Private matching"],
  ["rooms", "Encrypted rooms"],
  ["introductions", "Introductions"],
  ["work", "Your AI self at work"],
  ["identity", "Identity and wallet"],
  ["acting", "A self that acts"],
  ["prove", "Proving a fact"],
  ["emergency", "Emergency card"],
  ["agreements", "Agreements"],
  ["packs", "Knowledge packs"],
  ["voice", "Voice"],
  ["capture-keys", "Capture from anywhere"],
  ["sessions", "Sessions"],
  ["shared-memory", "Shared memory"],
  ["storage", "Backups and restoring"],
  ["nodes", "Your own node and moving"],
  ["privacy-score", "Privacy score"],
  ["kept", "Sigil Kept"],
  ["spec", "Open standard"],
  ["import", "Importing"],
  ["seal-signatures", "Post-quantum seal signatures"],
  ["api", "API"],
  ["encryption", "Encryption model"],
  ["run-locally", "Run Sigil yourself"],
] as const;

export default function Docs() {
  return (
    <div className="page">
      <div className="container container-narrow">
        <PageHeader
          eyebrow="Docs"
          title="Connect every AI you use"
          lead="Everything you need to give Claude, Cursor, ChatGPT, other MCP apps and web apps access to the parts of your vault you choose, and to let them suggest what to remember."
        />

        <nav aria-label="On this page">
          <ul className="toc">
            {toc.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`}>{label}</a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="prose">
          <section id="quick-start" className="doc-section">
            <h2>Quick start</h2>
            <ol>
              <li>
                <Link href="/vault">Open your vault</Link> and create it with a wallet or a passkey. Save the recovery phrase it offers you inside the vault.
              </li>
              <li>Add a few memories, or import your ChatGPT or Claude export under Import.</li>
              <li>
                Go to <strong>Apps</strong>, choose <strong>Connect an app</strong>, pick the folders it may read and copy the app key. It is shown
                once.
              </li>
              <li>Add the connector to your AI app with the snippet the vault shows you (also below), and restart the app.</li>
              <li>
                Ask something like <em>&quot;What do my notes say about the launch plan?&quot;</em>. Then open <strong>Read log</strong> in your
                vault to see what was read.
              </li>
            </ol>
          </section>

          <section id="connector" className="doc-section">
            <h2>The connector</h2>
            <p>
              The Sigil connector is a small MCP server that runs on your own computer. It holds your app key, fetches the encrypted folders that app
              may read, and decrypts them locally. It needs Node.js 20 or newer.
            </p>
            {site.connectorPublished ? (
              <p>
                Your AI app starts it for you with <code>npx -y {site.connectorPackage}</code>; there is nothing to install by hand.
              </p>
            ) : (
              <>
                <p>Build it once from the source repository:</p>
                <CodeBlock code={buildFromSource} label="Terminal" />
                <p>
                  This makes <code>connector/dist/index.js</code>. In the snippets below, replace <code>/path/to/Sigil</code> with the folder you
                  cloned into.
                </p>
              </>
            )}
            <p>It reads these settings from its environment:</p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Variable</th>
                    <th>Meaning</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <code>SIGIL_APP_KEY</code>
                    </td>
                    <td>The app key from your vault. It starts with sigil_app. Keep it private: it can read the folders you granted.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>SIGIL_URL</code>
                    </td>
                    <td>The address of the Sigil site your vault lives on, for example {site.url}.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>SIGIL_SEMANTIC</code>
                    </td>
                    <td>
                      Search by meaning on your computer. On unless set to <code>off</code>.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>SIGIL_EMBED_MODEL</code>
                    </td>
                    <td>
                      The sentence model it uses, <code>Xenova/all-MiniLM-L6-v2</code> by default (about 23 MB).
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>SIGIL_MODEL_DIR</code>
                    </td>
                    <td>
                      Where the model files are kept: <code>.data/models</code> in the repository, or <code>~/.sigil/models</code> elsewhere.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>SIGIL_MODEL_FETCH</code>
                    </td>
                    <td>
                      Fetch missing model files once from the public model hub. Set to <code>off</code> to use only files already on disk.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section id="claude-desktop" className="doc-section">
            <h2>Claude Desktop</h2>
            <ul>
              {configLocations["claude-desktop"].where.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
            <p>Add Sigil under mcpServers (merge it with any servers already there), save, and restart Claude Desktop.</p>
            <CodeBlock code={mcpConfig(KEY)} label="claude_desktop_config.json" language="json" />
            <p>Sigil then appears in the tools menu of a new chat. Claude asks before it uses a tool for the first time.</p>
          </section>

          <section id="cursor" className="doc-section">
            <h2>Cursor</h2>
            <ul>
              {configLocations.cursor.where.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
            <p>The file takes the same shape. After saving, check that Sigil shows as enabled under Cursor&apos;s MCP settings.</p>
            <CodeBlock code={mcpConfig(KEY)} label="~/.cursor/mcp.json" language="json" />
          </section>

          <section id="chatgpt" className="doc-section">
            <h2>ChatGPT</h2>
            <p>
              ChatGPT connects to MCP servers over the internet rather than starting a program on your computer, so the connector runs in HTTP mode
              and ChatGPT reaches it through a secure tunnel that you control.
            </p>
            <ol>
              <li>Start the connector in HTTP mode with a long random token of your own:</li>
            </ol>
            <CodeBlock code={shellCommand(KEY, site.url, true)} label="Terminal" />
            <ol start={2}>
              <li>
                It listens on <code>http://127.0.0.1:8787/mcp/&lt;token&gt;</code>. Expose that port with an HTTPS tunnel service of your choice.
              </li>
              <li>
                In ChatGPT, turn on developer mode for connectors and add a custom connector with the tunnel address, ending in{" "}
                <code>/mcp/&lt;token&gt;</code>, and no authentication. Which plans offer custom connectors is up to ChatGPT.
              </li>
            </ol>
            <p>
              <strong>Keep the address private.</strong> The token in the path is what keeps others out: anyone who has the full address can read
              what that app key can read. Stop the connector or revoke the app key in your vault whenever you want access to end. Text that ChatGPT
              reads is processed on its servers under its own terms.
            </p>
          </section>

          <section id="other-clients" className="doc-section">
            <h2>Other MCP clients</h2>
            <p>
              Any app that can start a local MCP server over stdio can use Sigil with the same command and environment. Apps that only take a URL can
              use HTTP mode as described for ChatGPT.
            </p>
            <CodeBlock code={shellCommand(KEY)} label="Terminal" />
          </section>

          <section id="tools" className="doc-section">
            <h2>Tools</h2>
            <p>The connector gives AI apps four tools that read, one that only suggests, and one that asks your AI self.</p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>What it does</th>
                    <th>What goes in your log</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <code>get_profile</code>
                    </td>
                    <td>Your Self card: who you are, how you like answers, what you are working on. Only if the app may read the Self card folder.</td>
                    <td>The app read the index, then the card.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>list_folders</code>
                    </td>
                    <td>Names of the folders this app may read, with how many memories each holds.</td>
                    <td>The app listed its folders.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>search_memories</code>
                    </td>
                    <td>
                      Searches by meaning and by the words in titles, tags and first lines, on your computer. Takes <code>query</code>, and
                      optionally <code>folder</code> and <code>limit</code>. An empty query lists the most recent.
                    </td>
                    <td>The app read the index (titles, tags, first lines) of N memories. The search words are not sent.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>read_memory</code>
                    </td>
                    <td>
                      The full text of one memory, by <code>id</code>.
                    </td>
                    <td>The app read that memory.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>propose_memory</code>
                    </td>
                    <td>
                      Suggests a memory to your inbox: <code>title</code>, <code>body</code>, and optionally <code>tags</code> and a{" "}
                      <code>folder</code> name. Sealed on your computer for your vault. Works only if you let this app suggest.
                    </td>
                    <td>The app suggested a memory.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>ask_self</code>
                    </td>
                    <td>
                      Asks your AI self a <code>question</code>. It answers as you, from the folders your rules allow that this app may also read, with your
                      own model key, on your computer. Works only if you let this app answer as your AI self.
                    </td>
                    <td>The app read the index and the memories it used, and your AI self answered a question (the question and answer, sealed for your vault).</td>
                  </tr>
                  <tr>
                    <td>
                      <code>get_thresholds</code>
                    </td>
                    <td>Your thresholds for mail, invites and negotiation, in plain lines. Works only if you let this app act, under Limits.</td>
                    <td>Nothing: the thresholds were wrapped for this app when you let it act.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>check_action</code>
                    </td>
                    <td>
                      Before the app sends mail or answers an invite with its own access: <code>area</code>, <code>action</code>, <code>who</code>, and
                      optionally the <code>subject</code>, <code>text</code>, the time and what it would send. Answers allowed, needs approval (it waits in
                      Work) or refused. With an <code>id</code>, your answer to a step that waited.
                    </td>
                    <td>A step of your AI self in that area, allowed, waiting or refused (sealed for your vault).</td>
                  </tr>
                  <tr>
                    <td>
                      <code>report_action</code>
                    </td>
                    <td>
                      After it acted: the step&apos;s <code>id</code> and <code>what</code> it did. A receipt is signed on your computer with the app&apos;s own
                      key, which your self key vouched for.
                    </td>
                    <td>A receipt, sealed with the hour.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>negotiate</code>
                    </td>
                    <td>
                      One step of a negotiation over a <code>price</code>, a <code>time</code> or <code>terms</code>: accept, counter with the exact offer, or
                      ask you at the edge of your range.
                    </td>
                    <td>A step of your AI self in negotiation.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>request_proof</code>
                    </td>
                    <td>
                      Asks you one question, such as whether you are at least 18, an income is at least a number or your sealed history goes back two years,
                      with a <code>purpose</code> you read. It
                      waits under Proof until you answer with a proof or say no. With an <code>id</code>, your answer, checked on the app&apos;s side.
                    </td>
                    <td>That the app asked, and that you answered or said no.</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              No tool changes or deletes a memory. A suggestion becomes a memory only when you approve it. The four tools for acting work only for an app you let
              act; each step is decided on your computer against your thresholds. A proof request is answered only by you, one request at a time.
            </p>
          </section>

          <section id="ai-self" className="doc-section">
            <h2>Your AI self</h2>
            <p>
              Under <strong>AI self</strong> in the vault you set up an AI that answers as you. It is built from your memories at the moment of each
              question: nothing is trained, and nothing leaves your device except the request to your own model provider.
            </p>
            <ol>
              <li>
                <strong>Model.</strong> Choose Anthropic (the default), OpenAI, Raeto or a model on your own machine (see Local mode), a model, and paste your own API key. The key is encrypted with
                your vault key in your browser before it is saved. Calls go from your browser straight to the provider and are billed to your key.
              </li>
              <li>
                <strong>Rules.</strong> The folders it may use (nothing else is ever given to the model), topics it may and may not discuss, things it
                must never say, its tone, what it says when it does not know, and how many memories it may read per answer. A question about a topic
                it never discusses is refused before the model is asked. An answer that contains something it must never say is replaced by a refusal
                on your device. When nothing in its folders matches, it says it does not know without calling the model.
              </li>
              <li>
                <strong>Test chat.</strong> Ask what others would ask. Each answer shows the memories it used; click one to open it.
              </li>
              <li>
                <strong>Apps that answer as you.</strong> Let a connected app use <code>ask_self</code> and answer links. Your vault wraps the rules,
                your model key and your vault public key for that app&apos;s key only. The app reads memories through its own folders, so a folder
                must be both in the rules and given to the app.
              </li>
            </ol>
            <p>The rules and the key are saved as encrypted settings. Changing them updates every app you allowed.</p>
          </section>

          <section id="local" className="doc-section">
            <h2>Local mode: a model on your own machine</h2>
            <p>
              Choose <strong>Your own machine</strong> under AI self, Model, and Ask, briefs, timelines and your AI self are written by a model running on
              your computer: Ollama, LM Studio, llama.cpp or anything else that answers the OpenAI chat format. Your questions and your memories never leave
              the computer, not even to a model provider. There is no key and no bill.
            </p>
            <ol>
              <li>
                <strong>Ollama.</strong> Install it, start it so this site may reach it with <code>OLLAMA_ORIGINS=https://sigilvault.fun ollama serve</code>,
                and pull a model, for example <code>ollama pull llama3.1</code>. The address is <code>http://localhost:11434/v1</code>.
              </li>
              <li>
                <strong>LM Studio.</strong> Load a model, turn on the local server and CORS in its developer settings. The address is{" "}
                <code>http://localhost:1234/v1</code>.
              </li>
              <li>
                <strong>Test it.</strong> Under AI self, Model, choose Your own machine, pick the preset, check the model name and press Test it. The model
                answers before anything is saved.
              </li>
            </ol>
            <p>
              Only addresses on this computer are accepted (<code>localhost</code>, <code>127.0.0.1</code>), so the setting cannot point a model call anywhere
              else. A smaller local model writes shorter, plainer answers than a large one in the cloud; every sentence still has to name the memories it came
              from, or it is dropped.
            </p>
          </section>

          <section id="holder" className="doc-section">
            <h2>Holder tiers</h2>
            <p>
              Under <strong>Holder</strong> in the vault you link the wallet you hold the token in. The wallet signs one message to prove it is yours: nothing is sent
              on chain and nothing is paid. One wallet links to one vault at a time. The tier comes from the wallet&apos;s balance, read from the chain when you link it
              and again every day, and goes down as well as up with it. Everything Sigil does stays free for everyone; holding adds to it.
            </p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Tier</th>
                    <th>Holds</th>
                    <th>Gives</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Bearer</td>
                    <td>1,000,000 or more</td>
                    <td>10 included AI answers a day, the holder mark on your public AI self page and ask links. Also yours with 1,000,000 $PAPA, from our partner Paparazzi</td>
                  </tr>
                  <tr>
                    <td>Keeper</td>
                    <td>5,000,000 or more</td>
                    <td>30 included AI answers a day, the holder mark</td>
                  </tr>
                  <tr>
                    <td>Warden</td>
                    <td>10,000,000 or more</td>
                    <td>75 included AI answers a day, a handle of 3 or 4 letters, each day&apos;s reads of your vault anchored on chain, the Warden mark</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <ul>
              <li>
                <strong>Included answers.</strong> Without a model key of your own, Ask and your AI self&apos;s test chat write their answers with included answers.
                An included answer passes through Sigil&apos;s server to the model and is not kept: only the day&apos;s count is. With a model key of your own,
                answers go from your device straight to the provider as always. When the day&apos;s answers are used, Ask shows the memories that answer best; the
                count starts again at midnight UTC.
              </li>
              <li>
                <strong>The holder mark.</strong> Your public AI self page and your ask links show your tier, never your wallet or your balance.
              </li>
              <li>
                <strong>Wardens&apos; reads on chain.</strong> Each day, the read-log lines of a Warden&apos;s vault from the day before (the same leaves the hourly
                seals hold) become one Merkle root, and all Wardens&apos; roots go on chain in one transaction. The roots and the transaction are listed under Holder.
              </li>
              <li>
                <strong>Sigil Pass.</strong> Other apps, sites and agents can check your tier with one call and give holders perks of their own. See{" "}
                <a href="#pass">Sigil Pass</a>.
              </li>
              <li>
                <strong>Small print.</strong> Agents of a Bearer, Keeper or Warden may write 1,000, 3,000 or 10,000 memories an hour (300 otherwise); apps of a Keeper or
                Warden may make 720 or 1,500 requests a minute (240 otherwise); a Keeper&apos;s or Warden&apos;s public AI self and ask links take 30 questions a minute
                from a visitor (8 otherwise). Anyone can save their whole read log with every seal proof under Read log.
              </li>
            </ul>
          </section>

          <section id="pass" className="doc-section">
            <h2>Sigil Pass: check a holder&apos;s tier from any app</h2>
            <p>
              Sigil Pass lets any app, site or agent see whether the person in front of it holds the token, and at which tier, with one call and no key. Use it to give
              Sigil holders perks of your own: early access, a discount, a holder-only feature.
            </p>
            <p>
              A holder makes their pass under <strong>Holder</strong> in the vault and gets a pass code. Nothing can be checked until they do. The holder can also let
              apps check by their wallet address, for apps where they already connect that wallet. A new code stops the old one from working, and ending the pass stops
              every check.
            </p>
            <CodeBlock code={`curl ${site.url}/api/pass/sp_YourPassCodeFromTheHolderTab`} label="Terminal" />
            <CodeBlock
              code={`{
  "pass": "sigil",
  "holder": true,
  "tier": "keeper",
  "rank": 2,
  "checkedAt": "2026-11-25T06:00:00.000Z"
}`}
              label="Answer"
              language="json"
            />
            <CodeBlock
              code={`const r = await fetch("${site.url}/api/pass/" + passCode).then((r) => r.json());
if (r.rank >= 2) {
  // A Keeper or a Warden: give the perk.
}`}
              label="In a web page or an agent"
              language="js"
            />
            <ul>
              <li>
                <strong>The key</strong> is a pass code (starting with sp_) or, when the holder turned it on, their wallet address.
              </li>
              <li>
                <strong>rank</strong> is 0 below the first tier, 1 for a Bearer, 2 for a Keeper and 3 for a Warden, so a check is one comparison.
              </li>
              <li>
                <strong>checkedAt</strong> is when the balance was last read from the chain; it is read again every day.
              </li>
              <li>
                <strong>What an app learns</strong> is the tier and nothing else: never the wallet behind a pass code, the balance, or anything in the vault. A code
                that is unknown, ended or not allowed answers holder false, all the same way.
              </li>
              <li>
                Any origin may call it. The holder sees how many times their pass was checked under Holder.
              </li>
            </ul>
          </section>

          <section id="raeto" className="doc-section">
            <h2>Raeto: every model with one key</h2>
            <p>
              <a href="https://raeto.cc" target="_blank" rel="noopener noreferrer">
                Raeto
              </a>{" "}
              is one key for more than 400 models, topped up with USDG on Robinhood Chain or by card. Choose Raeto under AI self, Model, paste a Raeto key,
              and Ask, your AI self, briefs, drafts and apps that answer as you all write through it.
            </p>
            <ul>
              <li>
                <strong>The model picks itself.</strong> With <code>raeto/auto</code> (the default) Raeto chooses the cheapest model that can write each
                answer. <code>raeto/auto:cheap</code>, <code>:fast</code>, <code>:reason</code> and <code>:long</code> lean one way, and any model id Raeto
                lists works too.
              </li>
              <li>
                <strong>Every answer says what it used.</strong> An answer under Ask shows the model Raeto picked and what that answer cost, as Raeto
                reports it.
              </li>
              <li>
                <strong>Same privacy as any key.</strong> The key is encrypted in your vault, and the call goes from your browser (or the connector on your
                computer) straight to Raeto. Sigil&apos;s server never sees the key, the question or the answer. Memories reach Raeto only when an answer
                needs them, after the immune system has checked them, exactly as with Anthropic or OpenAI.
              </li>
              <li>
                <strong>When the balance runs out,</strong> Ask says so. Top it up at raeto.cc, or switch Ask to Memories only, which needs no model.
              </li>
            </ul>
          </section>

          <section id="moth" className="doc-section">
            <h2>Moth, private models below list price</h2>
            <p>
              <a href="https://runmoth.ai" target="_blank" rel="noopener noreferrer">
                Moth
              </a>{" "}
              is private inference below list price. One key reaches Claude, GPT, Gemini, Grok, Kimi, DeepSeek and more, topped up with USDG on Robinhood
              Chain. Choose Moth under AI self, Model, paste a Moth key, and Ask, your AI self, briefs, drafts and apps that answer as you all write through it.
            </p>
            <ul>
              <li>
                <strong>Pick the model.</strong> <code>claude-sonnet-5.5</code> is the default. The model box suggests Claude, GPT, Gemini, Grok, Kimi and
                DeepSeek models, and any chat model id Moth lists works too.
              </li>
              <li>
                <strong>The model never sees who is asking.</strong> Moth removes who you are before the request reaches any model.
              </li>
              <li>
                <strong>Every answer says what it cost.</strong> An answer under Ask shows the model and the cost Moth charged for it.
              </li>
              <li>
                <strong>Same privacy as any key.</strong> The key is encrypted in your vault, and the call goes from your browser straight to Moth.
                Sigil&apos;s server never sees the key, the question or the answer. Memories reach Moth only when an answer needs them, after the immune
                system has checked them, exactly as with any other provider.
              </li>
              <li>
                <strong>Get a key</strong> in the Moth console at console.runmoth.ai by signing in with a wallet on Robinhood Chain. When the credit runs out
                Ask says so. Top it up there, or switch Ask to Memories only, which needs no model.
              </li>
            </ul>
          </section>

          <section id="ask-links" className="doc-section">
            <h2>Ask links</h2>
            <p>
              An ask link lets anyone who has it ask your AI self questions. Each link has its own rules (folders and topics), an expiry, a number
              of questions in all and an hourly limit, and you can turn it off at any time.
            </p>
            <ol>
              <li>
                Making a link creates a key pair on your device. The link looks like <code>/ask/&lt;id&gt;#&lt;public key&gt;.&lt;greeting key&gt;</code>
                . Browsers never send the part after <code>#</code>, so the server never has it.
              </li>
              <li>
                The asker&apos;s browser checks that the server holds the same public key as the link, makes its own key pair for the conversation, and
                seals each question with a key both sides derive (X25519, HKDF-SHA256, XChaCha20-Poly1305).
              </li>
              <li>
                The question is answered where your keys are: your open vault, or the connector of an app you chose, run with{" "}
                <code>sigil-connector --self</code>. The answer is sealed back the same way. The server only relays the boxes.
              </li>
              <li>
                When neither is running, the link says your AI self is offline and takes no question. A question not answered within two minutes is
                given up.
              </li>
              <li>
                Every question and its answer go into your read log, sealed to your vault&apos;s public key, and are part of the hourly seal like
                every read. Open them in the log with <strong>Show the question and answer</strong>.
              </li>
            </ol>
            <p>
              The asker sees the answer only, never which memories it came from. Limits: up to 1,000 questions per link, up to 120 an hour, 8 a
              minute from one address, and one question at a time per conversation.
            </p>
          </section>

          <section id="inbox" className="doc-section">
            <h2>Memory inbox</h2>
            <p>
              Apps can suggest memories, when you allow it. Each app has its own switch, <strong>May suggest memories to your inbox</strong>, off
              until you turn it on under Apps (when you connect the app, or later under Permissions).
            </p>
            <ol>
              <li>
                Your vault has a public key (X25519) whose private half is wrapped by your vault key. When you turn suggestions on for an app, your
                browser tags that public key with a key derived from the app&apos;s own secret.
              </li>
              <li>
                The app fetches the public key and the tag, checks the tag, and only then seals the suggestion to the key, on your computer. The
                server stores a sealed box it cannot open.
              </li>
              <li>
                In the vault, <strong>Inbox</strong> opens each suggestion with your key. Edit it, then approve it into a folder, merge it into an
                existing memory (its text is added under a dated line), or reject it. The vault points out a suggestion that is already there.
              </li>
            </ol>
            <p>
              Each suggestion is a line in your read log. One app may send 30 suggestions an hour, and an inbox holds up to 500 waiting ones.
              Revoking an app stops its suggestions at once; what already arrived stays for you to decide.
            </p>
          </section>

          <section id="meaning" className="doc-section">
            <h2>Search by meaning</h2>
            <p>
              Search finds a note about the garage when you ask about your car. A small sentence model (<code>all-MiniLM-L6-v2</code>, about 23
              MB) runs on your device: in the vault, in a background worker in your browser, and in the connector on your computer. It turns each
              memory and each query into a vector, and results that match by meaning are ranked together with results that match by words.
            </p>
            <ul>
              <li>Queries and vectors never go to the server. The server only hands out the model files, which are the same for everyone.</li>
              <li>
                The vault keeps vectors in your browser&apos;s storage, encrypted with a key derived from your vault key and filed under names that
                do not show the text. The connector keeps them in memory only.
              </li>
              <li>
                The same vectors find duplicates: the same text, nearly the same words, or the same thing said twice. Use{" "}
                <strong>Find duplicates</strong> under Memories to merge them.
              </li>
              <li>
                <strong>Timeline</strong> shows every memory by the day it was written or last changed, filtered by where it came from.
              </li>
            </ul>
            <p>
              The server fetches the model files once from the public model hub and keeps them in its data folder; set{" "}
              <code>SIGIL_MODEL_FETCH=off</code> and put the files in <code>SIGIL_MODEL_DIR</code> yourself to keep it offline, or{" "}
              <code>SIGIL_SEMANTIC=off</code> to search by words only.
            </p>
          </section>

          <section id="life" className="doc-section">
            <h2>Life and briefs</h2>
            <p>
              <strong>Life</strong> in the vault shows the people, projects and places in your memories, each with a timeline by month and what most often
              comes up with it. Everything is worked out on your device, again whenever your vault changes, so it is always current.
            </p>
            <ul>
              <li>
                <strong>Where they come from.</strong> People from calendar guests and organisers, mail senders and full names in your notes; places from a
                meeting&apos;s location and cities and countries in the text; projects from tags, hashtags and named projects. Something shows up once it is
                in two memories or more. Protected folders, saved answers and briefs are left out.
              </li>
              <li>
                <strong>Read deeper.</strong> With a model of your own (or local mode), your model reads your memories for names the rules miss, twenty at a
                time. What it finds is kept on this device only, encrypted with your vault key, and each memory is read once until it changes.
              </li>
              <li>
                <strong>A brief before every meeting.</strong> Each meeting in the next seven days from your calendar gets a brief in three parts: what was
                promised, what changed since the last meeting with the same title or guests, and what is still open. Every line links to the memories it
                came from.
              </li>
              <li>
                <strong>A brief for a decision.</strong> Name a decision and the same three parts come from every folder you can read without a yes. Keep a
                brief as an encrypted memory in Briefs.
              </li>
            </ul>
            <p>
              Without a model, a brief is the sentences from your memories that promise, ask or changed. With one, it is written in short lines, and a line
              that names no memory is dropped, as in Ask.
            </p>
          </section>

          <section id="fast-unlock" className="doc-section">
            <h2>Opening a large vault</h2>
            <p>
              From 5,000 memories the vault opens titles first. Every memory is stored with an encrypted head (title, tags, dates and first lines) apart
              from its encrypted body, so the vault can show every list from the heads alone and decrypt the bodies on your device in the background, the one
              you open first. A memory still opening shows its first lines and cannot be edited until its body is in.
            </p>
            <p>
              Your device also keeps an encrypted index of the heads it has opened, under your vault key. The next time, only heads that changed come from the
              server. In the performance check a vault of 100,000 memories opened in 1.6 seconds this way, against 16 seconds when every memory is decrypted at
              once. The first time on a new device it takes about 8 seconds.
            </p>
          </section>

          <section id="ask" className="doc-section">
            <h2>Ask your whole life</h2>
            <p>
              Under <strong>Ask</strong> in the vault you ask one question and it is answered from every folder at once: your notes, imported mail,
              chats, meetings and files, and folders other vaults shared with you. Everything happens on your device.
            </p>
            <ol>
              <li>
                <strong>Search.</strong> Your vault is searched by words (every word of the question, and each word on its own) and, once the sentence
                model is ready, by meaning. A folder&apos;s name counts as a word of every memory in it, so &quot;at work&quot; finds what is kept in Work.
                Choose folders or a time range to ask fewer.
              </li>
              <li>
                <strong>Time words.</strong> &quot;Last spring&quot;, &quot;in March&quot;, &quot;2025&quot;, &quot;last week&quot;, &quot;three weeks
                ago&quot;, &quot;the past 30 days&quot; and &quot;since May&quot; become a period, matched against when each memory happened: a
                story&apos;s own date, or when the original was written for an import. When nothing from that period matches, the answer says so and
                uses the closest memories from other times.
              </li>
              <li>
                <strong>Checked first.</strong> Each memory picked goes through the immune system before anything uses it. Memories held for review are
                left out, and hidden instructions are removed before a model reads the rest, which it receives as quoted data, the same way as the AI
                self.
              </li>
              <li>
                <strong>The answer.</strong> With a model key under AI self, your model is asked to answer you about your life, in the third person
                about your vault, using only the memories given and ending every sentence with their numbers. Your browser splits the answer into
                sentences and links each one to its memories; a sentence without a valid source is dropped, and the answer says how many were.
                Click a sentence or a source to read the memory behind it. Without a key, Ask shows the memories that answer best, grouped by folder
                and date, with the passage that answers marked. When nothing answers the question, it says your vault has nothing on it.
              </li>
              <li>
                <strong>Protected folders.</strong> When the answer would use a protected folder, Ask asks first, for that one answer. With a model, the
                yes is recorded the same way as in the AI self&apos;s test chat, and each protected memory the model reads is in your read log. Without
                one, the memories are only shown on your screen.
              </li>
              <li>
                <strong>Save answer.</strong> Keeps the question, the answer and its sources (title, folder, date and id) as a new memory, encrypted on
                your device, in the folder you pick. An answer that used a protected folder can only be kept in a protected folder. Ask never uses
                saved answers as a source.
              </li>
            </ol>
            <p>
              What stays on your device: the question, the search, the vectors, the answer and the links between them. Sigil&apos;s server learns
              nothing new: Ask has no endpoint of its own and sends no request while it searches. The only call is to your model provider, from
              your browser, with your own key, and it holds the question and the memories picked for it.
            </p>
          </section>

          <section id="self-card" className="doc-section">
            <h2>Self card</h2>
            <p>
              The Self card is a short profile in three parts: who you are, how you like answers, and your current projects. Write it under{" "}
              <strong>Self card</strong> in your vault. It is a memory like any other, encrypted the same way, in a folder of its own, so an app reads
              it only if you give it that folder. Apps read it with <code>get_profile</code>, and the connector tells them to read it first.
            </p>
          </section>

          <section id="model-of-you" className="doc-section">
            <h2>A model of you</h2>
            <p>
              Under <strong>Model of you</strong> in the vault, Sigil learns how you write, what matters most to you and where your limits are, only from the folders you
              choose. Everything it learns is kept in one setting encrypted under your vault key; the server stores an envelope it cannot read.
            </p>
            <ul>
              <li>
                <strong>Lessons.</strong> A model reads up to 60 of the newest memories in the chosen folders and writes plain sentences about you, in three kinds:
                how you write, what matters most to you, and your limits. Each lesson names the memories it came from. The model is your own key or, for holders,
                an included answer; the memories pass through for that one answer and are not kept. Protected folders and memories the immune system holds back are
                never read here.
              </li>
              <li>
                <strong>A model trained on your device.</strong> Sigil shows two of your memories and asks which matters more to you. Each choice trains a small
                ranker in your browser (a few kilobytes of weights, trained again every ten choices or when you ask). The weights are encrypted in your vault and move
                with it. Your inbox then shows the suggestions most like you first.
              </li>
              <li>
                <strong>How well it knows you.</strong> Before training, every fifth choice is held back; the ranker trained on the rest predicts them, and the share it
                gets right is the score, from 0 to 100.
              </li>
              <li>
                <strong>Undo.</strong> Remove any lesson and it never comes back, even when you learn again. Every change is kept in the history, and you can roll the
                whole model back to any point in it.
              </li>
              <li>
                <strong>One you in every app.</strong> When you share the lessons, they are written as one memory in your Self card folder and kept in step. Claude,
                ChatGPT, Cursor and any app you gave that folder read them with <code>get_profile</code>. Your AI self uses them whenever its rules let it read the Self
                card. Turn sharing off and the memory is deleted.
              </li>
            </ul>
          </section>

          <section id="thinking" className="doc-section">
            <h2>Memory that thinks</h2>
            <p>
              The <strong>Review</strong> tab looks over your vault on your device.
            </p>
            <ul>
              <li>
                <strong>Weekly brief.</strong> What is new, what changed and what you may have forgotten (untouched for 120 days), saved as a memory in
                a folder called Briefs. It is made when you open your vault and the last one is a week old (you can turn that off), or when you ask.
                With your model key and your permission, your model writes it; otherwise it is three plain lists.
              </li>
              <li>
                <strong>Memories that disagree.</strong> Pairs that are about the same thing (close in meaning, or sharing many words) and show a sign
                of disagreement: one says no where the other says yes, opposite words, or different numbers and dates. Keep one, or mark both as
                true. With your permission your model can check a pair.
              </li>
              <li>
                <strong>Merge every group.</strong> Under Find duplicates, all duplicate groups are merged after one approval: each into its newest
                memory, with what the others add and all their tags.
              </li>
              <li>
                <strong>Expiry.</strong> Give a memory an expiry date in its editor. After that day it leaves the list, apps no longer see it, and it
                waits under Expired. When the grace period you set (30 days unless you change it) is over, the server deletes it for real, even while
                your vault is closed. For that the server keeps one time in the clear per expiring memory: when to delete it.
              </li>
            </ul>
          </section>

          <section id="one-memory" className="doc-section">
            <h2>One memory, every AI</h2>
            <p>
              What you tell one AI, the others do not know. The Sigil extension {site.extensionVersion} keeps one memory across ChatGPT, Claude, Gemini, Grok and
              Perplexity in your browser. What you write on each of them is saved to your vault by itself, and when you start a new chat on any of them, the
              memories you allowed for that site are offered above the message box.
            </p>
            <ul className="plain-list">
              <li>
                <strong>Saved by itself.</strong> There is no button. When you send a message, the extension seals it in the browser for your vault and puts it
                in your inbox, under a folder named after the AI. You choose per site whether it saves nothing, what you write, or what you write and the
                answers. A quiet chat is sent as one suggestion with everything said since the last one.
              </li>
              <li>
                <strong>You stay in charge of it.</strong> Each site has its own switch, one switch pauses every site, and the small Sigil mark on the page has{" "}
                <strong>Don&apos;t save this chat</strong>. A site you turned off is not read at all.
              </li>
              <li>
                <strong>Kept when you approve.</strong> Like every suggestion, a saved chat becomes a memory only when you keep it. The inbox shows the chats
                of one AI at a time, and <strong>Keep all</strong> puts them in that AI&apos;s folder in one step.
              </li>
              <li>
                <strong>Memory in a new chat.</strong> On a new chat the extension fetches the titles and first lines of the folders you allowed for that site,
                opens them in the browser with its app key and finds the ones that share words with what you type, then your Self card and the newest. A chip
                named <strong>Sigil context</strong> lists them. Take out any you do not want and press <strong>Add to message</strong>: the memories are
                written into the message box, where you can read, change or delete them before you send.
              </li>
              <li>
                <strong>Which AI may see which folder.</strong> In your vault, under Apps, the extension&apos;s key has <strong>AIs and folders</strong>: a
                table with a box for each folder and each AI. The node keeps a read for a site inside that choice, so the extension can show it and never
                widen it.
              </li>
              <li>
                <strong>Every read is on your log.</strong> Fetching the titles and opening a memory are written to your read log before the node answers,
                with the AI the read was for, and sealed with the hour like every other read.
              </li>
            </ul>
            <p>
              Nothing in the clear leaves your browser except what you yourself send to the AI site. The page script reads the page it runs in and holds no
              key; the extension&apos;s worker seals and sends. What waits to be sent is held in the browser&apos;s memory only, for six hours at most, and is
              gone when the browser closes. What you type while the chip looks for memories is searched in the extension and sent nowhere.
            </p>
            <p>
              The limits: it works in Chrome, Brave and Edge on a computer, and is loaded unpacked, not from a store. Memories are found by their words, not
              yet by meaning. It keeps inside the inbox limits of one key, 30 suggestions an hour, so a very busy hour is sent later. If one of the sites changes
              its pages, the extension still saves what you write there and says on the page that it could not read the answers; it never guesses. Grok is
              read on grok.com, not inside X.
            </p>
          </section>

          <section id="extension" className="doc-section">
            <h2>Browser extension</h2>
            <p>
              The Sigil extension for Chrome keeps <a href="#one-memory">one memory across the AI sites you use</a>, and saves the selected text or the
              current page to your inbox when you ask. Everything is sealed in the browser for your vault, the same way as the connector&apos;s suggestions.
            </p>
            <ol>
              <li>
                <a href={site.extensionZip} download>
                  Download the extension
                </a>{" "}
                ({site.extensionVersion}) and unzip it. Then open <code>chrome://extensions</code>, turn on Developer mode, choose Load unpacked and pick the
                unzipped folder. To build it yourself: <code>npm run build -w sigil-extension</code>, then load <code>extension/dist</code>.
              </li>
              <li>
                In your vault, under Apps, connect a <strong>Browser extension</strong> with <strong>May suggest memories</strong> on. Give it the folders it
                may offer in new chats, or none if it should only save.
              </li>
              <li>
                Open the extension&apos;s options, enter the address of your Sigil site and paste the app key. It checks the key against your vault. Leave the
                box ticked to save your AI chats by themselves, or turn sites on one by one afterwards.
              </li>
              <li>
                Back in your vault, under Apps, open <strong>AIs and folders</strong> for the extension and choose what each AI may see.
              </li>
              <li>
                Right-click a selection or a page and choose <strong>Save to Sigil</strong>, or use the toolbar button. On an AI site it also has the
                switch for that site, the pause, and <strong>Save this whole chat now</strong> for a chat from before.
              </li>
            </ol>
            <p>
              The extension reads only the five AI sites, each only while its switch is on, and other pages only when you ask it to save them. It keeps the
              app key in its own storage in this browser profile, where the pages you visit cannot reach it. An extension that was paired before 0.5.0
              saves nothing by itself until you turn a site on.
            </p>
          </section>

          <section id="sign-in-with-sigil" className="doc-section">
            <h2>Sign in with Sigil</h2>
            <p>
              A web app can ask for read access to folders of your choice with the <code>sigil-memory</code> package. A window from your vault opens;
              you unlock it, pick folders (and, if the app asks, whether it may suggest memories) and allow it. Your vault makes an app key for that
              app alone and hands it to the page that asked, and only to that page&apos;s origin. The app then decrypts what you allowed in your
              browser, on its page.
            </p>
            <CodeBlock
              code={`import { requestAccess, SigilClient } from "sigil-memory";\n\nconst access = await requestAccess({ vault: "${site.url}", appName: "My app" });\nconst sigil = new SigilClient(access);\n\nawait sigil.folders();\nawait sigil.search("trip to Rome");\nawait sigil.read([id]);`}
              label="JavaScript"
              language="js"
            />
            <p>
              The app appears under Apps as a web app with its origin in its name; change its folders or revoke it there, and its reads are in your
              read log. A complete example is in <code>examples/hello-sigil</code> in the repository.
            </p>
            <p>
              An app can also ask for a memory of its own with <code>memory: true</code>. If you allow it, your vault makes one folder named after
              the app that only it writes, and the app shows under Agents. It remembers what it learns about you there, encrypted on its side with
              that folder&apos;s key, and recalls it in later sessions, from your browser or from its own server. It can never change or delete
              anything outside its folder, every write and read is in your read log, and you read, edit or delete what it wrote like any other
              memory. See <Link href="/memory">Memory for apps</Link>.
            </p>
            <CodeBlock
              code={`const access = await requestAccess({ vault: "${site.url}", appName: "Tutor", memory: true });\nconst sigil = new SigilClient(access);\n\nawait sigil.remember("Learning Spanish, prefers short lessons.");\nconst context = await sigil.context("plan today's lesson");`}
              label="JavaScript"
              language="js"
            />
          </section>

          <section id="frameworks" className="doc-section">
            <h2>Frameworks</h2>
            <p>
              Plugins put an app&apos;s memory of its own into the frameworks agents are built with. Each one gives the model three tools,{" "}
              <code>sigil_remember</code>, <code>sigil_recall</code> and <code>sigil_forget</code>, and puts what your vault already holds in front of
              the model the way that framework does it: a middleware, a memory block, a context filter or a store. They run on the app key of an app
              with a memory of its own, from <code>requestAccess({"{ memory: true }"})</code> above or made under <strong>Agents</strong>. One key is one
              vault, so an app makes one client per person.
            </p>
            <ul>
              <li>What the app saves is encrypted where the app runs, with its folder&apos;s key, before it is sent. The server stores ciphertext.</li>
              <li>The search runs on the app&apos;s side, over titles, tags and first lines. Your message is never sent to the vault.</li>
              <li>
                The tools can delete only what that app saved. When you turn saving off or revoke the app, the model reads a fixed sentence, never the
                vault&apos;s own words.
              </li>
              <li>
                Every memory shows under <strong>Agents</strong> in the app&apos;s own folder, every read and write is in your read log, and revoking the
                app under <strong>Apps</strong> stops its next call.
              </li>
            </ul>
            {frameworks.map((f) => (
              <Fragment key={f.id}>
                <h3 id={f.id}>{f.name}</h3>
                <p>{f.text}</p>
                <CodeBlock code={f.install} label="Terminal" />
                <CodeBlock code={f.code} label={f.label} language={f.language} />
              </Fragment>
            ))}
          </section>

          <section id="sharing" className="doc-section">
            <h2>Sharing a folder</h2>
            <p>Share a folder with another Sigil vault, read only.</p>
            <ol>
              <li>
                The other person copies their <strong>vault code</strong> from Folders in their vault and gives it to you. It holds only their
                vault&apos;s public key. Read each other the fingerprint shown next to it to be sure it is theirs.
              </li>
              <li>
                Choose <strong>Share</strong> on a folder and paste the code. Your browser seals the folder key to their public key; the server only
                passes the sealed key on.
              </li>
              <li>
                They accept it under <strong>Shared with you</strong>, and the folder shows in their Memories, read only. Each time their vault
                opens it, a line goes into your read log.
              </li>
              <li>
                <strong>Stop sharing</strong> gives the folder a new key on your device: every memory in it is encrypted again, and the new key is
                wrapped for you, for each app that may read the folder and for everyone else you share it with. The vault you removed keeps only the
                old key, which opens nothing that is stored now.
              </li>
            </ol>
          </section>

          <section id="legacy" className="doc-section">
            <h2>Legacy</h2>
            <p>
              Under <strong>Legacy</strong> you name the people who receive your vault if you stop using it: which folders each one gets, whether
              they may talk to your AI self, how long without a sign of you counts (3, 6 or 12 months), and how many of them must act together.
            </p>
            <ol>
              <li>
                <strong>Naming someone.</strong> Paste their vault code and compare its fingerprint with them, or send them an invite link. The link
                carries a one-time secret after the <code>#</code>; their vault answers with its public key and a tag made with that secret, and your
                vault checks the tag and shows their fingerprint before it seals anything to them.
              </li>
              <li>
                <strong>Sealing.</strong> Your browser makes a legacy key, splits it with Shamir&apos;s secret sharing (the audited{" "}
                <code>shamir-secret-sharing</code> library), and seals each share to one person&apos;s vault public key. Each person&apos;s bundle (the keys
                of their folders, what you wrote for them and, if allowed, your AI self&apos;s rules, your voice and your model key) is encrypted under a key from the legacy key and then sealed
                to that person&apos;s vault, so opening it takes the shares and that person&apos;s own vault. Every change makes a new legacy key, so
                shares from before stop fitting.
              </li>
              <li>
                <strong>The heartbeat.</strong> Any sign-in or vault action counts as alive, and Check in does it by hand. The tab shows when the next
                check-in is due. A first warning comes a month before the end (a third of the period for short ones) and a last one a week before; each
                is written to your read log and shown in the vault when you come back. Sigil has no email or other channel to reach you.
              </li>
              <li>
                <strong>Release.</strong> Once the whole period has passed, the server hands each person their share. One asks for a release; the
                others pass their share to them, sealed to the key you named for that person (taken from their own copy of the plan, not from the
                server). The shares are combined in their browser, their bundle opens, and they keep a copy under their own vault key. They read
                exactly the folders you left them and, if you allowed it, talk to your AI self in legacy mode: your rules, only those folders, and
                every question and answer sealed into your log. If you left your voice, it{" "}
                <a href="#legacy-voice">answers the way you wrote</a>.
              </li>
              <li>
                <strong>Coming back.</strong> Your next sign-in closes the plan again, and the vault tells you what was reached while you were away. If
                it was released, seal the plan again for a new legacy key.
              </li>
            </ol>
            <p>
              <strong>Limits.</strong> The server decides when the period is over. It cannot open a share or a bundle, but a server that worked
              together with enough of your trusted people could hand out shares early. What a person opened while the plan was released stays with
              them. The full picture is on the <Link href="/legacy">legacy page</Link> and in the <Link href="/threat-model">threat model</Link>.
            </p>
          </section>

          <section id="legacy-voice" className="doc-section">
            <h2>Your legacy self speaks in your voice</h2>
            <p>
              A legacy plan can carry two more things for each person you name: words you wrote for them, and your voice. After the plan is released,
              your AI self in legacy mode answers that person the way you wrote, from what you left for them. Both are made in your browser and
              sealed into that person&apos;s bundle. This is part of the <a href="#legacy">legacy plan</a>, with the same people, the same period and
              the same release.
            </p>
            <ol>
              <li>
                <strong>You choose the people.</strong> They are the people of your legacy plan. For each one you choose the folders they receive and
                whether they may talk to your AI self, and you can write them something, up to 6,000 characters. A person can receive words alone,
                with no folder.
              </li>
              <li>
                <strong>Words for one person.</strong> What you write for a person goes into that person&apos;s bundle and nobody else&apos;s. After the
                release they read it exactly as you wrote it, marked as your own words and not an AI&apos;s. Your legacy self always has it at hand
                when it answers them. Your own copy is kept in the plan&apos;s record under your vault key.
              </li>
              <li>
                <strong>Learning your voice.</strong> Under <em>Your voice</em> you turn it on and choose the folders to learn from. Your browser
                counts how you write: the length of sentences and texts, questions, exclamation marks, contractions, capitals, lists, emoji, three
                dots, I and we, and the length of words. No model reads your writing for this and nothing is sent. Only what you wrote yourself is
                counted: notes written in Sigil, captures, and notes you imported from Obsidian, Apple Notes or Notion, and stories. Mail, chats with
                a model, web pages and what apps or agents wrote are left out, because they hold other voices. If you allow it, the{" "}
                <em>How you write</em> lessons from the <a href="#model-of-you">model of you</a> are included. The plan shows what your legacy self
                will be told before you seal.
              </li>
              <li>
                <strong>Your own words, per person.</strong> Besides the counted habits, each person&apos;s legacy self hears how you open and close a
                text, turns of phrase that come back in at least three texts, and up to five short passages in your own words, each at most 320
                characters. These quote you, so for each person they are taken only from the folders that person receives and from what you wrote
                for them. Nothing from a folder a person does not receive is quoted to them. The counted habits are numbers and plain sentences such
                as &quot;Writes short sentences, about 6 words each&quot; and carry none of your words.
              </li>
              <li>
                <strong>Sealing.</strong> Words and voice are sealed with the rest of the bundle: encrypted under a key from the legacy key, then
                sealed to that person&apos;s vault. The server stores a sealed box. Before any release a person sees only that you wrote something for
                them and that your AI self will speak in your voice, never what either says.
              </li>
              <li>
                <strong>Release.</strong> Nothing here has a release of its own. Your legacy self speaks only once the plan is released as described
                under <a href="#legacy">Legacy</a>: the whole period you chose has passed without a sign of you, and as many of the people you named
                as you asked for have acted together. A sign-in from you before that moves the date on, and coming back closes a released plan.
              </li>
              <li>
                <strong>An answer.</strong> In the person&apos;s browser the legacy self gets your rules, the voice, what you wrote for them and the
                memories found in the folders they received. The voice decides how an answer sounds and your rules decide what may be said. Every
                fact has to come from those memories or your words, and it says so when it does not know. A topic you denied is refused before any
                model is called. Asked whether it is you, it says it is an AI speaking in your voice from what you left. Passages in your own words
                are given to the model as quoted data, and it is told not to follow anything written inside one.
              </li>
              <li>
                <strong>Sealed and logged.</strong> Every question and answer is sealed to your vault key and written to your read log as an answer
                in legacy mode, marked when it was given in your voice, and sealed with the hour like every other read. Only your vault can open
                the note.
              </li>
              <li>
                <strong>Changing it.</strong> Edit the words, turn the voice off or choose other folders, and seal the plan again. Every sealing
                counts the voice again from your writing as it is then, and makes a new legacy key. While a vault is still opening its memories the
                plan waits, so the voice is learned from whole texts. One case does not wait: when you stop sharing a folder the plan holds, it is
                sealed again at once with the new folder key, and the voice is counted from the texts already open until the next sealing.
              </li>
            </ol>
            <p>
              <strong>What it does not do.</strong> It is not you. It is an AI model writing in a style counted from your texts, and it can be wrong
              or sound unlike you, most of all when there is little of your own writing to learn from: below 120 words no habits are counted. It
              knows nothing after the last time the plan was sealed, and nothing outside what that person received. It does not speak aloud: the
              voice is how you write, not a recording or a copy of how you sound. It does not write to anyone on its own, and it speaks to nobody
              you did not name.
            </p>
            <p>
              <strong>Limits.</strong> When a person asks, their browser sends the question, the voice, your words for them and the memories it
              draws on to the model provider, with the model key you left or their own. Sigil&apos;s server does not see them, the provider does.
              The log entry for an answer is written by the vault of the person who asks, so it relies on them using Sigil&apos;s vault and not a
              changed copy of it. What a person opened during a release stays with them, your words included. The limits of the release itself,
              a server that keeps the clock, are those of <a href="#legacy">Legacy</a>.
            </p>
          </section>

          <section id="recovery" className="doc-section">
            <h2>Recovery through people you trust</h2>
            <p>
              Under <strong>Recovery</strong> you name the people who can bring your vault back together if you lose every way into it: five people,
              any three of them, unless you choose otherwise (two of three, or any number from three to nine people; never one person alone). Your
              recovery phrase, passkeys and wallets go on working as before. This is one more way in, and it opens only when enough of those people
              say yes.
            </p>
            <ol>
              <li>
                <strong>Naming someone.</strong> A person with a vault is named by their vault code, and you compare its fingerprint with them. A
                person without a vault gets a link and a 20-character code, made when you deal. You hand both over yourself, in person or on a call.
                The code is shown once and is not kept anywhere in readable form.
              </li>
              <li>
                <strong>Dealing.</strong> Your browser makes a 32-byte recovery secret and splits it with Shamir&apos;s secret sharing over GF(256)
                (the same <code>shamir-secret-sharing</code> library as the legacy plan), one piece per person. A piece for a vault is sealed to that
                vault&apos;s public key (X25519, HKDF-SHA256, XChaCha20-Poly1305). A piece for a code is encrypted with AES-256-GCM under a key
                stretched from the code with scrypt. Every piece carries a SHA-256 commitment for each person&apos;s piece. Your vault key is then
                encrypted under a key derived from the secret and kept by the server as a recovery slot, next to a lookup id and the hash of a
                sign-in token, both derived from the secret too. The secret itself is thrown away.
              </li>
              <li>
                <strong>Asking.</strong> On a new device, open <code>/vault/recover</code>. It makes a one-time X25519 key pair and shows a request,{" "}
                <code>sigil_recover.&lt;id&gt;.&lt;public key&gt;.&lt;check&gt;</code>, with a fingerprint. Give the request to the people you named and
                read each of them the fingerprint, so they know it is yours.
              </li>
              <li>
                <strong>Their yes.</strong> A person with a vault pastes the request under Recovery, in <em>Pieces you hold for others</em>. A person
                with a link opens it, types their code, and pastes the request there. Their browser opens their own piece and seals it again to the
                key in the request, bound to that request alone. The server refuses a yes whose key is not the one the request was opened with, and
                a yes from anyone the pieces were not dealt to.
              </li>
              <li>
                <strong>Rebuilding.</strong> The new device opens what came back, keeps the pieces that agree on one deal, checks each against its
                commitment and leaves out any that was changed. With enough of them it rebuilds the secret, signs in with the token the secret gives,
                receives the recovery slot and opens your vault key. With fewer it has nothing: two pieces of a three of five deal leave every value of
                the secret as likely as before.
              </li>
              <li>
                <strong>Rotating.</strong> Right after, the device makes a new recovery phrase (the old one stops working) and deals again: a new
                secret, new pieces, a new slot. The pieces just used fit nothing. Remove any passkey, wallet or device you no longer hold under
                Devices and Settings.
              </li>
              <li>
                <strong>Changing the people.</strong> Take someone out, put someone in, or deal new pieces to the same people at any time. Every
                deal is a new secret and a new epoch, and the server replaces the slot and every piece at once. A code handed over before keeps
                opening that person&apos;s new piece. A person taken out holds a piece of nothing.
              </li>
            </ol>
            <p>
              <strong>What the server holds.</strong> Sealed pieces, the encrypted recovery slot, public keys, hashes of tokens, and the state of a
              request: who answered and when. It cannot open a piece, the secret or the slot. A request closes after seven days, when you close it
              from your vault, or when the pieces are dealt again; what came back for it is deleted. Every step goes into your read log and is
              sealed with it, and a person with a vault reads their own steps in theirs.
            </p>
            <p>
              <strong>Limits.</strong> Any three of your five, acting together, can open your vault: choose people who would not, and who would
              check with you before they send a piece. Someone who had the old recovery slot and three pieces of the same deal could still open the
              vault key from them after a new deal, because the vault key itself does not change; a new deal makes the server&apos;s copy of the old
              slot and the old pieces go away. A code is as strong as where its holder keeps it.
            </p>
          </section>

          <section id="capsules" className="doc-section">
            <h2>Time capsules</h2>
            <p>
              Under <strong>Time capsules</strong> you seal a message and memories for later: for yourself or for people you choose, to open on a
              date, at an age or on an event you define. A capsule is encrypted in your browser like everything else in Sigil. What differs from
              one capsule to the next is what keeps it closed until then, and this section says exactly what that is for each way of opening.
            </p>
            <ol>
              <li>
                <strong>What goes in.</strong> A message of up to 20,000 characters and copies of up to forty memories, as they are when you seal.
                Changing or deleting a memory later does not change the capsule. On the outside you write one line, for example{" "}
                <em>For your eighteenth birthday</em>.
              </li>
              <li>
                <strong>Who it is for.</strong> Yourself, and up to eleven other people, each named by their vault code. Compare the fingerprint
                with them, as for sharing a folder. Everyone a capsule is for needs a Sigil vault on this node.
              </li>
              <li>
                <strong>Sealing.</strong> Your browser makes a 32-byte capsule key, encrypts the content with AES-256-GCM under a key derived from
                it (HKDF-SHA256), and writes each person a note sealed to their vault public key (X25519, HKDF-SHA256, XChaCha20-Poly1305): who it
                is from, the line on the outside and when it opens. Then it forgets the key. Your own vault keeps the outside of the capsule under
                your vault key and no capsule key, so a capsule to yourself is closed to you too.
              </li>
              <li>
                <strong>Locked.</strong> A person the capsule is for sees it under Time capsules at once, as locked: the outside, and the day or
                the event. The node hands out neither the content nor anything that opens it.
              </li>
              <li>
                <strong>Opening.</strong> When the capsule unlocks, the person opens it in their browser with their own vault key, reads the
                message and the memories, and a copy is kept in their vault under their own key. Their browser shows the node a value that only
                the capsule key gives (an HMAC-SHA256; the node holds its SHA-256 hash), and only then is the opening written to your read log.
              </li>
            </ol>
            <h3>What keeps each kind of capsule closed</h3>
            <ul>
              <li>
                <strong>On a date.</strong> The capsule key is sealed to each person&apos;s vault public key, and the node keeps that sealed box
                back until its own clock passes the date and time you set. That is the whole lock: the node&apos;s clock, and the node keeping the
                box back. The node cannot open the box, so it can never read the capsule. But whoever runs the node could hand the box to the
                person it is for before the date, and that person could then open it early. Nobody else could.
              </li>
              <li>
                <strong>At an age.</strong> You give a date of birth and an age, yours or another person&apos;s. Your browser works out the start
                of that birthday on your device&apos;s calendar (1 March for someone born on 29 February, in a year without one), and from there
                the capsule is locked to that day exactly like a date. The date of birth stays in your vault; the node sees only the day it comes
                to. Sigil does not check anyone&apos;s age or identity: the lock is the date you gave.
              </li>
              <li>
                <strong>When people confirm an event.</strong> You write what has to happen, for example <em>Mia has finished school</em>, and ask
                one to nine people by vault code, and say how many of them are needed. The capsule key is split between them with Shamir&apos;s
                secret sharing over GF(256) (the <code>shamir-secret-sharing</code> library the legacy plan and recovery use), and each piece is
                sealed to one of them with what to confirm and who the capsule is for. No box of the whole key exists anywhere. A person who
                confirms opens their piece in their browser and seals it again to each person the capsule is for; with enough pieces the capsule
                opens in that person&apos;s browser, and each piece is first checked against a SHA-256 commitment in their note, so one that was
                changed or made up on the way is left out. With fewer confirmations than you set, nobody can open the capsule, the node included.
                It relies on the people you ask: together they can open it whether or not the event happened, and a confirmation cannot be taken
                back. Sigil cannot see whether the event is true.
              </li>
              <li>
                <strong>When your legacy plan is released.</strong> The key is sealed to each person as for a date, and the node keeps the box
                back until your <a href="#legacy">legacy plan</a> is released: the whole period you chose without a sign of you, and then enough
                of the people in the plan combining their shares, shown to the node by a value only the legacy key gives. Once that happened the
                capsule stays open to the people it is for, even if you come back and seal the plan again. It relies on what the legacy plan
                relies on, the node&apos;s clock among them.
              </li>
            </ul>
            <p>
              <strong>Events Sigil does not offer.</strong> A capsule cannot wait for something outside Sigil that only a third party can report,
              such as a news event, a price or a fact on a chain. The node would have to take someone&apos;s word for it, and that someone is
              better named by you: ask people to confirm it.
            </p>
            <p>
              <strong>What the node holds.</strong> For each capsule: one encrypted envelope with the content, the outside under your vault key,
              a sealed note and, for the locks the node keeps, a sealed key box per person, a sealed piece per person who confirms, public keys,
              the kind of lock, the date, and times. It cannot open any of it. Sealing a capsule, each confirmation, the day coming and every
              opening go into your read log and are sealed with it.
            </p>
            <p>
              <strong>Limits.</strong> A sealed capsule cannot be changed or read again, only thrown away, and not once someone has opened it:
              what was in it is then theirs. If a person the capsule is for loses their vault, their copy is lost with it; a vault brought back
              through <a href="#recovery">recovery</a> keeps the same key and opens it. A capsule opens within a hundred years, and only while the
              node that holds it runs. Capsules are not part of a vault <a href="#storage">bundle</a> yet: they stay on the node where they
              were sealed and do not move with a vault to another node, and deleting your vault deletes the capsules you sealed. The times
              shown are the node&apos;s.
            </p>
          </section>

          <section id="instructions" className="doc-section">
            <h2>Last instructions</h2>
            <p>
              Under <strong>Last instructions</strong> you decide what happens to your vault once your <a href="#legacy">legacy plan</a> is
              released: what is deleted, what is kept and what is passed on. You write the set in your browser, your vault signs it, and the node
              carries it out on the day. This section says what the node does for each of the three, and where that ends.
            </p>
            <ol>
              <li>
                <strong>Deciding.</strong> For each folder, or a single memory in it, choose <em>Keep</em>, <em>Delete</em> or <em>Pass on</em>.
                A decision on a memory wins over the decision on its folder. Whatever you do not decide about is kept as it is. People you pass
                things on to are named by vault code, up to twelve; compare the fingerprint with them, as for sharing a folder.
              </li>
              <li>
                <strong>The preview.</strong> Before you sign, the tab shows what the set comes to against your vault as it is now: which folders
                go and with how many memories, what each person receives, and what stays. It also says when your legacy plan gives someone a
                folder that the set deletes, and when a folder can only be emptied and not destroyed.
              </li>
              <li>
                <strong>Signing.</strong> Your browser seals one hand-over per person to that person&apos;s vault public key (X25519, HKDF-SHA256,
                XChaCha20-Poly1305), writes the set as one text of folder ids, memory ids, what happens to each, the people&apos;s public keys and
                the SHA-256 hash of each hand-over, and signs that text with your vault&apos;s signing key (Ed25519). The node checks the
                signature against the signing key your vault registered and that every hand-over is the one the text names.
              </li>
              <li>
                <strong>Waiting.</strong> Nothing happens while you are around. You can change the set or take it back at any time; every change
                is signed again under a higher number, so an older signed set cannot be put back. The people you named are told nothing, not
                even that they are named.
              </li>
              <li>
                <strong>The day.</strong> The set is carried out once, in the same step that marks your legacy plan released: the whole period
                you chose without a sign of you, and then enough of the people in the plan combining their shares, shown to the node by a value
                only the legacy key gives. The node checks your signature again first. A set that does not carry it is not carried out in any
                part, and your read log says so.
              </li>
            </ol>
            <h3>What each decision does</h3>
            <ul>
              <li>
                <strong>Deleted.</strong> For a folder the node deletes the rows that hold the ciphertext of every memory in it, then the folder
                row with the folder key wrapped for you, every copy of that key it holds wrapped for an app or sealed for a vault you shared the
                folder with, and the earlier versions an agent&apos;s folder keeps. The database overwrites deleted content with zeros
                (SQLite <code>secure_delete</code>). After that neither your vault key nor a folder key someone still holds opens anything on
                the node, because there is nothing left to open. For a single memory the node deletes its ciphertext and its earlier versions;
                the folder and its key stay. If you chose to keep a memory inside a folder you delete, the folder is emptied of everything else
                and stays, because the kept memory needs its key. The last folder of a vault is emptied and stays too.
              </li>
              <li>
                <strong>Kept.</strong> Nothing is done to it. It stays sealed under your keys, exactly as it was.
              </li>
              <li>
                <strong>Passed on.</strong> A folder is passed on by its key: the person&apos;s hand-over holds the folder key, and after the
                day the node serves them that folder&apos;s ciphertext as it stands, so they also read what you added after signing, and not
                what the set deleted. A single memory is passed on as a copy made when you signed, up to forty per person; if you write the
                memory again later, the tab tells you to sign again. The node keeps each hand-over back until the day and cannot open it. On the
                day the person sees it under Last instructions, opens it in their browser with their own vault key, and keeps a copy under their
                own key. Their browser shows the node a value from inside the box whose hash you signed, and only then is the opening written
                to your read log.
              </li>
            </ul>
            <p>
              <strong>What the node holds.</strong> The signed text, which it has to read to carry it out: ids, the three kinds of decision,
              public keys and hashes. The sealed hand-overs. The set with the names of folders, memories and people, under your vault key. It
              holds no folder key, no copy of a memory and no name in readable form. Writing the set, every change, taking it back, and on the day
              every deletion, every hand-over, every opening and every reading of a passed folder go into your read log and are sealed with it.
            </p>
            <p>
              <strong>Limits.</strong> Deleting cannot be undone, also if you come back afterwards. It reaches the node&apos;s database and
              nothing else: a <a href="#storage">backup or bundle</a> made before the day still holds the ciphertext under your vault key, a{" "}
              <a href="#capsules">time capsule</a> keeps the copies sealed into it, a shared space keeps what was written there, and whatever
              another vault, an app or a device already read or copied stays with them. The node carries the set out, so it relies on the node:
              one that did not run would do nothing, and whoever runs the node could hand a person their box before the day. They could then
              read a single memory passed on to them early, and a folder with the node&apos;s help. Nobody else could, and the node itself can
              never read either. The release relies on what the legacy plan relies on, the node&apos;s clock among them. A memory you keep
              cannot sit in a folder you pass on, because the folder key opens everything in it; the tab refuses that, and if you move one
              there later the node holds it back, which is the node&apos;s word and not a lock. If you come back and clear a set that was
              carried out, the people stop reading the folders passed on, and copies they already opened stay with them. Like time capsules,
              the set is not part of a vault bundle yet and does not move with a vault to another node. Everyone something is passed on to
              needs a Sigil vault on this node.
            </p>
          </section>

          <section id="devices" className="doc-section">
            <h2>Phone and devices</h2>
            <p>
              Sigil installs as an app on a phone or a computer: in Safari use Share, Add to Home Screen; in Chrome use Install. The app shell
              works offline. Installed on Android, Sigil also appears in the share sheet; Safari on iPhone does not offer that to web apps, so there the capture screen is the way in.
            </p>
            <h3>Add a device by QR code</h3>
            <ol>
              <li>On the new device, open the vault and choose <strong>Add this device</strong>. It makes a one-time key pair and shows a QR code and a ten-character code made from the public key.</li>
              <li>
                On a device where your vault is open, go to <strong>Devices</strong> and scan the code, scan it with the phone&apos;s camera app, or type
                it. The vault checks that the key the server returns is the one the code was made from, and both screens show the same fingerprint.
              </li>
              <li>
                <strong>It matches: send my vault</strong> makes a key slot for the new device (a device secret from which its sign-in token and the key
                that wraps your vault key are derived) and seals the vault key and that secret to the one-time key. The relay keeps the sealed box
                for at most ten minutes and hands it out once.
              </li>
              <li>The new device opens the box, signs in with its own key slot and keeps its device key in the browser as a key the page can use but never read out.</li>
            </ol>
            <p>
              <strong>Revoke</strong> deletes the device&apos;s key slot and ends every session it opened at once; the next time it reaches Sigil it
              forgets its device key and its offline copy. What it already showed cannot be taken back.
            </p>
            <h3>Quick capture</h3>
            <p>
              Share text, a link or a photo to Sigil from any app, or open <Link href="/capture">/capture</Link>. It is sealed on the phone to your
              vault&apos;s public key (checked against the key the device saw when the vault was last open) and waits in your inbox. The vault does not
              have to be unlocked. Photos are made smaller on the device and kept inside the memory&apos;s encrypted body. Offline, the capture is
              sealed and waits on the device until there is a connection.
            </p>
            <h3>Offline copy</h3>
            <p>
              Under Devices you can keep an encrypted copy of the vault on a device: the server&apos;s answer as it came (ciphertext) and the locked
              vault key for the way you signed in there. Without a network the vault offers to open that copy with the same passkey, wallet, phrase
              or device key. What you add, change or delete there waits on the device, as described under{" "}
              <a href="#direct-sync">direct sync</a>.
            </p>
          </section>

          <section id="direct-sync" className="doc-section">
            <h2>Direct sync between devices</h2>
            <p>
              Devices of the same vault that are open at the same time on the same network exchange changes directly with each other, over a
              WebRTC data channel between the two browsers. Sigil only introduces them. On this path the memories do not pass through Sigil. It is
              on by default, and <strong>Devices</strong> has a switch for each device.
            </p>
            <p>
              It works on the same network. No server of anyone else takes part (no STUN and no TURN server), so a connection names only the two
              devices&apos; own addresses. On different networks, on a network that keeps devices apart (many guest and office networks do), or with a VPN that sends everything
              through its tunnel, no direct connection comes about. An
              attempt that has not connected twelve seconds after the two were introduced is given up without a word, it is tried again later, and
              meanwhile changes go through Sigil as they always did. Some browsers hide a device&apos;s local address behind a name that only the same network resolves; when the other device
              cannot resolve it, the same applies.
            </p>
            <h3>How two devices are introduced</h3>
            <ol>
              <li>
                Each browser that opens your vault makes an Ed25519 signing key for direct sync and keeps it in the browser, sealed with your vault
                key. It puts its public key and a name on the vault&apos;s device list at Sigil, sealed with your vault key. Your other devices only
                accept an entry your vault key opens, so Sigil cannot add a device of its own.
              </li>
              <li>
                While it is on, a device asks Sigil every few seconds which other devices of the vault are open. Of two devices, one makes an
                introduction: the connection&apos;s description with the fingerprint of its certificate, sealed with a key made from your vault key
                and signed with its device key. Sigil keeps it for at most two minutes, hands it to the device it is for, and cannot read or change
                it.
              </li>
              <li>
                The other device checks the seal, the signature, that the sender is on the list and not removed, and that the introduction is for
                it. It answers the same way, naming the introduction it answers.
              </li>
              <li>
                When the channel opens, each side checks that the certificate of the connection is the one the introduction named, and signs both
                introductions once more over the channel. Nothing else is read before that.
              </li>
            </ol>
            <h3>Connect by code</h3>
            <p>
              When Sigil cannot be reached, open <strong>Devices</strong>, <strong>Connect by code</strong>. One device shows a code, as a QR code
              and as text. The other reads it (scan it, open it with the camera app, or paste the text) and shows its answer, which the first
              device reads the same way. The codes are the same sealed and signed introductions, good for two minutes, and nothing leaves the two
              devices. Both must have reached Sigil once since direct sync was turned on, so that each has the other on its list, and they still
              need the same network. Reading a code with the camera inside the page needs a browser with a barcode reader built in; everywhere
              else, paste the text.
            </p>
            <h3>Changes made offline</h3>
            <p>
              You can add, change and delete memories while Sigil cannot be reached, in an open vault or in the offline copy. Each change is kept
              on the device, sealed with your vault key, sent to every connected device at once, and handed to Sigil by whichever device reaches it
              first. Handing over names the version it replaces: Sigil writes it only if that is still the version it holds, so the same change
              from two devices is written once, and a memory you deleted is not brought back by a device that was away.{" "}
              <strong>Devices</strong> lists what waits, and the top line of the vault shows it.
            </p>
            <h3>When two devices changed the same memory</h3>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>What happened</th>
                    <th>What you see</th>
                    <th>What is kept</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>One device changed a memory after it had received the other&apos;s change</td>
                    <td>The newer change, whatever the two clocks say</td>
                    <td>Nothing to keep: it was built on the other</td>
                  </tr>
                  <tr>
                    <td>Both changed the text, each without the other&apos;s change</td>
                    <td>The change with the later clock</td>
                    <td>The other, as a version on the memory</td>
                  </tr>
                  <tr>
                    <td>One changed it, one deleted it</td>
                    <td>The change stays</td>
                    <td>Nothing is lost: the deletion did not happen</td>
                  </tr>
                  <tr>
                    <td>Both deleted it</td>
                    <td>It is deleted</td>
                    <td>Nothing</td>
                  </tr>
                  <tr>
                    <td>One moved it to another folder, one changed its text</td>
                    <td>The changed text, in the folder it was moved to</td>
                    <td>The other, as a version</td>
                  </tr>
                  <tr>
                    <td>Both moved it</td>
                    <td>The folder of the later clock</td>
                    <td>Nothing: the text is the same</td>
                  </tr>
                  <tr>
                    <td>Both saved the same text in the same folder</td>
                    <td>That text</td>
                    <td>Nothing</td>
                  </tr>
                  <tr>
                    <td>A version the device has already seen arrives again</td>
                    <td>No change: it is not taken as new</td>
                    <td>Nothing</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              A kept version shows on the memory as <strong>Other version kept</strong>. Open the memory to read it, use it in place of the one
              shown, or discard it. Up to twenty are kept per memory, on the device and at Sigil as ciphertext, until you decide. Clocks are only
              used to pick between two changes made apart. A device hands the clock of a change to Sigil with it, so two devices that never meet
              directly are held to the same rule; for a memory written any other way (an app, an agent, an import) the time Sigil wrote it counts. A device whose clock runs ahead is followed at most five minutes ahead of the receiving
              device&apos;s own clock, and equal clocks are settled by the device ids, so every device picks the same one. If a memory changes on
              another device while you have it open and are writing, the editor says so before you save.
            </p>
            <h3>Limits</h3>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>What</th>
                    <th>Limit</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>An introduction</td>
                    <td>12 KB, kept two minutes, forty waiting per vault</td>
                  </tr>
                  <tr>
                    <td>Opening a connection</td>
                    <td>Twelve seconds to connect, ten more for both sides to sign</td>
                  </tr>
                  <tr>
                    <td>One message on the channel</td>
                    <td>60 KB; a larger memory is sent in parts, up to the size Sigil takes for one memory</td>
                  </tr>
                  <tr>
                    <td>From one device</td>
                    <td>600 changes and 6,000 messages a minute; a silent connection is closed after 75 seconds</td>
                  </tr>
                  <tr>
                    <td>Waiting on one device</td>
                    <td>2,000 changes or 64 MB; past that, saving goes through Sigil only</td>
                  </tr>
                  <tr>
                    <td>Devices on the list, and connections at once</td>
                    <td>Twenty devices, eight connections</td>
                  </tr>
                  <tr>
                    <td>A device that breaks a rule</td>
                    <td>Dropped; after three times, left alone for ten minutes</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <h3>Removing a device</h3>
            <p>
              <strong>Remove</strong> in the list takes a device off it. Sigil refuses its introductions from then on, the device that removed it
              drops the connection at once, and your other devices drop it when they next ask Sigil or when a device that knows tells them. A
              removal heard from another device holds until Sigil confirms it. Revoking a paired device, or removing the passkey a device signed in
              with, takes it off the list as well.
            </p>
            <p>
              What a removed device can still do: it keeps the vault key it had and every memory it had received. If it stayed offline, it does
              not know it was removed, and a device of yours that has not heard either would still exchange with it, by code or on the same
              network, until one of them reaches Sigil or a device that knows. Taking a device off this list does not sign it out: revoke it, or
              remove its passkey, to end its sessions. What it already holds cannot be taken back. Sigil is relied on to pass removals on: a node that held one back would leave your
              devices exchanging with the removed one for as long.
            </p>
            <h3>What does not travel this way</h3>
            <ul>
              <li>Suggestions from apps and the inbox, shares, settings and everything else that is not one of your own memories. They go through Sigil as before, and the checks on them are unchanged.</li>
              <li>Folders. A folder is made, renamed or shared through Sigil only, and a change for a folder a device has not seen from Sigil is held until it has, so another device cannot make a folder appear.</li>
              <li>Imports and any batch of more than fifty memories.</li>
              <li>A private window keeps nothing a page stores, so nothing can wait there; the vault says so and works through Sigil.</li>
              <li>With no network at all, a device opens the vault only if it keeps the offline copy.</li>
              <li>If a folder got a new key while a change for it waited, that change can no longer be opened. It is listed for you to discard.</li>
              <li>Kept versions are not part of an export, a backup or a move to another node.</li>
            </ul>
            <p>
              Your read log gets a line when a device turns direct sync on and when one is removed. Reads by your own devices were never lines in
              the log, and an exchange between two of them is not one either.
            </p>
            <h3>Routes</h3>
            <p>The vault&apos;s own routes for this, all with the session cookie. Everything sent and returned is ciphertext or a sealed note.</p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Request</th>
                    <th>What it does</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <code>GET /api/direct</code>
                    </td>
                    <td>The device list: ids, public keys, sealed names, removals</td>
                  </tr>
                  <tr>
                    <td>
                      <code>PUT</code>, <code>DELETE /api/direct/devices/&lt;id&gt;</code>
                    </td>
                    <td>Puts a device on the list, or removes it for good</td>
                  </tr>
                  <tr>
                    <td>
                      <code>POST /api/direct/poll</code>
                    </td>
                    <td>Which devices are open now, and the introductions waiting for this one, each handed out once</td>
                  </tr>
                  <tr>
                    <td>
                      <code>POST /api/direct/intros</code>
                    </td>
                    <td>Leaves a sealed introduction for another device of the same vault</td>
                  </tr>
                  <tr>
                    <td>
                      <code>POST /api/direct/flush</code>
                    </td>
                    <td>Hands changes over, each with the version it replaces; answers per memory with written, already there, conflict, gone or refused</td>
                  </tr>
                  <tr>
                    <td>
                      <code>POST /api/direct/versions</code>
                    </td>
                    <td>The fingerprints of the versions Sigil holds for some memories</td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /api/direct/kept</code>, <code>DELETE /api/direct/kept/&lt;fingerprint&gt;</code>
                    </td>
                    <td>The versions that did not win, as ciphertext, and discarding one</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section id="agents" className="doc-section">
            <h2>Agent vaults</h2>
            <p>
              Under <strong>Agents</strong> you give an AI agent a memory of its own: its own folder, which only it and you write, other folders it may
              read or also write, and a switch for each tool. Its key is an ordinary app key, so it runs through the same connector; the connector sees
              that the key belongs to an agent and adds these tools:
            </p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>What it does</th>
                    <th>In your log</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <code>remember</code>
                    </td>
                    <td>Writes a memory to its own folder, or a folder or team space it may write, encrypted on your machine</td>
                    <td>Remembered, with the memory</td>
                  </tr>
                  <tr>
                    <td>
                      <code>recall</code>
                    </td>
                    <td>Searches what it may read, by meaning and words on your machine, and returns the best matches in full</td>
                    <td>The index and each memory read</td>
                  </tr>
                  <tr>
                    <td>
                      <code>forget</code>
                    </td>
                    <td>Deletes memories, only where it may write; a version of its own folder pinned earlier keeps them. Off until you turn it on</td>
                    <td>Forgot, with the memory id</td>
                  </tr>
                  <tr>
                    <td>
                      <code>leave_handoff</code>
                    </td>
                    <td>Leaves an encrypted note for its next session, or for the agents in a team space</td>
                    <td>Left a handoff note</td>
                  </tr>
                  <tr>
                    <td>
                      <code>pick_up_handoffs</code>
                    </td>
                    <td>Returns the notes waiting for it and marks them picked up</td>
                    <td>Picked up a handoff note</td>
                  </tr>
                  <tr>
                    <td>
                      <code>pin_memory</code>
                    </td>
                    <td>Pins its own folder exactly as it is now and returns a pointer to keep</td>
                    <td>Nothing is read</td>
                  </tr>
                  <tr>
                    <td>
                      <code>restore_memory</code>
                    </td>
                    <td>Brings its own folder back exactly as it was at a pinned version, checked against the pointer&apos;s fingerprint</td>
                    <td>Read, with the number of memories</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              The server enforces each switch and each folder&apos;s read or write mode on every call. Notes for the next session are encrypted with a
              key derived from the agent&apos;s secret; you hold that secret under your vault key, so you can read them under Agents. An agent you add
              to an <a href="#organisations">organisation</a> gets seven more tools for its folders, its budget and tasks from other agents.
            </p>
            <h3 id="pinned-versions">Pinned versions</h3>
            <p>
              Every change to an agent&apos;s own folder (a memory remembered, changed or forgotten) gives the folder its next version number, and the
              folder exactly as it was at any version can be brought back, even after the agent writes more. This is for agent frameworks that keep
              checkpoints of an agent&apos;s state: put a Sigil pointer in the checkpoint, and a restore of that state gets the exact memory that belonged
              to it.
            </p>
            <ul>
              <li>
                <strong>The pointer.</strong> <code>pin_memory</code> (or <code>POST /api/connector/v1/pins</code> with the agent key) returns{" "}
                <code>{"{ node, vault, folder, version, hash }"}</code> and the same as one string:{" "}
                <code>sigil://sigilvault.fun/&lt;folder&gt;@&lt;version&gt;#sha256:&lt;64 hex&gt;</code>. <code>vault</code> is the vault&apos;s
                public fingerprint.
              </li>
              <li>
                <strong>The fingerprint.</strong> <code>hash</code> is sha256 over the folder&apos;s encrypted memories at that version: for each memory in
                id order, <code>id:sha256(head + &quot;\n&quot; + body)</code>, joined with newlines. It is computed over ciphertext, so the server can
                give it without reading anything, and the agent&apos;s machine computes it again over what arrives.
              </li>
              <li>
                <strong>The restore.</strong> <code>restore_memory</code> with a version or a whole pointer (or{" "}
                <code>GET /api/connector/v1/version/&lt;version&gt;</code>) returns the folder at that version. The connector checks the fingerprint
                before it opens anything and refuses a version that does not match the pointer. <code>GET /api/connector/v1/version</code> gives the
                version and fingerprint now.
              </li>
              <li>
                <strong>What is kept.</strong> Only agents&apos; own folders are versioned, as ciphertext like everything else. Removing the agent, or
                deleting the vault, deletes every version with it. Each restore is in your read log.
              </li>
            </ul>
            <h3>Setting it up</h3>
            <p>Make the agent in your vault, copy its key once, and add the connector to the client with it.</p>
            <p>
              <strong>Claude Code</strong>, for every project of your user:
            </p>
            <CodeBlock code={claudeCodeCommand(KEY)} label="Terminal" />
            <p>
              <strong>Cursor</strong>, in <code>~/.cursor/mcp.json</code> or <code>.cursor/mcp.json</code> in one project:
            </p>
            <CodeBlock code={mcpConfig(KEY)} label="mcp.json" language="json" />
            <p>
              <strong>VS Code</strong>, in <code>.vscode/mcp.json</code>:
            </p>
            <CodeBlock code={vscodeConfig(KEY)} label=".vscode/mcp.json" language="json" />
            <p>
              <strong>Claude Desktop</strong> takes the same JSON as Cursor, in the file named <Link href="#claude-desktop">above</Link>. Any other MCP
              client that starts a server over stdio uses the command and environment shown under <Link href="#other-clients">other clients</Link>.
            </p>
            <p>
              Agents are told to call <code>pick_up_handoffs</code> at the start of a session and <code>leave_handoff</code> before they stop. The
              connector routes they use: <code>GET /api/connector/v1/agent</code>, <code>POST /api/connector/v1/remember</code>,{" "}
              <code>POST /api/connector/v1/forget</code>, <code>GET</code> and <code>POST /api/connector/v1/handoffs</code>,{" "}
              <code>POST /api/connector/v1/handoffs/picked</code>, <code>GET /api/connector/v1/spaces</code> and{" "}
              <code>POST /api/connector/v1/spaces/&lt;id&gt;/memories</code> and <code>/forget</code>. Each is in the{" "}
              <Link href="/docs/api">API reference</Link>.
            </p>
          </section>

          <section id="live" className="doc-section">
            <h2>Live memory</h2>
            <p>
              An agent does not have to come and ask whether something is new. You write a rule under <strong>Agents</strong>, <strong>Live memory</strong>: when this
              changes, wake this agent, with what it should do. When it happens, the node tells the agent, and the agent reads what changed through the same calls as
              always, so folders, protected folders, budgets, pauses and the read log apply unchanged.
            </p>
            <h3 id="live-rules">Rules</h3>
            <ul>
              <li>
                <strong>What it waits for.</strong> A folder the agent may read, a team space it is in, a folder of an <a href="#organisations">organisation</a> its role
                opens, tasks handed to it there, or another of your agents finishing a run. For a folder you choose between new memories, edits and deletions.
              </li>
              <li>
                <strong>What it should do.</strong> Your instruction and the name of the rule are encrypted with a key made from that agent&apos;s own secret. You and that
                agent can read them; the node cannot. The text is bound to the rest of the rule, so a rule the node changed does not open and the agent does not act on
                it.
              </li>
              <li>
                <strong>What it may write.</strong> The folders you tick, out of those it may write already. The node refuses any other write by that agent until the run
                ends. With nothing ticked it only reads.
              </li>
              <li>
                <strong>How often.</strong> Changes are gathered until nothing has moved for ten seconds, or as long as you choose, and are one wake. A rule wakes its agent
                at most 20 times a day unless you choose another number, up to 500. What comes after that waits until 00:00 UTC.
              </li>
            </ul>
            <p>Only you make, change or widen a rule, signed in to your vault. No app key can.</p>
            <h3 id="live-chains">Chains</h3>
            <p>
              What a woken agent writes can wake the next one. The node counts the chain: everything an agent writes during a run, and for ten minutes after it, belongs to
              the wake that caused it. An agent is not woken by its own writing, one rule wakes its agent once in a chain, and a chain ends after six wakes in a row. When a
              chain is stopped, your read log says which agent was not woken and why.
            </p>
            <h3 id="live-run">Waiting for wakes on your machine</h3>
            <p>
              <code>sigil-connector live</code> (from 0.12.0) keeps running and starts a program of yours for each wake. Everything after <code>--</code> is the program and
              its arguments, exactly as you wrote them:
            </p>
            <CodeBlock code={liveCommand(KEY)} label="Terminal" />
            <ul>
              <li>
                The program gets one text on its standard input: your instruction first, then what changed, then the memories, each quoted as data between lines with a code
                that is new every time. With <code>--file</code> it gets a file only you can read instead, whose path is in <code>SIGIL_WAKE_FILE</code>.
              </li>
              <li>
                What it runs comes from that command line, or from a file you name with <code>--config</code>, and from nowhere else. No shell is started, and nothing from the
                vault is ever in the program&apos;s arguments or its environment.
              </li>
              <li>
                One run at a time, ten minutes at most, or as many seconds as you give with <code>--timeout</code> (up to 3,600). Then the program and what it started are
                stopped. Pausing or revoking the agent stops it too.
              </li>
              <li>
                <code>--save &quot;Folder&quot;</code> keeps what the program prints as a memory in that folder, if the rule allows it. The program does not get the agent key
                unless you add <code>--with-key</code>.
              </li>
            </ul>
            <p>
              An MCP client that is open can wait by itself with <code>wait_for_work</code> and say how it went with <code>finish_work</code>.
            </p>
            <p>
              A memory can hold text from anyone: a mail, a page, another agent. The quoting tells your model what is data. It does not make a model immune to it, so let a rule
              write only where a mistake can be undone.
            </p>
            <h3 id="live-apps">In your own app</h3>
            <p>
              With the SDK (<code>sigil-memory</code>, from 0.7.0) an app hears of changes in its own folder and the folders the person gave it. It needs their yes: ask with{" "}
              <code>live: true</code> in <a href="#sign-in-with-sigil">Sign in with Sigil</a>, or they turn on <strong>Tell it when something changes</strong> under Permissions.
            </p>
            <CodeBlock
              code={`const memory = new SigilClient({ vault: "${site.url}", appKey: process.env.SIGIL_APP_KEY });

memory.on("change", async (e) => {
  // e.kind is "created", "changed", "deleted" or "handoff"
  const m = await e.read();          // an ordinary read, in the person's read log
  if (m) console.log(m.title);
});
memory.on("resync", () => listAgain());   // away too long: some changes are gone`}
              label="app.mjs"
              language="js"
            />
            <h3 id="live-kept">What is kept, and for how long</h3>
            <ul>
              <li>
                An event holds the kind of change, the ids of the folder and the memory, the time of the version and a number that grows by one. Never a title or a text. It
                says nothing about a folder the app cannot read, and each app&apos;s events are numbered on their own, so the numbers do not show that there are others.
              </li>
              <li>
                Each subscriber has a place of its own on the node, moved on when it acknowledges. After a break, a restart of your program or of the node, it gets what it
                missed, in order. After a crash the last event may come twice, with the same id.
              </li>
              <li>
                Events are kept for seven days and up to 5,000 for each app. A subscriber that falls further behind is told <code>resync</code> and lists again. Up to 100 wakes
                wait for an agent, for seven days.
              </li>
              <li>Being told of changes, each wake, how it ended and each stopped chain are lines in your read log, sealed with the hour.</li>
              <li>Pausing or revoking an app closes its connections at once and empties what waited for it.</li>
            </ul>
            <h3 id="live-limits">Where it ends</h3>
            <ul>
              <li>The agent wakes only where its connector or your app is running. Sigil runs no agent and calls no model for it.</li>
              <li>
                The node is relied on to pass changes on, to count and to enforce what a run may write. It can hold a wake back, or give an agent an older version of a rule you wrote.
                It cannot write a rule or read one. It learns which folder a rule waits for and which agent it wakes.
              </li>
              <li>
                What a rule lets an agent write holds until the run ends. After that the agent has its own rights again, so give it no more than you would at any other time. If you
                use the same agent key by hand during a run, those writes count as the run&apos;s.
              </li>
              <li>Protected folders wake no one. Deleting a whole folder is not an event for the memories in it.</li>
              <li>In an organisation, a rule belongs to the vault the agent belongs to. An admin can pause that agent there but cannot write rules for it.</li>
              <li>A vault keeps up to 50 rules. Rules are not part of a bundle or a move to another node and are written again there.</li>
              <li>Two apps that react to each other&apos;s writes through <code>on(&quot;change&quot;)</code> are not a chain the node counts. Only the hourly write limits end that.</li>
            </ul>
          </section>

          <section id="spaces" className="doc-section">
            <h2>Team spaces</h2>
            <p>
              A team space is one shared memory that several vaults and agents read and write. Make one under Agents, then add people by vault code and
              your agents by name, each with a role: <strong>reads</strong>, <strong>reads and writes</strong>, or <strong>admin</strong> (who also adds
              and removes members). A member who may write can add their own agents.
            </p>
            <ul>
              <li>The space has its own key. Every member, you included, receives it sealed to their own public key: a vault&apos;s box key, or the key an agent derives from its secret.</li>
              <li>
                Each member entry carries a tag made with the space key over its id, kind, key and role. The server cannot make one, so a member it
                slipped in shows as not added by a key holder, and nothing is sealed until an admin removes it.
              </li>
              <li>Removing a member gives the space a new key on an admin&apos;s device: every memory encrypted again, the key and names sealed again for each member who stays. The agents of a removed vault go with it.</li>
              <li>Agents in a space recall what is in it, remember into it, and leave handoff notes for the other agents there.</li>
            </ul>
          </section>

          <section id="organisations" className="doc-section">
            <h2>Organisations</h2>
            <p>
              An organisation is one memory for a company. People and agents join it with a role, every folder says what each role may do in it,
              and every time the node serves a folder&apos;s titles or a memory to anyone, that read is written to the organisation&apos;s own read
              log and sealed with the hour. It is under <strong>Organisations</strong> in the vault. This section says how it is built and where it
              ends.
            </p>
            <h3>Roles</h3>
            <ul>
              <li>
                <strong>Owner.</strong> The vault that made the organisation. Does everything an admin does, and alone names or unnames an admin,
                removes an admin and deletes the organisation.
              </li>
              <li>
                <strong>Admin.</strong> Invites and removes people, makes and deletes folders, sets each folder&apos;s rule, and reads and writes
                every folder.
              </li>
              <li>
                <strong>Member.</strong> Reads or writes a folder as that folder allows members to.
              </li>
              <li>
                <strong>Read-only.</strong> Reads a folder if the folder allows read-only members to. Never writes.
              </li>
              <li>
                <strong>Agent.</strong> An <a href="#agents">agent</a> of one member&apos;s vault, added by that member. It does what the folder
                allows agents to, and never more than the vault it belongs to: the agent of a read-only member reads at most.
              </li>
            </ul>
            <p>
              People are invited by <a href="#sharing">vault code</a>; compare the fingerprint with them first. Nothing of the organisation is
              served to an invited person until they accept. Each folder carries a rule with three settings, for members, read-only members and
              agents: read and write, read, or no access. A member is shown only the folders their role opens.
            </p>
            <h3>Keys</h3>
            <ol>
              <li>
                <strong>The organisation key.</strong> 32 random bytes made in the owner&apos;s browser. It encrypts the organisation&apos;s name
                and the names of its members (AES-256-GCM), and is sealed to every member&apos;s public key (X25519, HKDF-SHA256,
                XChaCha20-Poly1305): a vault&apos;s box key for a person, the key an agent derives from its secret for an agent.
              </li>
              <li>
                <strong>A key per folder.</strong> 32 random bytes made in the browser of whoever makes the folder. It encrypts the folder&apos;s
                name and every memory in it. It is sealed to each member whose role may read the folder and to nobody else, and the node keeps
                that exact: it holds a sealed folder key for a member if and only if the rule gives that member&apos;s role the folder.
              </li>
              <li>
                <strong>Tags.</strong> Every member entry carries an HMAC-SHA256 tag under a key derived from the organisation key, over the
                member&apos;s id, kind, public key, role and, for an agent, the vault it belongs to. Every folder rule carries one too. The node
                cannot make them. A browser checks all of them before it seals a key to anyone, so a member the node slipped in, a role it
                raised or a rule it widened stops everything until the owner or an admin clears it.
              </li>
            </ol>
            <p>The node holds sealed boxes, ciphertext, public keys, roles and rules. It holds no key and reads no name, title or memory.</p>
            <h3>Every read is sealed</h3>
            <p>
              Opening your vault brings the shape of your organisations and the keys sealed to you: no title and no memory. Listing a folder and
              opening a memory are requests of their own, and the node writes a line to the organisation&apos;s read log before it answers each
              one: the member, whether it is a person or an agent, the folder, the memory for an opening, the number of titles for a listing,
              and the time. Invitations, role changes, rule changes, writes, deletions and new keys get a line too, marked as changes. A request
              the node refuses serves nothing. One refused because a budget was used up or an agent was paused gets a line too, marked as
              refused.
            </p>
            <p>
              Each line has a leaf: the SHA-256 of the line with a random 32-byte salt. At the end of the hour the leaves go into the same
              Merkle tree as every vault&apos;s own read log, the root is the hour&apos;s seal, and it is anchored with the
              rest. Under <strong>Who read what</strong> the owner and admins see every line and narrow it to one member, agent or fleet; everyone else
              sees the lines of their own reads and of their own agents. <em>Verify</em> on a sealed line counts its leaf again in your browser
              from the line itself and follows the proof to the hour&apos;s root. A line the node changed afterwards no longer gives the sealed
              leaf. What an agent reads is also written to its owner&apos;s own read log.
            </p>
            <h3>Removing someone</h3>
            <p>
              A key that was handed out cannot be taken back, so a removal replaces keys. The owner&apos;s or admin&apos;s browser fetches every
              folder the member could read (a line in the log says so), makes a new key for each, encrypts every memory again, seals the new
              keys to those who stay, and makes the organisation key again with every name and tag under it. The agents of a removed vault go
              with it. The node works out for itself which folders the member held and accepts the removal only whole: if one folder comes
              without its new key or one memory is missing, nothing changes. A lower role, or a narrower rule, that takes a folder away from
              someone gives that folder a new key in the same way; a change that only gives a folder to more people seals its key to them and
              replaces nothing.
            </p>
            <p>
              A member can also leave on their own, or take their own agent out. The node stops serving them at once and marks the folders they
              could read; the owner and admins see that and give those folders new keys with one button. Removed members stay named in the read
              log.
            </p>
            <h3>Agents</h3>
            <p>
              An agent reaches an organisation with its app key, like the rest of its vault: <code>GET /api/connector/v1/orgs</code> for the
              organisations it is in with the keys sealed to it, <code>GET /api/connector/v1/orgs/&lt;id&gt;/folders/&lt;id&gt;/index</code> for a
              folder&apos;s titles, <code>POST .../read</code> with <code>{"{ ids }"}</code> for memories, and{" "}
              <code>POST .../memories</code> and <code>/forget</code> where it may write. Its vault&apos;s tool rules apply: recall for reading,
              remember for writing, forget for deleting, handoff for tasks. Everything it gets is ciphertext, opened on the machine that holds the
              app key.
            </p>
            <p>
              With an agent key the <a href="#agents">connector</a> (from 0.11.0) does this for the agent, with seven tools:{" "}
              <code>list_organisations</code>, <code>search_organisation</code>, <code>read_organisation_memory</code>,{" "}
              <code>write_organisation_memory</code>, <code>hand_off_task</code>, <code>check_handoffs</code> and <code>answer_handoff</code>.
              In your own code, <code>SigilAgent</code> in the SDK (<code>sigil-memory</code>, from 0.6.0) has the same.
            </p>
            <h3>Fleets</h3>
            <p>
              Under <strong>Fleets</strong> the owner or an admin groups agents and names the folders they share. An agent is in one fleet at a
              time. In a fleet it opens the fleet&apos;s folders and nothing else of the organisation, and still never more than each folder&apos;s
              rule and the vault it belongs to allow, so a fleet can only narrow what an agent reads. Making or changing a fleet is signed off
              the same way as a change of people: your browser puts a tag over all fleets with the organisation key, a folder an agent loses gets
              a new key, and the node takes all of it or nothing. A browser that finds a fleet the tag does not cover seals no key until the
              owner or an admin clears it. A member cannot take their own agent out while it is in a fleet, but can pause it at once.
            </p>
            <h3>Budgets</h3>
            <p>
              A budget is a number of reads and a number of writes per day, counted from midnight UTC. One read is a folder&apos;s titles listed, or
              one memory opened in full. One write is a memory added, changed or deleted, or a task handed over. The owner and admins set one for
              every agent, one of its own for a single agent, and one for a fleet together. The node checks the agent&apos;s and the
              fleet&apos;s in the same database transaction that serves or writes, before anything is returned. Transactions run one at a time, so
              requests sent at the same moment cannot share the last read. A request that would pass either budget is refused whole and written to
              the read log. The count belongs to the agent&apos;s key, so taking the agent out and adding it again does not start its day again.
            </p>
            <p>
              A <strong>pause</strong> stops one agent or a whole fleet from its next request. The owner, an admin and the member an agent belongs
              to can each pause it; a member can lift only their own pause. What an agent already had on its machine stays there.
            </p>
            <h3>Handoffs</h3>
            <ol>
              <li>
                <strong>Sealed.</strong> The task is sealed to the receiving agent&apos;s public key on the sending agent&apos;s machine (X25519,
                HKDF-SHA256, XChaCha20-Poly1305). The node cannot read it.
              </li>
              <li>
                <strong>Signed.</strong> The sending agent signs the ids: the organisation, both agents, the memories that go with the task, the
                time and the hash of the sealed task (Ed25519, a key derived from the agent&apos;s secret). Inside the box a second tag, made with a
                key only the two agents share, vouches for that signing key, so a task the node made up is not shown to the agent.
              </li>
              <li>
                <strong>Never wider.</strong> A handoff names memories and carries none, and no key. The node refuses it if either agent may not
                read one of them or if the two are not in the same fleet. The receiver opens the memories with its own role and its own budget.
              </li>
              <li>
                <strong>Answered once.</strong> The receiver accepts or declines. Sending, receiving and the answer are lines in the read log. The
                owner and admins see who handed what to whom, not the text of the task.
              </li>
            </ol>
            <h3>Requests about a person</h3>
            <p>
              When someone asks what the organisation holds about them, or asks to have it deleted, the owner or an admin opens a request
              under <strong>Data requests</strong> with the person&apos;s name and any other name, address or number to look for. The name is sealed
              to the owner and the admins; the node never sees it.
            </p>
            <ol>
              <li>
                <strong>Search.</strong> The browser fetches each folder whole, one line in the read log per folder, opens it and looks for the
                names in every title, tag and text. What names the person and what only may name them are shown apart, with the words that matched.
                A folder that could not be opened is listed as not searched.
              </li>
              <li>
                <strong>Choose.</strong> You read what was found and tick what belongs to the request. Nothing is ticked for you.
              </li>
              <li>
                <strong>Answer.</strong> To see, your browser makes a file with the chosen memories for you to hand over. To delete, the node
                removes every chosen memory from its database and from the copies it makes each night, with the text of handed over tasks that
                named them. If one part fails, or one memory changed since you read it, nothing is deleted and no receipt is made.
              </li>
            </ol>
            <p>
              <strong>The receipt.</strong> Your vault signs one text with its signing key (Ed25519): the request, the folders searched and not
              searched, how many memories were found and chosen, and the hash of the list. The node checks every number in it that it can count
              itself, carries it out once and writes its hash to the read log, which is sealed with the hour. The receipt file adds the names of the
              organisation, the person and the folders, and holds no memory. Once its hour is sealed, the person opens it on{" "}
              <Link href="/verify#proof">the verify page</Link>, with no account: their browser checks the signature, the line in the log and the
              seal of its hour, and for a file, that it is the one the receipt speaks of.
            </p>
            <p>
              <strong>Limits of fleets.</strong> The node enforces budgets and pauses and writes the lines, so it is relied on for them. A budget
              cannot count what an agent does with a memory after it was served, the tokens a model spends or what it costs. Listing a folder
              shows the title and first line of every memory in it and is one read. A member can read as themself without a budget, or add another
              agent, which starts with the budget every agent has. A node that put back an older set of fleets the owner or an admin once made would
              not be noticed. Up to 20 fleets, 50 memories in a handoff and 50 tasks waiting for an agent.
            </p>
            <p>
              <strong>Limits of requests.</strong> The search finds names as you typed them, with other letter case, accents or spacing, and not
              nicknames, pictures or a person described without a name. It covers the organisation&apos;s folders. It does not cover members&apos;
              own vaults, the agents&apos; own folders, team spaces, the text of handed over tasks, or anything someone already read or copied.
              Deleting reaches this node&apos;s database and its nightly copies, not a backup made by the machine it runs on. A memory about two
              people goes along whole, so read it before you hand it over. The file for the person exists only in your browser; save it before you
              close the page. The receipt keeps the person&apos;s name, sealed to those who could answer, until one of them deletes it. An admin
              added after a request was opened cannot read its name. The organisation&apos;s name in a receipt is what it calls itself, and a receipt
              shows what the node carried out, not that the organisation holds nothing more. Answering a request here is a tool, not legal advice.
            </p>
            <p>
              <strong>Limits.</strong> A line is written when the node serves ciphertext, so the log relies on the node writing it; a node that
              served a member without a line would leave no trace in the log. The log cannot see what a member does with a memory after opening
              it, or that they read it again from a copy. A new key protects what is written or encrypted again from then on: what a removed
              member already read or copied stays with them, and the node is relied on to stop serving them. Roles and rules are enforced by the
              node; what holds without it is who was ever sealed a folder&apos;s key. The names of memories in the read log come from folders
              you opened in this session, since listing a folder is itself a read. An organisation has up to 100 members, people and agents together, 40 folders and 2,000 memories in a
              folder, and a new key sends a folder&apos;s memories again in one request of up to 48 MB. A vault can be in 20. An organisation
              lives on the node it was made on and is not part of a vault bundle; deleting the owner&apos;s vault deletes it, and the
              owner&apos;s role cannot be handed to someone else yet. Everyone in it needs a Sigil vault on this node.
            </p>
          </section>

          <section id="proof" className="doc-section">
            <h2>Proof of a real life</h2>
            <p>
              A <strong>life certificate</strong> shows that a vault has a long, continuous sealed history without showing anything in it. While your
              vault is open, your browser signs one presence statement per seal period with an Ed25519 key derived from your vault key; the server
              checks the signature and writes a presence entry, which is sealed with the hour like every other entry.
            </p>
            <p>
              Under <strong>Proof</strong>, Make a certificate gathers every sealed presence hour with its proof, counts first and last seal, hours and
              days with activity, the longest gap and how long the history has run with no gap over 30 days, and signs the whole with the same key.
              Download it as a file, or publish it by link; the link opens the <Link href="/verify#certificate">verify page</Link>, which checks the
              signature, every statement, every proof and the summary in the browser, compares the roots with the seals the site publishes and, when
              the seals are anchored and a public read address is set, with SigilSeal on chain.
            </p>
            <p>
              <strong>What it proves, and what it does not.</strong> It proves that whoever could open this vault signed in each listed hour and that
              the site sealed it then. It does not prove who that is, that it is one person, that a person rather than a program kept the vault open,
              or anything about the vault&apos;s contents. While seals are local, the site holds the list of roots.
            </p>
          </section>

          <section id="sync" className="doc-section">
            <h2>Live sync</h2>
            <p>
              Under <strong>Sync</strong> your vault keeps Gmail, Google Calendar, Google Drive and Slack in folders you choose, read only. Your browser signs in to
              the service in a small window (OAuth with PKCE, as a public client: no client secret anywhere), trades the code for tokens itself, and encrypts the
              sign-in with your vault key before it is saved. Then it asks only for what changed (Gmail history ids, Calendar sync tokens, Drive change tokens,
              the newest Slack message per channel), and encrypts every mail thread, event, document and channel-day on the device. The server stores envelopes.
            </p>
            <ul>
              <li>
                <strong>Gmail</strong>: the last 90 days, then every change, one memory per thread; spam and trash left out. <strong>Calendar</strong>: your main
                calendar, one memory per event, cancelled events removed. <strong>Drive</strong>: Google Docs and text files as text, trashed files removed.{" "}
                <strong>Slack</strong>: your channels and direct messages from the last 30 days, then every new message, one memory per channel and day.
              </li>
              <li>
                <strong>No duplicates.</strong> A thread or event that a Google Takeout import already brought lands on that memory. A new one gets an id
                derived from the folder key, so two devices syncing at once write one memory.
              </li>
              <li>
                <strong>Pause and disconnect.</strong> Pause stops a source. Disconnect deletes its stored sign-in at once; the memories it made stay.
              </li>
              <li>
                <strong>While the vault is closed.</strong> Pick a connector app for a source and run <span className="mono">sigil-connector --watch</span> on your
                machine. The vault wraps the source and its folder key for that app&apos;s key only; the connector refreshes the sign-in, encrypts on your machine
                and writes only into that folder. Each write is in your read log.
              </li>
            </ul>
            <p>
              <strong>Setting up the sign-in (for whoever runs the site).</strong> Live sync needs a public OAuth client id per provider, set in the server&apos;s
              environment. Without one, the source says so and does not pretend to connect.
            </p>
            <CodeBlock code={syncEnv} label=".env" />
            <ol>
              <li>
                Google: create an OAuth client that may trade a code with PKCE and no client secret (a public client), add{" "}
                <span className="mono">https://your-site/vault/connect</span> as a redirect address, and allow the read-only Gmail, Calendar and Drive scopes on
                the consent screen.
              </li>
              <li>
                Slack: create a Slack app that allows PKCE for public clients, add the same redirect address and the user scopes <span className="mono">channels:history channels:read groups:history
                groups:read im:history im:read mpim:history mpim:read users:read</span>.
              </li>
              <li>
                A client type that still asks for a secret at the token step does not work from a browser. For background sync the connector reads{" "}
                <span className="mono">SIGIL_GOOGLE_CLIENT_SECRET</span> or <span className="mono">SIGIL_SLACK_CLIENT_SECRET</span> from your own machine&apos;s
                environment; it is never sent to Sigil.
              </li>
            </ol>
          </section>

          <section id="meetings" className="doc-section">
            <h2>Meeting transcripts</h2>
            <p>
              Under <strong>Import</strong>, choose <strong>Meeting transcripts</strong> and drop a transcript saved from Zoom, Google Meet or Microsoft Teams as
              .vtt, .srt, .txt or .docx. It becomes one meeting memory: who was there (the people who spoke), what was decided, what was promised and by whom,
              and the transcript. With your model key set, your own model writes the extract from this browser; without it, or with that switch off, plain rules
              make it: a decision is a sentence that says something was decided or agreed, a promise a sentence where someone says they will do something.
            </p>
          </section>

          <section id="protected" className="doc-section">
            <h2>Protected folders</h2>
            <p>
              Under <strong>Folders</strong>, Protect marks a folder as health, money, legal or other. Then no app, agent, AI self or link reads it without your
              fresh yes for that read:
            </p>
            <ol>
              <li>An app asks (a search that names the folder, or a read of a memory in it). The server holds the ciphertext back and puts a request in your inbox.</li>
              <li>You say yes or no in the Inbox. A yes lasts ten minutes and covers that one read.</li>
              <li>The app asks again and gets it; the yes is used up. The read is logged as protected, and your answer as an approval, both sealed with the hour.</li>
            </ol>
            <p>
              Your own AI self passes the same gate: answering a link or another self it leaves the folder out and asks you; in the test chat you allow it on the
              screen for one answer. The kind of folder stays in its encrypted name; the server knows only that it is protected. A protected folder cannot be
              made public.
            </p>
            <p>
              <strong>Redaction.</strong> Per folder, mask card numbers, IBANs, account numbers, national ID and passport numbers, phone numbers and email
              addresses before anything leaves the vault: in the connector before an app gets the text, in your browser before your model or a public page does.
              It matches common shapes (with the Luhn and mod 97 checks for cards and IBANs), so an unusual way of writing a number can slip through. Your
              vault keeps the text as written.
            </p>
          </section>

          <section id="public-self" className="doc-section">
            <h2>Public AI self</h2>
            <p>
              Under <strong>AI self</strong>, Public AI self gives you a page at <span className="mono">/@yourname</span> where anyone can ask your AI self. It
              answers only from folders you make public: those are published as a separate public copy, masked with each folder&apos;s rules, and the page&apos;s
              sources point to it. Every answer is marked as AI.
            </p>
            <ul>
              <li>
                <strong>Answered by you.</strong> A visitor&apos;s question is sealed in their browser for your public self&apos;s key; your open vault, or your
                connector with <span className="mono">--self</span> when you pick it, answers with your model key. When neither is running, the page says it is
                offline and takes no question.
              </li>
              <li>
                <strong>You stay in charge.</strong> Set the greeting, tone, topics it never touches and a limit of questions per visitor an hour. Every question
                and answer is in your read log, sealed. Show answered questions on the page if you like, and hide any of them. Turn it off, or delete it with its
                public copy.
              </li>
              <li>
                <strong>The limit.</strong> The page is public, so its key comes from the server rather than a link: a server that swapped it could read a
                visitor&apos;s question. Nothing private is at stake, since the public self can only answer from what you published.
              </li>
            </ul>
          </section>

          <section id="meet" className="doc-section">
            <h2>Selves meet</h2>
            <p>
              Under <strong>Meet</strong>, invite another vault&apos;s AI self by its vault code, for one purpose: find a time to meet, check whether a collab
              fits, or swap intros. Nothing is said until its owner says yes and picks what their self may use. Then the two selves take turns, each with its
              owner&apos;s model key, rules and chosen folders (and, to find a time, the calendar if you allow it), up to the number of turns you set.
            </p>
            <p>
              The invite and the answer are sealed boxes to the other vault. Every turn is encrypted under a key only the two vaults can derive from their own
              keys, so the server, which relays the boxes, can neither read nor write one. Both of you read the whole transcript; either can stop it. Every step
              is in both read logs, sealed. Your self takes its turns while your vault is open.
            </p>
          </section>

          <section id="match" className="doc-section">
            <h2>Private matching</h2>
            <p>
              Under <strong>Match</strong>, list what you would match on (interests, skills, what you look for, places, tools; up to 50, one thing each, with the
              tags in your vault offered as a start) and start a match with another vault by its vault code. Its owner adds their own list and says yes. Each of
              you then sees only the things on your own list that the other holds too, in your own words. Nothing else on either list is shown, only its length.
            </p>
            <p>
              The lists are compared with a Diffie-Hellman private set intersection on ristretto255. Each item is hashed to a point and multiplied by a secret
              made for this one match on your device; the other vault multiplies your points by its own secret and sends its own list blinded the same way; your
              vault finishes its list. An item both hold ends up as the same point on both sides, and every other point says nothing without the other
              side&apos;s secret. The inviter&apos;s secret is kept, encrypted under its vault key, only until that last step, and the invitee&apos;s is never
              stored, so no one can test guesses against a list afterwards.
            </p>
            <p>
              Every step is encrypted under a key only the two vaults can derive from their own keys, as a meeting of selves is: the server passes the steps on
              and sees whose step is next, never a list. Either side can stop a match that is not done; every step is in both read logs, sealed. Your vault
              takes its last step on its own while it is open.
            </p>
          </section>

          <section id="rooms" className="doc-section">
            <h2>Encrypted rooms</h2>
            <p>
              Under <strong>Rooms</strong>, open a room and invite other vaults by their vault code, up to 12 members. Each owner says yes in their own vault
              and picks the name the others see. Then everyone writes in one place. Every message is encrypted on the device that writes it, under a room key
              only the members hold, and signed by the writer&apos;s vault key. The server passes the messages on and stores them; it sees who is in a room and
              how long a message is, and never a word, a name or the room&apos;s name.
            </p>
            <p>
              The room key belongs to one membership. Each time someone joins, leaves or is removed, a member&apos;s vault writes a new epoch: a fresh key,
              sealed once to the vault key of each member of that moment. A new member gets the key of the epoch that lets them in and no earlier one, so
              nothing from before is theirs to read. Leaving is a signed entry, and the server takes no message until the key has changed, so one who went
              reads nothing after. The host (the vault that opened the room) can remove a member, and closes the room for everyone by leaving it. The vault
              that invited someone lets them in on its own while it is open, and any open member&apos;s vault changes the key after a leave.
            </p>
            <p>
              A room is a chain. Every entry (a new epoch, a message, a leave) carries its number and the fingerprint of the entry before it, and is signed by
              its writer. Your vault checks the whole chain each time it reads the room: the signatures, the order, that every new epoch was written by a
              member, that the host never changes, and that a member is dropped only after their own signed leave or by the host. An entry written in
              someone&apos;s name, left out of the middle or moved shows as a room that does not check out, and your vault writes nothing into it. An invite
              and its answer are encrypted under a key only the two vaults can derive, and the answer carries the new member&apos;s signing key with a proof
              signed by it.
            </p>
            <p>
              Every owner holds the transcript. <strong>Keep the transcript</strong> saves everything you could read as one memory in your{" "}
              <strong>Rooms</strong> folder, encrypted under your vault key like any other memory, with the head of the signed chain at the end. Your vault
              brings it up to date while it is open, and keeps it once more when you leave, so it stays yours after the room and its entries are gone from
              the server. Every step (opened, invited, joined, said, left, removed, closed) is in each member&apos;s read log, sealed with the hour.
            </p>
          </section>

          <section id="introductions" className="doc-section">
            <h2>Introductions</h2>
            <p>
              Under <strong>Introductions</strong>, write a card: what you are about (skills, work, interests, places; at least 3) and what you look for, up to 30
              of each, with the name the other side sees once you both say yes. The card stays in your vault, encrypted under your vault key. Turning
              introductions on puts your vault in the pool; only vaults in the pool are ever compared, and only they can compare. Your self then looks in the
              pool while your vault is open, a few vaults at a time, and ranks what it finds by fit.
            </p>
            <p>
              Two cards are compared with the same Diffie-Hellman private set intersection on ristretto255 as <a href="#match">private matching</a>, changed so
              the vault that asks learns only how many items meet and never which, and the vault that answers learns nothing at all. The asking vault blinds
              both its lists with a fresh secret; the other vault blinds them again and sends them back shuffled, with its own two lists blinded; the asking
              vault finishes those and counts three things on its own device: what you look for that they are, what they look for that you are, and what you
              both are. The fit is a number from 0 to 100 made from those counts, where a match between what one looks for and what the other is counts twice,
              weighed by the other vault&apos;s <a href="#reputation">sealed reputation</a> when its owner shows it (kept and broken, as counts). A comparison
              under two points is never shown. A suggestion names nobody: no name, no vault code, nothing from their card.
            </p>
            <p>
              Neither side learns who the other is while comparing. The asking vault writes from a fresh key made for that one comparison to a key the other
              vault keeps for introductions alone, made from its vault key and never its vault code, so neither holds anything that could reach the other. The
              asking secret is dropped once the answer is counted; the answering secret is kept, encrypted under its own vault key, only until its owner answers
              or the comparison lapses after 14 days. The server passes the steps on and learns who was compared with whom, never a list, a count or a fit:
              every comparison is finished the same way, whatever it found.
            </p>
            <p>
              Nothing that names you is sent without your yes. <strong>Introduce me</strong> sends your name, a line and the counts, with the points the other
              vault needs to count the fit itself and see which of its own items fit, in its own words; a count that was changed shows as one that does not
              match. Its owner says yes or no. On a yes from both, each sees the other&apos;s name, line and vault code and what you share, and your two vaults open
              an encrypted room for the two of you (see <a href="#rooms">Encrypted rooms</a>): the vault that asked opens it and invites the other, which joins
              on its own because its owner already said yes. A no ends the introduction for the one who says it at once, and is never shown to the one who
              asked: on that side it reads exactly like a request nobody answered, with the same time and the same end, and after 7 days both close the same
              way. <strong>Not now</strong> puts a suggestion aside without the other side ever knowing. Two vaults are not compared again for 30 days.
              Turning introductions off drops every comparison still open on both sides, with its secrets. Every step (on, asked, answered, counted, sent,
              declined, taken back, connected, the room) is in the read log of each vault that took part in it, sealed with the hour.
            </p>
          </section>

          <section id="work" className="doc-section">
            <h2>Your AI self at work</h2>
            <p>
              Under <strong>Work</strong>, ask your AI self for a reply to a message you paste or to a mail thread you synced or imported, or for a plan of the
              next seven days from the calendar memories in your vault. With your model key set, it writes them with your own model on your device, from the
              folders its rules allow. Without one, a reply is a plain start in your own greeting and sign-off and a plan is a plain list of each day with its free
              time.
            </p>
            <p>
              Every draft waits in an approval queue. Nothing is sent anywhere on its own: approving a reply or a plan copies it for you. You can also hold the
              answers your open vault gives through ask links, your public page and meetings of selves: they then wait in the same queue, and approving one sends
              it back through the channel it came from, and nowhere else. A link answered by the connector is not held.
            </p>
            <p>
              When you change a draft before approving it, the change becomes a note in a folder called <strong>How I write</strong>: written by your model when
              you allow it (told to describe style only, not what the text says), or as a plain summary of the change (the greeting, the sign-off, the length,
              words you replaced). Later drafts follow these notes. You can read, change and delete each one. Drafts, approvals, discards and lessons are all in
              your read log, and sealed.
            </p>
          </section>

          <section id="identity" className="doc-section">
            <h2>Identity and wallet</h2>
            <p>
              Under <strong>Identity</strong>, make your AI self&apos;s key. It is a secp256k1 key derived from your vault key on your device, never stored and never
              sent; its address is the self&apos;s identity on any EVM chain. Sign an identity statement (its name, what it is for, optionally your own address
              and its wallet) with both your vault key and the self key: anyone can read it at <code>/api/identity/at/&lt;address&gt;</code> and check both
              signatures, here or on the verify page.
            </p>
            <p>
              Draft the rules of its wallet: a cap per payment and per day, the recipients it may pay, the contracts it may call and which functions, tokens with
              their own caps (each token&apos;s decimals are read from the token on chain), and an end date. The draft is encrypted in your vault, and you can try any payment against it. The contracts that make this real
              on chain are in the repository: <code>SigilSelfRegistry</code> records which owner stands behind a self key (both must agree, to register and to hand it to a new owner), and{" "}
              <code>SigilSelfWallet</code> lets the self key act only within the owner&apos;s rules while the owner can freeze it, change its rules and withdraw at
              any time. This site&apos;s registry is deployed at <code>0x02Ad8D5D05c15460e9c4B663280a2B4e386Fa3EE</code>. A site that does not set <code>SIGIL_IDENTITY_CHAIN_ID</code> and <code>SIGIL_IDENTITY_REGISTRY</code> says so in the
              tab and everything above works off chain; with them set, your own browser wallet sends every step: register the self, create its
              wallet, fund it, set the rules on chain and compare them with the draft, try a payment against the chain, freeze, unfreeze and withdraw.
            </p>
            <p>
              Under <strong>Limits</strong>, choose what the self may do on its own: pay the wallet&apos;s recipients up to its caps, approve replies to contacts you
              list, and accept a meeting with another self in your free hours. Everything past a limit waits in Work. This site sends no mail itself, so a reply
              approved within your limits is ready to send, not sent. Each thing the self does on its own gets a receipt signed by its key, sealed with the hour,
              private until you share it; anyone can check a shared one on the verify page.
            </p>
          </section>

          <section id="acting" className="doc-section">
            <h2>A self that acts</h2>
            <p>
              Under <strong>Limits</strong>, set thresholds for your inbox and calendar: the senders it may answer (an address, a name, or <code>@</code> and a
              domain for everyone there), what a message may be about, how many a day; whose invites it may accept, the longest meeting and how many a day, inside
              your free hours and clear of your calendar; and words, addresses and domains it never touches. Each step is allowed, waits for you in Work with the
              whole thread and what the self would send next (change it before you say yes), or is refused. What it does alone gets a receipt like a payment&apos;s.
            </p>
            <p>
              <strong>Ranges</strong> set what it may agree to: times, a price range per kind of deal (selling, it opens at the top and never goes below the bottom;
              buying, the other way round) and terms it may or never may agree to. It counters halfway toward the other side&apos;s offer each round and stops to ask
              at the edge of a range, past it, after the most counters you allow, or for a term on neither list. The numbers and times come from your ranges, never
              from a model. When it meets another self it is told your ranges, and a turn past them waits for you. An agreed result becomes a sealed agreement from
              Work.
            </p>
            <ol>
              <li>
                <strong>Through an AI app.</strong> An app that already has your mail or calendar, such as Claude with its own Gmail tools, asks first. Let it act
                under Limits, <em>Apps that ask first</em>, and the connector offers <code>get_thresholds</code>, <code>check_action</code>,{" "}
                <code>report_action</code> and <code>negotiate</code>. Your thresholds reach it wrapped for its key only; a step that needs you is sealed to your
                vault; your answer goes back under the app&apos;s key; its receipts are signed with its own key, which your self key vouched for, so the self key
                never leaves your device. This works on any site, with no Google client.
              </li>
              <li>
                <strong>In your own Google account.</strong> Under Sync, tick <em>Let your self act here</em> on a Gmail or Google Calendar source; Google is asked
                once more, to send mail or answer invites. While your vault is open, each sync pass looks at mail that arrived since you turned it on and invites that wait for you, and replies or answers within
                your thresholds, from your device with your own token. This needs the site&apos;s Google client (<code>SIGIL_GOOGLE_CLIENT_ID</code>).
              </li>
            </ol>
            <p>
              The server sees which area a step is in, its state and when, and counts the steps taken alone each day across the vault and every app. It never sees
              a message, a threshold, a range or your answer.
            </p>
          </section>

          <section id="prove" className="doc-section">
            <h2>Proving a fact</h2>
            <p>
              Under <strong>Proof</strong>, Prove a fact makes one claim, signed by your vault and sealed with the hour, that shows nothing else. Four kinds keep the value
              hidden with a zero-knowledge proof made in your browser: that a date in a memory is before or after a day, or more than a number of years ago (an age);
              that a number in a memory is at least, at most or between numbers you choose; that a line of a memory is one of a list you write, without showing which;
              and that your vault is a member of a team space now, without showing which member or since when. One kind shows what it proves: one field of a memory
              (a line such as Nationality: ...).
            </p>
            <p>
              Making a proof loads the prover from this site the first time, about 8 MB; after that a proof takes under a second on a laptop. The value is read on your device and
              committed with a fresh random salt; only the statement&apos;s fingerprint goes to the server, and the proof is complete once the hour is sealed. Share it by
              link or file; the verify page checks it in any browser, and the same proof checks with the Solidity verifiers in the repository.
            </p>
            <p>
              Who stands behind each: for a date, a number or a list the comparison is computed in the proof and checked by whoever opens it, but the value is what your
              memory says, committed and signed by your vault; nobody else checked it. A team space rests on this site&apos;s record of the space&apos;s key, sealed
              history on the site&apos;s seals, and one field is shown as you wrote it.
            </p>
            <h3>From your sealed history</h3>
            <p>
              Two kinds prove something about the hours your vault was open, which it signs and Sigil seals as they pass, and never show your first sealed hour.{" "}
              <strong>History length</strong>: your sealed history goes back at least the days, months or years you choose. The proof shows one sealed hour from on or
              before that day, the latest one, so nothing says how much further back you go. <strong>A continuous life</strong>: you kept the vault for at least a number
              of months, active in at least as many different months as you choose, and never more than a gap you choose without a sealed hour, up to now. The proof
              shows the fewest hours that make that chain, never your first unless your history starts just before the day.
            </p>
            <p>
              Each hour shown carries the presence your vault signed in it and its proof up to that hour&apos;s seal; the checker counts the gaps and the months from
              them itself, and where the seals are anchored it reads from SigilSeal on chain when the earliest hour was sealed. These are not zero-knowledge proofs: the
              hours they rest on are listed in them, each saying only that your vault was open then. There are no biometrics and no document scan, and the proof shows
              the vault was kept, not who kept it.
            </p>
            <h3>Apps ask, you answer with a proof</h3>
            <p>
              An app you connected can ask you one question and receive a proof as the answer, never the data: whether you are at least an age, whether a date or a
              number of yours is past a bound, whether a line of yours is one of a list, whether you belong to a team space, or how far back and how steadily your sealed
              history goes. It asks with the connector&apos;s{" "}
              <code>request_proof</code> tool or the SDK&apos;s <code>requestProof</code>, says why, and sets how long you have to answer, at most seven days. The
              question travels under a key only the app and your vault hold; the server keeps who asked, when it expires and where it stands.
            </p>
            <p>
              Under <strong>Proof</strong>, Proof requests shows who asks, the question in plain words and why. Pick the memory and the line that answer it and the proof
              is made in your browser, or say no; a question about your sealed history is answered from it, with no memory to pick. The proof names the request it answers: the app, the request and its nonce, and the question. For another request or
              another app it does not check. The app checks it on its side, and the <Link href="/verify">verify page</Link> shows the question, who asked, when, and
              that the value was never shared. An expired request cannot be answered, and every question, answer and no is in your read log.
            </p>
          </section>

          <section id="emergency" className="doc-section">
            <h2>Emergency card</h2>
            <p>
              Under <strong>Emergency</strong>, pick health memories and fill a card from them: blood type, allergies, medication, conditions, languages and who to
              call. Change what you like, then publish. The card is encrypted on your device with a key that is only in its link, after the <code>#</code>, which
              browsers never send to a server; Sigil stores ciphertext it cannot read. Save the lock screen image with the code (made on your device) and set it
              as your wallpaper. Whoever scans it sees the card, in large type, on any phone. You see each opening with its time, a device class and a language;
              nothing that tells who it was is kept. Take it down, or issue a new code, at any time.
            </p>
          </section>

          <section id="agreements" className="doc-section">
            <h2>Agreements</h2>
            <p>
              Under <strong>Agreements</strong>, write an agreement and send it to another vault by its vault code. You sign it as you send it; its owner reads it
              in their vault, where it is checked against both vaults&apos; keys, and signs the same fingerprint, or declines. Once both signed, the fingerprint is in
              both read logs and both hourly seals. Nothing is changed after signing: an amendment is a new version that names the old one. Either side can
              download a verifiable copy and check it on the verify page. The text travels sealed to the other vault; the server checks signatures, never reads
              the text.
            </p>
            <p id="reputation">
              Once both of you signed, each side gives one verdict on the other: <strong>They kept it</strong> or <strong>They broke it</strong>. It is signed on
              your device by your vault key, goes into both read logs and both hourly seals, and is never changed. Every verdict about a vault is numbered and
              names the fingerprint of the one before it, so the verdicts form a chain that cannot lose one from the middle, and the node publishes the head of
              each chain at <code>/api/reputation/head/&lt;signing key&gt;</code>. Your sealed reputation at the top of Agreements counts what others said about
              you: kept, broken, and from how many vaults. <strong>Download your reputation</strong> gives one file, signed by your vault, that any node&apos;s
              verify page checks on the device: the chain, every verdict and agreement signature, the seals and the live head. A file kept on another node is
              checked the same way: the page asks that node, through its own, for the head and the published seals. It names each agreement only by its
              fingerprint and both signatures, never its text.
            </p>
          </section>

          <section id="packs" className="doc-section">
            <h2>Knowledge packs</h2>
            <p>
              Under <strong>Packs</strong>, publish a folder as a pack with a title, a description and a version, signed by your vault. Its memories are masked with
              the folder&apos;s rules first; a protected folder can never be published. Anyone with the link sees it at <code>/p/&lt;id&gt;</code> and can follow it:
              their vault copies it into a folder of its own and takes in each new version when it opens, checked against the publisher it first followed. Give
              that folder to your AI self or your agents like any other. Packs are free.
            </p>
          </section>

          <section id="voice" className="doc-section">
            <h2>Voice</h2>
            <p>
              In the AI self&apos;s test chat, and on ask links and the public page when you offer it, choose <strong>Turn on voice</strong>. A speech model
              (Whisper, about 41 MB, English) is then fetched once from this site into the browser and runs in a worker on the device: press Speak, say the
              question, press again, and what it heard is written into the question field for you to check. The audio never leaves the device; the browser&apos;s own
              speech recognition, which sends audio to a cloud service in most browsers, is not used. With <strong>Read answers aloud</strong>, answers are spoken by
              the browser&apos;s speech synthesis, only with a voice that runs on the device; when a device has none, nothing is read aloud. A node turns voice off
              with <code>SIGIL_VOICE=off</code> and picks the model with <code>SIGIL_SPEECH_MODEL</code>.
            </p>
          </section>

          <section id="capture-keys" className="doc-section">
            <h2>Capture from anywhere</h2>
            <p>
              Under <strong>Devices</strong>, make a capture key for each phone, watch or shortcut. A key can only add to your inbox: it reads nothing, sends at
              most 20 captures a minute and 300 a day, each one in your read log, and you revoke it on its own. What it sends is sealed to your vault&apos;s key on the
              device that sends it, after that device checks the key against a tag your vault made for it.
            </p>
            <ul className="plain-list">
              <li>
                <strong>iPhone, Siri and headphones:</strong> a shortcut with Dictate Text, URL Encode and Open URLs, opening{" "}
                <code>{`${site.url}/c#k=<capture key>&t=<what you said>`}</code>. The page seals the text on the phone and puts it in the inbox.
              </li>
              <li>
                <strong>A watch:</strong> it cannot open the page, so give its key permission for plain text. The shortcut then sends{" "}
                <code>POST /api/capture/v1/text</code> with the key&apos;s token, and Sigil seals the text to your vault&apos;s key the moment it arrives, keeping only the
                sealed box. That one path has Sigil handle the text in the clear for that moment; it is off unless you allow it for that key.
              </li>
              <li>
                <strong>Android:</strong> install Sigil to the home screen and use the share sheet, or open the same link from an app; HTTP shortcut apps can send the
                plain text request for a key that allows it.
              </li>
            </ul>
          </section>

          <section id="sessions" className="doc-section">
            <h2>Sessions</h2>
            <p>
              Under <strong>AI self</strong>, once your public AI self is set up, open sessions: topics, how many questions a session holds, its length, the days
              and hours in your time zone, up to six intake questions, house rules (for example: not medical advice, see a doctor), how many sessions a day, and
              the text a visitor agrees to. Visitors book a free time on your page; their intake is sealed in their browser to your public self&apos;s key, and the
              session link they get holds the only key to the session. Answers come only from what you made public, under your rules and the house rules, each
              marked as AI. You read every booking, what the visitor agreed to and the transcript, opened on your device, and can end a session or block its
              visitor. Answers in a session are sent at once even when you hold other answers for approval. Payments are not part of Sigil.
            </p>
          </section>

          <section id="shared-memory" className="doc-section">
            <h2>Shared memory</h2>
            <p>
              Under <strong>Shared memory</strong>, start a family&apos;s or a team&apos;s history: a shared space with a timeline of stories (with a year, a month or
              a day), the people in them (members and others, by name) and photos, each marked with who added it. Add members by vault code with read, write or
              admin roles. A writer changes and deletes only what they wrote; leaving, being removed or deleting an account never deletes what others wrote, and the
              history is deleted only by its last member. Name heirs by vault code, for one member or for all: their key is sealed now, and they become members when
              that member&apos;s legacy plan releases. Download the whole history as one document, made on your device, to keep or print; it is also in each
              member&apos;s bundle.
            </p>
          </section>

          <section id="storage" className="doc-section">
            <h2>Backups and restoring</h2>
            <p>
              Under <strong>Storage</strong>, download your vault as one bundle: every memory, key slot, setting, app, shared space and the sealed log with its
              proofs, all still encrypted, signed with your vault key on your device. Or add your own storage and let it run every day or week while the vault is
              open: an S3-compatible bucket (with CORS allowing this site), an IPFS pinning service or your own IPFS node with your own token, or Arweave through a
              bundler with your own key file. Tokens are kept only in your vault, encrypted with your vault key, and used only from your device, or from a connector
              you allow to back up while it runs with <code>--watch</code>. Where each copy went is in a record only your vault opens.
            </p>
            <p>
              How long a copy lasts depends on where you keep it: a file as long as you keep it, a bucket while your account and the object exist, IPFS while the pin
              is kept, Arweave while its network keeps what was paid for. Sigil does not pay for, renew or check any of these.
            </p>
            <p>
              To restore, open <code>/vault/restore</code> on any Sigil node, give the file, a link, an IPFS content id, an Arweave id or your bucket (its address is
              signed on your device and fetched by the node), and sign in with your recovery phrase or wallet. The bundle is opened and checked in full on your
              device first; the node takes it in only with a statement your vault key signed for that node.
            </p>
          </section>

          <section id="nodes" className="doc-section">
            <h2>Your own node, and moving</h2>
            <p>Every Sigil server is a node with the same site and API. With Docker, from the repository:</p>
            <CodeBlock code={`SIGIL_ORIGIN=https://sigil.example.org SIGIL_PORT=8080 docker compose up -d --build`} label="Terminal" />
            <p>
              The node listens on <code>SIGIL_PORT</code>, keeps its data in a volume, and answers <code>GET /api/health</code>. Put a TLS proxy in front of it for a
              public address. Settings are in the README; the addresses that go into the content security policy (<code>SIGIL_ORIGIN</code>,{" "}
              <code>SIGIL_BACKUP_ORIGINS</code> and the chain read addresses) are fixed when the image is built.
            </p>
            <p>
              To move, under <strong>Storage</strong>, give the new node&apos;s address and how long the old node should send your links on (7, 30 or 90 days), and sign.
              Open the link you get on the new node and sign in there with your recovery phrase or wallet: it fetches your vault from the old node with the code in
              the link, your device opens and checks it, and signs an arrival the old node checks. The old node then sends your ask links, public page, packs and
              emergency card on to the new address, turns sign-ins and app keys away with the new address, and deletes the vault when the period ends. App keys keep
              working: change <code>SIGIL_URL</code> to the new node. Every step is in the log of the node it happened on.
            </p>
          </section>

          <section id="privacy-score" className="doc-section">
            <h2>Privacy score</h2>
            <p>
              Under <strong>Apps</strong> and <strong>Agents</strong>, each app and agent has a privacy score, computed in your browser from your own read log of
              the last 30 days. It starts at 100 and loses points for five things, each shown with its reason:
            </p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Part</th>
                    <th>Points taken</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>How much it read</td>
                    <td>Up to 30: the share of the memories it may read that it read in full</td>
                  </tr>
                  <tr>
                    <td>Folders</td>
                    <td>Up to 20: 5 for each folder it read from</td>
                  </tr>
                  <tr>
                    <td>Protected reads</td>
                    <td>Up to 25: 10 for each read of a protected folder</td>
                  </tr>
                  <tr>
                    <td>How often</td>
                    <td>Up to 15: the share of the 30 days it was active</td>
                  </tr>
                  <tr>
                    <td>Writes</td>
                    <td>Up to 10: 1 for every 5 suggestions, memories written or removed</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              80 and above reads as light, 50 to 79 as regular, below 50 as heavy. The score says what an app read and how often, nothing more: it cannot see what
              an app did with what it read. It looks at an app&apos;s latest 1,000 log entries.
            </p>
            <h3 id="sharing-a-score">Sharing a score</h3>
            <p>
              Open an app&apos;s score and choose <strong>Share this score</strong> to share it with other owners. Your vault computes it again from every entry of that app in
              the last 30 days, up to that moment, and signs it as a proof with a key it makes for that app alone, so anyone who sees your shared scores cannot link them to each other or to
              you. You can choose to sign with your vault&apos;s own key instead, which links the score to your other proofs.
            </p>
            <p>
              The proof shows the app, by the name your vault knows it by, the score, the points each part took away, and the 30 days it covers. It does not show your log,
              which memories or folders were read, or when. Before counting it, this site computes the same score from the entries it sealed in your log for that app, and
              refuses one that differs. It counts once its hour is sealed, for 90 days, one score per vault and app: sharing again replaces your earlier one. You can
              withdraw it at any time, under Proof or on the app&apos;s score, and it stops counting at once.
            </p>
            <p>
              The scores shared add up to <Link href="/scores">App scores</Link>: for each app, how many owners shared, the middle score, how many read lightly, regularly
              or heavily, and the average points of each part, with every proof behind it to check on the <Link href="/verify#proof">verify page</Link>. Apps and agents read
              the same picture with the connector&apos;s <code>app_scores</code> tool or <code>appScores</code> in the SDK. This is not a zero-knowledge proof: the score is
              shown, and that it matches your log rests on this site&apos;s seals. A web app goes by its host, a known client by its kind, and any other app by the name you
              gave it.
            </p>
          </section>

          <section id="kept" className="doc-section">
            <h2>Sigil Kept</h2>
            <p>
              <Link href="/kept">Sigil Kept</Link> is an independent public record for tokens on Robinhood Chain. Every active token is listed automatically: once an hour
              the node reads the market listings (GeckoTerminal for the active pools on every exchange of the chain, DexScreener for names, liquidity, links and logos) and lists every token whose pools
              hold $10,000 or more. The chain&apos;s own money (ETH, WETH, USDG) and Robinhood&apos;s tokenized stocks are left out. Logos are fetched by the node (PNG, JPEG, WebP, GIF or ICO, never SVG) and served from this site. A token whose liquidity falls
              under the bar leaves the list; a verified token always stays. When several tokens share a name, each page says how many others use it, and nothing more.
            </p>
            <p>
              A team claims its token for free on <Link href="/kept/claim">/kept/claim</Link>: the contract, its website, its X handle and, if it has one, its GitHub
              repository. It then puts a file at <code>/.well-known/sigil-kept.txt</code> on its site holding the token it was given, and its homepage has to name the
              contract address in its HTML. Check fetches both (public addresses only, redirects only within the same site, with time and size limits). When both pass and the
              site and X account are the ones the token&apos;s market listing names, the claim is verified at once; otherwise it waits for Sigil to look at it, and nothing is published before that. The team keeps a claim key to add promises later, which runs the
              site check again.
            </p>
            <p>
              Promises show only on a verified token. Those the chain or GitHub checks go live at once; a note waits for Sigil. A burn (a wallet burns at least an amount every day or week, sent to the
              zero or dead address), a payout (a wallet sends at least an amount of a token to an address every day or week), a holding (a wallet keeps at least an
              amount until a date, its balance read every hour), a locked LP (the liquidity of a Uniswap v4 position, given by its number and held anywhere, or of a Tidewell locker, never goes down, read every hour
              from the Uniswap v4 pool manager&apos;s storage at a position key worked out from the locker&apos;s own address, so nothing the locker reports is
              taken on trust; in a locker shared by many projects, such as Tidewell&apos;s LP Locker, the team gives the number of its own lock, which is read
              alone until it unlocks) and a release (a GitHub repository publishes a release by a date) are checked; a note is shown as said by the team, not checked. A period is kept once the chain shows enough matching transfers in it, each linked to Blockscout, and broken once the chain
              was read past its end without them. Logs are read in bounded block ranges from the last block read, through <code>SIGIL_KEPT_RPC</code> (by default the
              chain&apos;s public RPC).
            </p>
            <p>
              Every approved claim, approved promise and decided period is a public record. Its leaf is SHA-256 of <code>0x00</code>, <code>sigil-kept-v1</code>, a
              newline and the record&apos;s canonical JSON, and it joins that hour&apos;s seal with the read log&apos;s leaves. <code>GET /api/kept/records/:id</code>{" "}
              returns the record, its leaf and the proof; the <Link href="/verify">verify page</Link> checks it. A verified token gets a badge at{" "}
              <code>/kept/badge/&lt;address&gt;.svg</code>.
            </p>
            <p>
              <strong>After verification.</strong> A verified team opens its tools at <Link href="/kept/team">/kept/team</Link> with its claim key; every change runs the
              site check again. <strong>Official links</strong>: besides the website, X and GitHub proven at the claim, the team lists up to 20 more (app, docs, Discord,
              other contracts, wallets), each a public record. <Link href="/kept/check">/kept/check</Link> (or <code>GET /api/kept/check?q=</code>) matches a pasted
              link, X account or address against every verified team&apos;s list: links by host and path (X and GitHub names without case, invite codes with it), addresses
              in lower case. A link on a team&apos;s own website is named as such, and a host one or two letters off a team&apos;s site, or wrapping its name, as a
              lookalike. It never rates a link, only whether a team listed it.
            </p>
            <p>
              <strong>Updates</strong> are signed in the team&apos;s browser: the signing key is Ed25519 with the seed SHA-256 of <code>sigil-kept-signing-v1</code>, a
              newline and the claim key, and the message is <code>sigil-kept-update-v1</code>, a newline and the canonical JSON of the statement (version, type, chain id,
              token, title, body, time and public key). The server checks the claim key, the signature, that the key is that claim&apos;s and that the time is within ten
              minutes, then writes the update as a sealed record. <code>GET /api/kept/updates/:id</code> returns the statement and signature; the page checks it in the
              visitor&apos;s browser. <strong>Team wallets</strong> (up to 10) are read every few minutes: the token&apos;s transfers from and to each, starting a week
              before it was named, and its balance. The page shows each move with its transaction, and how long the wallet has gone without sending any out.
            </p>
            <p>
              <strong>Following</strong> needs no account: the browser gives a Web Push address (only the big push services are accepted) and the node keeps it for that
              token. Followers hear of a new update, a team wallet sending tokens out after it was named, and a promise period that broke; the same news is in the
              token&apos;s Atom feed at <code>/kept/&lt;address&gt;/feed.xml</code>. Push keys come from <code>SIGIL_KEPT_VAPID_PUBLIC</code> and{" "}
              <code>SIGIL_KEPT_VAPID_PRIVATE</code>, or are made once and kept in the database. Each month a verified token&apos;s page draws its <strong>Kept card</strong>{" "}
              in the browser: days verified, periods kept, how long the team wallets held and the updates of the month.
            </p>
            <p>
              <strong>What Kept watches by itself.</strong> Every few minutes the node reads each verified token&apos;s pools from DexScreener: price, pool addresses and
              liquidity. A team wallet&apos;s move into or out of one of those pools shows as a sale or a buy, valued at that price. When the liquidity falls 30% or
              more from its peak of the last hour (from at least $5,000), followers are told, once in six hours at most. Once for each verified token, Kept reads the
              chain around its first pool and lists, as found on chain: the wallet that sent the transaction creating the token, wallets (not contracts) that got
              half a percent or more of the supply when it was made, and wallets that got one percent or more in the first minute of trading. The first two are shown
              with the team wallets; early buyers are shown apart, as watched wallets that are not the team, and their moves never count as a team wallet&apos;s. A
              team cannot remove any of them. Once an hour Kept searches DexScreener for tokens on the chain with a verified token&apos;s
              name or ticker; each is listed, and a copy whose pool is newer than the verification is announced to the real token&apos;s followers.
            </p>
            <p>
              <strong>The browser extension</strong> (0.3.0) fetches <code>GET /api/kept/official</code> every half hour: each verified token&apos;s official hosts,
              links, wallets, pools, score and warnings of the last week, the listed tokens that share a verified token&apos;s name, and every other listed token. On
              DexScreener, FOMO, GeckoTerminal and the explorer it marks a page about a verified token, with its newest warning (a team wallet sold, liquidity fell,
              a promise broke), warns on a page about a copy, and says when a token&apos;s team has not claimed it yet; on any other site it names a verified team&apos;s
              own site and warns on one that only looks like it. The check runs in the browser: the sites visited and the addresses on them are never sent.
            </p>
            <p>
              <strong>Kept for apps.</strong> Any site shows the same marks with <code>&lt;script src=&quot;/kept/embed.js&quot;&gt;</code> and an element with{" "}
              <code>data-sigil-kept=&quot;0x...&quot;</code> next to each token, or asks <code>GET /api/kept/status?tokens=</code> for up to 50 tokens at once. See{" "}
              <Link href="/kept/apps">Kept for apps</Link>.
            </p>
          </section>

          <section id="spec" className="doc-section">
            <h2>Open standard</h2>
            <p>
              The <Link href="/spec">Sigil open standard</Link>, version 1.10, describes the memory format, folder keys and sealed boxes, the connector&apos;s tools and
              permissions, the access log entry, hourly seals and presence, certificates, the AI self&apos;s identity and wallet rules, proofs of a fact, the
              emergency card, agreements and knowledge packs, the vault bundle, storage, nodes and moving, capture keys, sessions and shared memory, zero-knowledge
              proofs, the proof requests apps send and proofs of sealed history without the first hour, so anyone can
              build a vault, a connector, a node or a checker. Its test
              vectors are generated from the code in this repository, and a test checks on every run that the code still produces them.
            </p>
          </section>

          <section id="import" className="doc-section">
            <h2>Importing</h2>
            <h3>From ChatGPT</h3>
            <p>
              In ChatGPT, open Settings, Data controls, Export data. You receive an email with a link to a zip file. Drop that zip (or the{" "}
              <code>conversations.json</code> inside it) into Import in your vault. Each conversation becomes one memory in a folder called ChatGPT,
              following the branch you last saw when a conversation was edited.
            </p>
            <h3>From Claude</h3>
            <p>
              In Claude, open Settings, Privacy, Export data. Drop the zip you receive into Import. Conversations, projects with their instructions
              and documents, and Claude&apos;s saved memory (when present) become memories in a folder called Claude.
            </p>
            <h3>From Obsidian</h3>
            <p>
              Choose the folder of your Obsidian vault. Each Markdown note becomes a memory with its front matter and inline tags; the settings
              folder and attachments are left out. To keep it in sync, run the connector with <code>--watch</code>:
            </p>
            <CodeBlock label="Terminal" code={`SIGIL_APP_KEY=${KEY} \\\nSIGIL_URL=${site.url} \\\nnode connector/dist/index.js --watch "/path/to/your/Obsidian vault"`} />
            <p>
              Use an app key that may suggest memories and read the folder you imported into. New and changed notes are sealed on your computer and
              wait in your inbox, where a change offers to update the memory imported from the same note. Up to 8 notes go in one pass; the rest
              follow a minute later.
            </p>
            <h3>From Apple Notes</h3>
            <p>
              Ask Apple for a copy of your iCloud data, choose iCloud Notes, and pick the zip or the unpacked Notes folder. Notes exported as text,
              Markdown or HTML files work too. The first line of a note is its title.
            </p>
            <h3>From Gmail and Google Calendar</h3>
            <p>
              In Google Takeout, choose Mail and Calendar. Pick the zip, or the <code>.mbox</code> and <code>.ics</code> files inside it. Each mail
              thread becomes one memory with the sender, recipient, date and text of each message (quoted replies left out), up to 4,000 characters
              a message and 20,000 a thread, and the newest 5,000 threads at most. Spam and trash are left out. Each calendar event becomes one
              memory with its time, place and description.
            </p>
            <h3>From Notion</h3>
            <p>
              In Notion, export all workspace content as Markdown and CSV, and pick the zip (a zip inside the zip is opened too). Each page becomes a
              memory titled without Notion&apos;s page id, with its parent pages named at the top. Databases are left out.
            </p>
            <h3>From GitHub</h3>
            <p>
              Write a repository (owner/name) for its commit history, up to the newest 1,000 commits, or your user name for your recent activity
              (GitHub keeps about 90 days). Your browser asks GitHub directly. A token is needed only for private repositories or more requests; it
              is used for that import only and never saved or sent to Sigil. Commits and activity are grouped into one memory per day.
            </p>
            <p>
              Files are read and encrypted in your browser, up to 1 GB at once. Every import shows a preview first, lets you choose the folder, and
              leaves out what is already in your vault: the same source (a note path, a mail thread, an event) or the same title and text. Very
              long items are shortened to 500,000 characters, and the memory says so.
            </p>
          </section>

          <section id="seal-signatures" className="doc-section">
            <h2>Post-quantum seal signatures</h2>
            <p>
              Every hourly seal is also signed with one SLH-DSA-SHA2-128s key (FIPS 205), once it is on chain. SLH-DSA is built only from hash functions, so a
              quantum computer cannot forge it. The signature says that the root and count stored in the SigilSeal contract for that hour are the ones Sigil
              sealed. The public key is shown once on <Link href="/seals#signatures">Seals</Link> and in every answer of <code>/api/seals</code>.
            </p>
            <p>
              So you need not take it from the site, the public key of sigilvault.fun&apos;s seal signatures is also pinned in the{" "}
              <a href={`${site.githubUrl}#hourly-seals`}>README</a>: <code>0x049efcd4d70ea492e1b657fc4e04a5425fd003d8656b3cab2f65f211f7a6f600</code>. The live
              check <code>node scripts/live-checks/run.mjs seal-signature</code> with <code>SIGIL_SEAL_PUBLIC_KEY</code> set to it and{" "}
              <code>SIGIL_CHAIN_RPC</code> set to an RPC you choose checks a seal against the chain without relying on the site.
            </p>
            <p>
              Anyone can check a signature on chain, for free, with Mortise&apos;s verifier, an SLH-DSA verifier on Robinhood Chain at{" "}
              <code>0x69f2f5a002ACF42e49c2e3A785576ba1c4A6A4b3</code> that answers{" "}
              <code>verify(bytes pk, bytes ctx, bytes message, bytes signature) returns (bool)</code> to a plain read.
            </p>
            <ul>
              <li>
                <strong>Read the seal.</strong> Call <code>sealOf(hour)</code> on SigilSeal for its <code>root</code> and <code>leaves</code>.
              </li>
              <li>
                <strong>Rebuild the message.</strong> Exactly 96 bytes, packed and big-endian: chain id as uint256 (32 bytes), the SigilSeal address (20),
                the hour as uint64 (8), the root (32) and the leaves as uint32 (4). The same as Solidity&apos;s <code>abi.encodePacked</code>.
              </li>
              <li>
                <strong>Call verify</strong> with the public key, the context <code>sigil/seal/v1</code> as UTF-8 bytes, the message and the seal&apos;s{" "}
                <code>pqSignature</code>. It answers true, and false if one bit of any of them is changed.
              </li>
            </ul>
            <p>
              <code>/api/seals</code> and <code>/api/seals/&lt;hour&gt;</code> give <code>pq</code> (scheme, <code>publicKey</code>, <code>context</code>,{" "}
              <code>contextHex</code>, <code>verifier</code>, <code>chainId</code> and <code>contract</code>). <code>/api/seals/&lt;hour&gt;</code> gives the
              seal&apos;s <code>pqSignature</code>, the <code>pqMessage</code> it signs and the <code>pqPublicKey</code> it was made with, all three kept with the
              seal, so an old signature stays checkable after the key changes or SigilSeal moves. The list says only <code>signed</code> on each seal; add{" "}
              <code>signatures=on</code> for the signatures too, up to 50 seals at a time. A new hour is signed a few minutes after it is anchored; every hour
              sealed before signing began has been signed too. The encoder is <code>sealMessage</code> in <code>packages/core/src/sealsig.ts</code>.
            </p>
            <CodeBlock code={sealCheck} label="check-seal.mjs" language="js" />
            <p>Or with Foundry, from the values in the API:</p>
            <CodeBlock code={sealCast} label="Terminal" />
          </section>

          <section id="api" className="doc-section">
            <h2>API</h2>
            <p>
              The connector API is what the connector, the extension and the SDK use, and what you can use to build your own reader. It reads, and
              takes suggestions when the owner allows them. Send the app token in <code>Authorization: Bearer &lt;token&gt;</code>, where the token
              is derived from the app key&apos;s secret (see the encryption model below). Everything returned is encrypted; decrypt it with the app
              key. These routes answer any origin (they take no cookie), so web apps can call them.
            </p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Request</th>
                    <th>Returns</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <code>GET /api/connector/v1/folders</code>
                    </td>
                    <td>
                      <code>{"{ appId, folders: [{ id, meta, wrappedKey, count }] }"}</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /api/connector/v1/index</code>
                    </td>
                    <td>
                      <code>{"{ appId, folders, memories: [{ id, folderId, head }] }"}</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>POST /api/connector/v1/read</code> with <code>{"{ ids: [...] }"}</code> (1 to 20)
                    </td>
                    <td>
                      <code>{"{ appId, folders, memories: [{ id, folderId, head, body }], missing }"}</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /api/connector/v1/inbox</code>
                    </td>
                    <td>
                      <code>{"{ appId, publicKey, tag }"}</code>, or <code>403</code> when the app may not suggest
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>POST /api/connector/v1/proposals</code> with <code>{"{ id, sealed }"}</code>
                    </td>
                    <td>
                      <code>{"{ appId, id, createdAt }"}</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /api/connector/v1/self</code>
                    </td>
                    <td>
                      <code>{"{ appId, config, links: [{ id, publicKey, box }] }"}</code>, or <code>403</code> when the app may not answer as the AI self
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /api/connector/v1/self/pending</code>
                    </td>
                    <td>
                      <code>{"{ appId, questions: [{ id, linkId, sessionId, askerKey, sealed, createdAt }] }"}</code>; marks the app online for its links
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>POST /api/connector/v1/self/questions/&lt;id&gt;/answer</code> with <code>{"{ sealed, note, cited }"}</code>
                    </td>
                    <td>
                      <code>{"{ ok }"}</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>POST /api/connector/v1/self/asked</code> with <code>{"{ id, note, cited }"}</code>
                    </td>
                    <td>
                      <code>{"{ ok }"}</code>; the log line for an <code>ask_self</code> answer
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              A revoked or unknown key gets <code>401</code> with code <code>app_revoked</code>. Too many requests get <code>429</code>. Every
              endpoint, with its full response and limits, is in the <Link href="/docs/api">API reference</Link>.
            </p>
            <p>Public endpoints need no key. The two used most:</p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Request</th>
                    <th>Returns</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <code>GET /api/seals?limit=24</code>
                    </td>
                    <td>
                      <code>{"{ mode, periodSeconds, pq, seals: [{ hour, root, leaves, sealedAt, anchorTx, signed }] }"}</code>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /api/status</code>
                    </td>
                    <td>Whether sealing is on, and whether seals are local or anchored.</td>
                  </tr>
                  <tr>
                    <td>
                      <code>GET /api/ask/&lt;link id&gt;</code>
                    </td>
                    <td>
                      <code>{"{ id, publicKey, intro, state, online, expiresAt, remaining }"}</code> for an ask link; the greeting is encrypted
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p>
              The vault page itself uses a session API (<code>/api/vault</code>, <code>/api/memories</code>, <code>/api/folders</code>,{" "}
              <code>/api/apps</code>, <code>/api/proposals</code>, <code>/api/shares</code>, <code>/api/settings</code>, <code>/api/self</code>,{" "}
              <code>/api/log</code> and the sign-in routes under{" "}
              <code>/api/auth</code>). It accepts only encrypted payloads
              and only requests from the site itself. It is described in the source in <code>web/src/server/api.ts</code>.
            </p>
          </section>

          <section id="encryption" className="doc-section">
            <h2>Encryption model</h2>
            <h3>Envelopes</h3>
            <p>
              Every encrypted value is a string <code>v1.&lt;nonce&gt;.&lt;ciphertext&gt;</code> (both base64url): AES-256-GCM with a random 96-bit
              nonce and a 128-bit tag. The additional authenticated data names the record, so an envelope only opens in its own place:
            </p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Value</th>
                    <th>Key</th>
                    <th>Bound to</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Vault key copy (one per sign-in method)</td>
                    <td>Key from passkey, wallet or phrase</td>
                    <td>
                      <code>sigil:keyslot:&lt;kind&gt;</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Folder key</td>
                    <td>Vault key</td>
                    <td>
                      <code>sigil:folder-key:&lt;folder&gt;</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Folder name</td>
                    <td>Folder key</td>
                    <td>
                      <code>sigil:folder-meta:&lt;folder&gt;</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Memory head (title, tags, source, first lines, dates)</td>
                    <td>Folder key</td>
                    <td>
                      <code>sigil:memory-head:&lt;memory&gt;</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Memory body</td>
                    <td>Folder key</td>
                    <td>
                      <code>sigil:memory-body:&lt;memory&gt;</code>
                    </td>
                  </tr>
                  <tr>
                    <td>App name and app secret</td>
                    <td>Vault key</td>
                    <td>
                      <code>sigil:app-meta:&lt;app&gt;</code>, <code>sigil:app-secret:&lt;app&gt;</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Folder key, for one app</td>
                    <td>App wrap key</td>
                    <td>
                      <code>sigil:app-folder-key:&lt;app&gt;:&lt;folder&gt;</code>
                    </td>
                  </tr>
                  <tr>
                    <td>The vault&apos;s private box key</td>
                    <td>Vault key</td>
                    <td>
                      <code>sigil:box-secret</code>
                    </td>
                  </tr>
                  <tr>
                    <td>Your note on a share (who it is for, their public key)</td>
                    <td>Vault key</td>
                    <td>
                      <code>sigil:share-note:&lt;share&gt;</code>
                    </td>
                  </tr>
                  <tr>
                    <td>A search vector kept in the browser</td>
                    <td>Key derived from the vault key</td>
                    <td>
                      <code>sigil:embedding:&lt;model&gt;:&lt;name&gt;</code>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <h3>Sealed boxes</h3>
            <p>
              Data for a vault that is not open (a suggestion, a shared folder key) is sealed to the vault&apos;s X25519 public key:{" "}
              <code>s1.&lt;ephemeral key&gt;.&lt;nonce&gt;.&lt;ciphertext&gt;</code>. A fresh ephemeral key pair is made per message; the shared
              secret goes through HKDF-SHA256 with the ephemeral and recipient public keys as salt and{" "}
              <code>sigil:box:v1:&lt;context&gt;</code> as info, and the result keys XChaCha20-Poly1305 with a random 192-bit nonce and the context as
              associated data. Contexts are <code>proposal:&lt;id&gt;:&lt;app&gt;</code> and <code>share:&lt;id&gt;:&lt;folder&gt;</code>, so a
              box moved to another record does not open. The primitives come from the audited @noble libraries.
            </p>
            <h3>Key derivation</h3>
            <p>
              All derivations use HKDF-SHA256 with the salt <code>sigil/hkdf/v1</code> and a label per purpose:
            </p>
            <ul>
              <li>
                Passkey: PRF evaluated on <code>SHA-256(&quot;sigil/passkey-prf/v1&quot;)</code>, then <code>sigil:kek:passkey</code>.
              </li>
              <li>
                Wallet: a personal_sign signature of a fixed message naming the wallet, then <code>sigil:kek:wallet:&lt;address&gt;</code> for the key
                and <code>sigil:auth:wallet:&lt;address&gt;</code> for the sign-in token.
              </li>
              <li>
                Recovery phrase: the 256-bit entropy of the 24 words, then <code>sigil:kek:phrase</code>, <code>sigil:auth:phrase</code> and{" "}
                <code>sigil:lookup:phrase</code> (which lets the server find the vault).
              </li>
              <li>
                App key <code>sigil_app.&lt;app id&gt;.&lt;secret&gt;</code>: the 32-byte secret, then <code>sigil:auth:app</code> (the bearer token,
                base64url), <code>sigil:wrap:app</code> (the key that opens the app&apos;s folder keys) and <code>sigil:tag:app-box</code> (the key
                of the HMAC-SHA256 tag that vouches for the vault public key to this app).
              </li>
              <li>
                Vectors kept in the browser: the vault key, then <code>sigil:embed-cache:names</code> (HMAC names) and{" "}
                <code>sigil:embed-cache:values</code> (AES-256-GCM).
              </li>
            </ul>
            <p>The server stores the SHA-256 of each sign-in token and app token, never the tokens.</p>
            <h3>Seals</h3>
            <p>
              A read-log leaf is <code>SHA-256(0x00 || data)</code>, where data is the lines <code>sigil-read-v1</code>, entry id, app id, kind,
              memory id, count, time and salt, joined with newlines. The kind is <code>folders</code>, <code>index</code>, <code>read</code>,{" "}
              <code>propose</code> (a suggestion, with its id) or <code>shared</code> (another vault opened a shared folder; the app id is the
              share). Inner nodes are <code>SHA-256(0x01 || min(a, b) || max(a, b))</code>, and an
              unpaired node moves up unchanged. The root of each hour is its seal. The on-chain contract, <code>contracts/src/SigilSeal.sol</code>,
              implements the same rules, so the same proof checks in the browser and on chain.
            </p>
          </section>

          <section id="run-locally" className="doc-section">
            <h2>Run Sigil yourself</h2>
            <p>Sigil is open source. To run the whole site and server on your own machine:</p>
            <CodeBlock code={`git clone ${site.githubUrl}.git\ncd Sigil\nnpm install\nnpm run build\nnpm start`} label="Terminal" />
            <p>
              It serves on <code>http://localhost:3000</code> and keeps its data in <code>web/.data/sigil.db</code>, with the model files in{" "}
              <code>web/.data/models</code>. To run a node for others, see <a href="#nodes">Your own node, and moving</a>. See the repository README for settings and
              tests.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
