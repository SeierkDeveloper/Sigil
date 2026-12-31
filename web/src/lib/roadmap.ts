// The roadmap's stages: what is not built yet, and for a stage in progress what
// of it is already live. Everything built is in the changelog.

export type Horizon = "built" | "now" | "next" | "later" | "vision";

export interface Stage {
  title: string;
  summary: string;
  horizon: Horizon;
  /** What of this stage is already live; shown first, with a filled mark. */
  built?: string[];
  items: string[];
  /** For a stage whose every part is live: the day it was completed. */
  done?: string;
}

export const HORIZON_LABEL: Record<Horizon, string> = { built: "Built", now: "In progress", next: "Next", later: "Later", vision: "Vision" };

export const stages: Stage[] = [
  {
    title: "Ask your whole life",
    horizon: "built",
    done: "5 Dec",
    summary: "Your whole life within reach of one question: the people, projects and places in it, a brief before every meeting, and all of it on your own machine.",
    built: [
      "Ask: one question answered from every folder at once, every sentence linked to the memories it came from (live 24 Nov)",
      "Living timelines of the people, projects and places in your life, found on your device and kept current as your vault changes (live 5 Dec)",
      "A brief before every meeting and decision: what was promised, what changed and what is still open, each line linked to the memories it came from (live 5 Dec)",
      "A fully local mode: a model on your own machine (Ollama, LM Studio or llama.cpp), so nothing leaves it, not even to a model provider (live 5 Dec)",
      "A vault of 100,000 memories opens in under two seconds on a device that has opened it before: titles first from the device's encrypted index, bodies decrypted as you read (live 5 Dec)",
    ],
    items: [],
  },
  {
    title: "A model of you",
    horizon: "built",
    done: "25 Nov",
    summary: "A model of you, learned on your device from only the folders you allow, that writes, ranks and decides the way you do.",
    built: [
      "Lessons in plain words from the folders you choose: how you write, what matters most to you and your limits, each linked to the memories it came from (live 25 Nov)",
      "A small model trained on your device from your own choices, its weights encrypted in your vault and moved with it",
      "Remove any lesson, or roll the whole model back to a date",
      "A score for how well it knows you, measured on choices it did not train on",
      "One model of you for every app: Claude, ChatGPT and Cursor read the same lessons through the connector",
    ],
    items: [],
  },
  {
    title: "A self that acts",
    horizon: "built",
    done: "27 Nov",
    summary: "Your AI self moves from drafts to actions, inside limits you set and can see at all times.",
    built: [
      "Limits for acting on payments to listed recipients within the wallet's caps, replies to contacts you list and meetings in your free hours, with everything past a limit waiting in Work",
      "A receipt for everything it does on its own, signed by its key and sealed with the hour, checked on the verify page",
      "Its wallet run from the vault, where you register, create, fund, set the rules on chain, freeze and withdraw from your own wallet, with the registry of selves live on chain",
      "Runs your inbox and calendar end to end, with thresholds for whom it answers, what about, how many a day, how long a meeting may be and what it never touches",
      "Negotiates times, prices and terms within ranges you set, and stops to ask at the edge of them with the whole thread and what it would say next",
      "AI apps with their own mail or calendar access ask it first through the connector: allowed, waiting for you, or refused, with a signed receipt for what they did",
    ],
    items: [],
  },
  {
    title: "Proofs that show nothing",
    horizon: "built",
    done: "2 Dec",
    summary: "Zero-knowledge proofs, so you can prove a fact about your life to anyone without showing the life behind it.",
    built: [
      "Age, membership and any field of a memory, proved without revealing the value: a date or an age, a number, one of a list and a team space, each a zero-knowledge proof made in your browser and checked by anyone (live 28 Nov)",
      "Apps ask a question and receive a proof as the answer, never the data: you see who asks, what and why, answer in your browser or say no, and the proof answers that one request alone (live 30 Nov)",
      "History length, proved without revealing the first sealed hour: one sealed hour from before the day is shown, the latest one, so nothing says how much further back your history goes (live 1 Dec)",
      "A continuous life from years of sealed history, with no biometrics and no document scan: a short chain of sealed hours, never more than the gap apart and never your first, shows you kept your vault month after month (live 1 Dec)",
      "Privacy scores shared between owners as proofs, so you learn how an app behaves without anyone sharing a log: each one signed by a key made for that app alone, checked against the sealed log, one per vault and app, adding up on App scores (live 2 Dec)",
    ],
    items: [],
  },
  {
    title: "The network of selves",
    horizon: "built",
    done: "11 Dec",
    summary: "AI selves find each other for work, teams and deals, and nobody has to expose a vault to be found.",
    built: [
      "Private matching: two selves compare lists and each sees only what both hold, nothing else, by a private set intersection run on the two devices (live 6 Dec)",
      "Sealed reputation: built only from signed agreements and the other side's verdict, kept or broken, each verdict sealed and chained to the one before so none can be left out, carried as one file any node checks without seeing a word of the agreements (live 8 Dec)",
      "Encrypted rooms: many selves meet at once, every message encrypted on the device that writes it and signed by its vault, a new room key each time someone joins, leaves or is removed, and every owner holding the transcript in their own vault (live 11 Dec)",
      "Introductions your self makes for you, ranked by fit, sent only with your yes: cards compared blinded among the vaults that opt in, the fit counted on your device from what each looks for, what each is and sealed reputation, a suggestion that names nobody, the other side's yes before either learns who the other is, a no never shown to the one who asked, and an encrypted room for the two on a yes from both (live 11 Dec)",
    ],
    items: [],
  },
  {
    title: "Recovery and inheritance",
    horizon: "built",
    done: "17 Dec",
    summary: "You never lose your vault, and the people you choose never lose you.",
    built: [
      "Recovery through people you trust: any three of five bring your vault back, none of them can open it alone (live 13 Dec)",
      "Your legacy self speaks in your voice and style to the people you chose, from what you left for them: words written for each person and sealed to that person alone, your voice counted in your browser from your own writing, and every answer sealed into your read log (live 15 Dec)",
      "Time capsules: memories and messages that open on a date, at an age or on an event you define, for yourself or for people you choose, sealed in your browser under a key kept nowhere readable, held back by the node until the day comes or opened only when the people you asked confirm, and every opening sealed into your read log (live 16 Dec)",
      "A last instruction set: what is deleted, what is kept, what is passed on, carried out by the network: decided per folder or memory and signed by your vault, carried out by the node when your legacy plan is released and only as you signed it, what is passed on sealed in your browser to each person's vault key, and every deletion and hand-over sealed into your read log (live 17 Dec)",
    ],
    items: [],
  },
  {
    title: "Memory for organisations",
    horizon: "built",
    done: "22 Dec",
    summary: "The same keys and seals for companies and their fleets of agents.",
    built: [
      "A company memory with roles, where every read by a person or an agent is sealed: an owner, admins, members, read-only members and agents, each folder with a key of its own sealed in the browser only to the roles that may read it, every folder listed and every memory opened written to the organisation's read log and sealed with the hour, and a new key for whatever a removed member could read (live 19 Dec)",
      "Agent fleets that share one memory, with handoffs, budgets and a full audit trail: agents grouped around the folders you choose, tasks sealed to the agent that gets them and signed by the one that sends them, reads and writes a day counted by the node before it answers, a pause that holds from the next request, and every read, write, handoff, refusal and pause sealed with the hour (live 22 Dec)",
      "Requests to see or delete a person's data answered from the vault in one step, with a sealed receipt: the folders searched in your browser, what was found read and chosen by you, then a file for the person or a deletion that happens whole or not at all, and a signed receipt the person can check without an account (live 22 Dec)",
    ],
    items: [],
  },
  {
    title: "Everywhere you are",
    horizon: "now",
    summary: "Sigil in every device you carry and every place you live, without a central server in the middle.",
    built: [
      "Your own devices sync directly with each other: devices of one vault that are open on the same network exchange changes over a direct, encrypted connection, and the node only introduces them with a sealed note it cannot read or change. With the node away they connect by a code, changes made offline wait sealed on the device and reach the node once, and when two devices changed the same memory the version that did not win is kept (live 25 Dec)",
      "Live memory: agents and apps hear of a change wherever they run, on your own computer or a server, and the right agent wakes by itself with an instruction the node cannot read. What one agent writes can wake the next, in a chain the node counts and ends, and every wake is in your read log (live 31 Dec)",
    ],
    items: [
      "Native apps for phones, computers and watches",
      "Glasses and wearables that capture hands-free into the inbox, sealed on the device",
      "Car and home: your self knows where you are going and what the house needs, within the rules you set",
    ],
  },
  {
    title: "A network nobody can switch off",
    horizon: "vision",
    summary: "Your sealed data kept by many independent nodes, so Sigil outlives any company, including ours.",
    items: [
      "Nodes keep encrypted, erasure-coded copies of each other's vaults, so losing any node loses nothing",
      "Proofs that every copy is still held, checked by the network every hour",
      "The protocol governed by the people who run nodes and the people who use them",
    ],
  },
  {
    title: "The memory economy",
    horizon: "vision",
    summary: "What you know and what your self can do become things you can offer, on your terms.",
    items: [
      "Licensed knowledge packs and paid sessions with expert selves, priced by their owners",
      "Your data offered at your price, for a purpose you approve, revoked when you say",
      "Sigil's own memory model, trained only on what people chose to share",
      "The network token, paid for network fees and burned on use",
    ],
  },
];
