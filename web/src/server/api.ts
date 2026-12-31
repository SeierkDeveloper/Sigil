// The whole HTTP API in one router. app/api/[...path]/route.ts hands every
// request here, and the tests call it directly with plain Request objects.
//
// Two kinds of callers:
//   the vault page   -> session cookie, same-origin checked
//   a connected app  -> "Authorization: Bearer <app token>", reads and suggestions only, every call logged

import { recordRequest } from "./serverhours";
import { statsDetail } from "./statsdetail";
import { z } from "zod";
import {
  AI_SITE_IDS,
  isAiSite,
  type AiSite,
  type SiteRules,
  isBoxPublicKey,
  isEnvelope,
  DIRECT_LIMITS,
  isDirectIntro,
  isDirectPublicKey,
  tokenHash,
  isHandle,
  isMeetBox,
  isMatchStep,
  isRoomStep,
  isIntroStep,
  isRelayBox,
  isSealed,
  isSettingName,
  isSigningKey,
  isSpaceKind,
  isSpaceRole,
  isOrgAccess,
  isOrgBudget,
  isOrgRole,
  type OrgBudget,
  type OrgFolderAccess,
  type OrgRole,
  LIVE,
  WAKE_KINDS,
  BUNDLE_FORMAT,
  PUBLIC_MAX_PER_VISITOR,
  randomId,
  CAPTURE_PER_MINUTE,
  CAPTURE_TEXT_LIMIT,
  MOVE_MAX_DAYS,
  type VaultBundle,
} from "@sigil/core";
import { dataFile, getDb, tx, vaultStamp, type Db } from "./db";
import { snapshotStatus } from "./snapshots";
import { currentVersion, pinVersion, pinsOf, versionFor } from "./versions";
import {
  APP_REQUESTS,
  checkPass,
  claimHolder,
  endPass,
  holderChallenge,
  holderStatus,
  newPass,
  previewChallenge,
  previewHolder,
  setPassByWallet,
  includedAnswer,
  linkHolder,
  refreshHolder,
  tierOf,
  unlinkHolder,
  VISITOR_QUESTIONS,
} from "./holders";
import { askReadySelf, QUESTION_CHARS, readySelf } from "./readyself";
import { linkOwner } from "./self";
import { serverConfig } from "./config";
import {
  addKeyslot,
  appByToken,
  appFolders,
  appSites,
  appIndex,
  appRead,
  createApp,
  createFolder,
  createSession,
  createUser,
  deleteAccount,
  deleteApp,
  deleteFolder,
  deleteMemories,
  deleteSession,
  HttpError,
  keyslotByToken,
  keyslotForPasskey,
  listApps,
  listFolders,
  listKeyslots,
  listLog,
  listMemories,
  listMemoryHeads,
  memoryBodies,
  logEntry,
  logRead,
  purgeExpired,
  putMemories,
  setDeleteAfter,
  removeKeyslot,
  renameFolder,
  revokeApp,
  sessionUser,
  setGrants,
  setAppSites,
  siteFolders,
  userExists,
  vaultUsage,
  type AppAuth,
} from "./store";
import { appInbox, appInboxStates, approveProposal, createCapture, createProposal, getBoxKey, listProposals, rejectProposal, setAppInbox, setBoxKey } from "./inbox";
import { acceptShare, createShare, leaveShare, listIncoming, listOutgoing, rotateFolder } from "./shares";
import {
  answerQuestion,
  askQuestion,
  createLink,
  deleteLink,
  deleteSetting,
  listLinks,
  listSettings,
  logSelfAnswer,
  MAX_LINK_USES,
  MAX_PER_HOUR,
  pendingFor,
  publicLink,
  putSetting,
  questionStatus,
  revokeLink,
  selfAppIds,
  selfForApp,
  setSelfApp,
} from "./self";
import { getSeal, listSeals, proofFor, proofForLeaf, publicStats, sealPending, sealQueue, sealStats } from "./seal";
import { sealSignatures, sealSigningInfo, signedHours } from "./sealsign";
import { anchorStatus } from "./anchor";
import {
  assertNotCrossSite,
  assertSameOrigin,
  clearSessionCookie,
  clientIp,
  errorResponse,
  getCookie,
  json,
  rateLimit,
  readJson,
  SESSION_COOKIE,
  sessionCookie,
  siteOrigin,
} from "./http";
import { authenticationOptions, registrationOptions, verifyAuthentication, verifyRegistration } from "./webauthn";
import {
  answerInvite,
  bundleFor,
  cancelPlan,
  checkIn,
  dismissMissed,
  inviteFor,
  logLegacyAsk,
  markActive,
  markOpened,
  ownerPlan,
  passShare,
  releasedFolders,
  requestRelease,
  savePlan,
  trustedPlans,
} from "./legacy";
import { capsuleContent, capsuleViews, confirmCapsule, discardCapsule, keptCapsule, markCapsuleOpened, saveCapsule, setCapsuleClockAhead } from "./capsules";
import { handoverFolders, handoverFor, instructionViews, keptHandover, markHandoverOpened, revokeInstructions, saveInstructions } from "./instructions";
import { deviceSlot, findPairing, logDeviceStep, openPairing, pairingById, pickUp, revokeDevice, sendToDevice } from "./devices";
import { dropKept, enrolDirectDevice, FLUSH_ITEMS, flushDirect, listDirectDevices, listKept, pollDirect, postIntro, removeDirectDevice, versionsOf } from "./direct";
import { agentForget, agentOf, agentProfile, agentRemember, assertTool, createAgent, leaveHandoff, listAgents, ownerHandoffs, pendingHandoffs, pickHandoffs, updateAgent } from "./agents";
import { acceptSpace, addMember, agentSpaceIds, agentSpaces, createSpace, deleteSpace, deleteSpaceMemories, memberFor, putSpaceMemories, rotateSpace, setRole, vaultSpaces } from "./spaces";
import { answerRequest, gateRead, listRequests, requestAccess, setProtected, takeApproval, useApproval } from "./protect";
import { addSource, appSources, listSources, pauseSource, removeSource, saveAppSource, saveSource, setSourceApp, syncDelete, syncWrite } from "./sync";
import {
  answerPublic,
  appPublicSelf,
  askPublic,
  deletePublicSelf,
  hideAnswer,
  ownerItems,
  ownerPublicSelf,
  publicItem,
  publicPage,
  publicPending,
  publicQuestionStatus,
  publishItems,
  savePublicSelf,
  visitorOf,
} from "./public";
import { acceptMeet, addTurn, declineMeet, invite, listMeets, meetsWaiting, removeMeet, stopMeet } from "./meets";
import { answerMatch, declineMatch, finishMatch, inviteMatch, listMatches, matchesToFinish, removeMatch, stopMatch } from "./matches";
import { acceptRoom, addRoomEntry, declineRoom, inviteToRoom, listRooms, openRoom, removeRoom, roomEntries, setRoomBox, withdrawInvite } from "./rooms";
import {
  approveWithCode,
  approveWithVault,
  cancelRequest,
  heldByCode,
  openRequest,
  openSlot,
  recoveryView,
  removeDeal,
  requestStatus,
  saveDeal,
  withdrawRequest,
} from "./recovery";
import {
  acceptIntro,
  answerCompare,
  askCompare,
  comparesToAnswer,
  comparesToFinish,
  declineIntro,
  dismissIntro,
  finishCompare,
  getIntroCard,
  introCandidates,
  linkIntroRoom,
  listIntros,
  putIntroCard,
  removeIntro,
  sendIntro,
  setIntroBox,
  withdrawIntro,
} from "./intros";
import { getIdentity, publicStatement, putStatement, setSelfKey, withdrawStatement } from "./identity";
import { createDraft, deleteDraft, listDrafts, logLesson, updateDraft } from "./work";
import { addReceipt, deleteReceipt, listReceipts } from "./receipts";
import { actAppIds, actForApp, actingForApp, aloneSince, createAct, createActForApp, decideAct, deleteAct, finishAct, finishActForApp, listActs, setActApp } from "./acting";
import { createDisclosure, deleteDisclosure, disclosureAnchor, listDisclosures, MAX_PROOF_BYTES, publishDisclosure, publishedDisclosure, spaceJoinEntry, unpublishDisclosure, updateDisclosureBox } from "./disclose";
import { answerProofRequest, createProofRequest, deleteProofRequest, denyProofRequest, listProofRequests, proofRequestForApp } from "./proofrequests";
import { MAX_SCORE_PROOF_BYTES, myScores, scorePicture, scoreStatus, shareScore, sharedScoreProof, withdrawScore } from "./scores";
import { cardOpens, openPublicCard, ownerCard, putCard, revokeCard } from "./emergency";
import { agreementSeal, declineAgreement, listAgreements, peerSigningKey, proposeAgreement, removeAgreement, signAgreementRow } from "./agreements";
import { giveVerdict, publicHead, remoteReputation, reputationEntries, verdictTask } from "./reputation";
import { deletePack, listPacks, logFollow, packVersions, publicPack, publishPack } from "./packs";
import { backfillPresence, deleteCertificate, getCertificate, listCertificates, MAX_CERT_BYTES, MAX_CERT_HOURS, presenceAnchors, presenceCounts, presenceProofs, presenceTask, publishCertificate, recordPresence, rootsFor, setSignKey } from "./life";
import { bundleBody, importBundle } from "./bundles";
import { appBackup, backupAppIds, listRuns, recordAppRun, recordRun, setBackupApp } from "./backups";
import { assertNotMoved, cancelMove, fetchMove, fetchRemote, finishMove, health, notifyOldNode, recordArrival, remoteOrigin, sendMove, startMove, vaultNodes } from "./nodes";
import { captureByToken, captureInto, captureText, captureVaultKey, createCaptureKey, listCaptureKeys, revokeCaptureKey, type CaptureAuth } from "./captures";
import { askInSession, book, closeSession, ownerSessions, publicOffer, saveOffer, sessionQuestionStatus, sessionStatus } from "./sessions";
import { addHeir, leaveSpace, removeHeir, setSpaceProofTag, spaceProofTag } from "./spaces";
import { ackLive, assertLive, deleteRule, finishWake, isPaused, liveView, pauseApp, readyWake, saveRule, setChanges, startWake } from "./live";
import { connectionsOf, nudgeLive, openLive, pumpLive } from "./livehub";
import { acceptOrg, agentOrgs, changeOrg, createOrg, createOrgFolder, deleteOrg, deleteOrgFolder, deleteOrgMemories, inviteOrgMember, leaveOrg, orgFolderIndex, orgLogList, orgLogProof, orgRead, putOrgMemories, vaultOrgs } from "./orgs";
import { agentHandoffs, answerOrgHandoff, openOrgHandoffFor, orgHandoffs, pauseOrgAgent, pauseOrgFleet, sendOrgHandoff, setOrgBudget } from "./orgfleets";
import { answerOrgRequest, forgetOrgRequest, openOrgRequest, orgRequests, searchOrgFolder, withdrawOrgRequest } from "./orgrequests";
import { immuneRounds } from "./immune";
import { telegramRoutes } from "./telegram/routes";
import { frozenAt, notifyAgent } from "./telegram/features";
import { getClaim, getRecord, getToken, isAddress, lookupToken } from "./kept";
import { readGrowth } from "./growth";
import { addPromises, adminState, assertLockers, approveClaim, approvePromise, createClaim, hideToken, keptTick, rejectClaim, rejectPromise, revokeToken, runClaimCheck, withdrawnOf, withdrawPromise } from "./keptflow";
import { alertsOf, statusOf, checkLink, claimByKey, follow, followerCount, getUpdate, linksOf, newClaimKey, officialList, postUpdate, setLinks, setWallets, unfollow, updatesOf, vapidKeys, walletsOf } from "./keptwatch";
import { promiseView, promisesFor, tokenScore } from "./keptchain";
import { KEPT_FILE } from "./keptproof";
import { checksFor, queuePlace } from "./keptv3";
import { sellLine, xrayLine } from "./keptsafety";
import { insiderLine } from "./keptinsiders";
import { bondInfo, bondsOf, bondTotals, promiseHash } from "./keptbond";
import { confirmPreclaim, getPreclaim, preclaimOf, startPreclaim } from "./keptprelaunch";
import { dismissThreat, reportHandle, threatsOf } from "./keptradar";
import { registryConfig } from "./keptclean";
import { liveState } from "./keptlive";
import {
  ADMIN_COOKIE,
  adminConfigured,
  adminCodeMatches,
  adminCookie,
  adminPasskey,
  assertAdmin,
  closeAdminSession,
  openAdminSession,
  saveAdminPasskey,
  updateAdminCounter,
} from "./keptadmin";
import { adminAuthenticationOptions, adminRegistrationOptions, verifyAdminAuthentication, verifyAdminRegistration } from "./webauthn";

// ---------------------------------------------------------------- input shapes

const id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "Invalid id");
const envelope = (max: number) => z.string().max(max).refine(isEnvelope, "Expected encrypted data");
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "Invalid token");
const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "Invalid wallet address")
  .transform((a) => a.toLowerCase());
const lookupId = z.string().regex(/^[0-9a-f]{32}$/, "Invalid recovery id");

const folderShape = z.object({ id, meta: envelope(4096), wrappedKey: envelope(256) });
const isoTime = z.string().max(40).refine((v) => Number.isFinite(Date.parse(v)), "Expected a time");
const memoryShape = z.object({ id, folderId: id, head: envelope(64_000), body: envelope(3_000_000), deleteAfter: isoTime.nullable().optional() });
const grantShape = z.object({ folderId: id, wrappedKey: envelope(256) });
const appShape = z.object({
  id,
  meta: envelope(4096),
  secret: envelope(256),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  grants: z.array(grantShape).max(200),
});
const recoveryShape = z.object({ lookupId, authToken: token, wrappedKey: envelope(256) });
const boxPublicKey = z.string().refine(isBoxPublicKey, "Expected a vault public key");
const sealed = (max: number) => z.string().max(max).refine(isSealed, "Expected a sealed box");
const boxShape = z.object({ publicKey: boxPublicKey, wrappedSecret: envelope(256) });
const vaultInitShape = z.object({ wrappedKey: envelope(256), recovery: recoveryShape, folder: folderShape, box: boxShape.optional() });
const tagShape = z.string().regex(/^[0-9a-f]{64}$/, "Invalid tag");
const relay = (max: number) => z.string().max(max).refine(isRelayBox, "Expected a relay box");
const linkShape = z.object({
  id,
  publicKey: boxPublicKey,
  intro: envelope(4096),
  ownerBox: envelope(128 * 1024),
  appId: id.nullable().optional(),
  appBox: envelope(128 * 1024).nullable().optional(),
  expiresAt: isoTime,
  maxUses: z.number().int().min(1).max(MAX_LINK_USES),
  perHour: z.number().int().min(1).max(MAX_PER_HOUR),
  voice: z.boolean().optional(),
});
const answerShape = z.object({ sealed: relay(64 * 1024), note: sealed(128 * 1024), cited: z.number().int().min(0).max(50) });
const hexTag = z.string().regex(/^[0-9a-f]{64}$/, "Invalid tag");
const personShape = z.object({
  id,
  publicKey: boxPublicKey.nullable(),
  folderIds: z.array(id).max(200),
  self: z.boolean(),
  share: sealed(4096).nullable(),
  bundle: sealed(256 * 1024).nullable(),
  note: sealed(16 * 1024).nullable(),
  inviteIntro: envelope(2048).nullable(),
});
const planShape = z.object({
  id,
  epoch: z.number().int().min(1).max(1_000_000),
  threshold: z.number().int().min(1).max(12),
  periodDays: z.number().int().min(30).max(730),
  check: hexTag,
  release: hexTag,
  // The owner's record holds what they wrote for each person (up to 6000 characters each, for up to twelve people), encrypted under the vault key.
  ownerBox: envelope(512 * 1024),
  people: z.array(personShape).min(1).max(12),
});
const capsuleShape = z.object({
  id,
  lock: z.enum(["time", "legacy", "people"]),
  opensAt: isoTime.nullable(),
  threshold: z.number().int().min(1).max(9).nullable(),
  openHash: hexTag,
  ownerBox: envelope(64 * 1024),
  // A message of up to 20,000 characters and copies of up to forty memories, under the capsule key.
  content: envelope(4 * 1024 * 1024),
  recipients: z.array(z.object({ id, publicKey: boxPublicKey, note: sealed(16 * 1024), keyBox: sealed(1024).nullable() })).min(1).max(12),
  confirmers: z.array(z.object({ id, publicKey: boxPublicKey, share: sealed(16 * 1024) })).max(9),
});
const instructionsShape = z.object({
  id,
  epoch: z.number().int().min(1).max(1_000_000),
  // The signed directive: ids, actions, public keys and hashes for up to 600 decisions and twelve people.
  directive: z.string().min(2).max(256 * 1024),
  signingKey: token,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/, "Invalid signature"),
  ownerBox: envelope(512 * 1024),
  // Per person: folder keys and copies of up to forty single memories, sealed to their vault key.
  heirs: z.array(z.object({ id, publicKey: boxPublicKey, handover: sealed(2 * 1024 * 1024) })).max(12),
});
const recoveryHolderShape = z.object({
  id,
  kind: z.enum(["vault", "code"]),
  publicKey: boxPublicKey.nullable(),
  auth: token.nullable(),
  sealed: z.string().max(8 * 1024).refine((v) => isSealed(v) || isEnvelope(v), "Expected a sealed piece"),
});
const recoveryDealShape = z.object({
  id,
  epoch: z.number().int().min(1).max(1_000_000),
  threshold: z.number().int().min(2).max(9),
  check: hexTag,
  lookupId,
  authToken: token,
  wrappedKey: envelope(256),
  ownerBox: envelope(16 * 1024),
  holders: z.array(recoveryHolderShape).min(3).max(9),
});
const recoveryYesShape = z.object({ requestId: id, publicKey: boxPublicKey, sealed: sealed(8 * 1024) });
const modeGrant = z.object({ folderId: id, wrappedKey: envelope(256), mode: z.enum(["read", "write"]).optional() });
const agentRulesShape = z.object({ remember: z.boolean(), recall: z.boolean(), forget: z.boolean(), handoff: z.boolean() });
const signKey = z.string().refine(isSigningKey, "Expected a signing key");
const spaceRole = z.string().refine(isSpaceRole, "Expected read, write or admin");
const memberShape = z.object({
  id,
  kind: z.enum(["vault", "agent"]),
  publicKey: boxPublicKey,
  role: spaceRole,
  sealedKey: sealed(1024),
  tag: hexTag,
  label: envelope(1024),
  appId: id.nullable().optional(),
});
const spaceMemoryShape = z.object({ id, folderId: id, head: envelope(64_000), body: envelope(3_000_000) });
const orgRole = z.custom<OrgRole>(isOrgRole, "Expected owner, admin, member, reader or agent");
const orgAccess = z.custom<OrgFolderAccess>(isOrgAccess, "Expected a folder rule");
const orgFolderKey = z.object({ memberId: id, sealedKey: sealed(1024) });
const orgMemberShape = z.object({
  id,
  kind: z.enum(["vault", "agent"]),
  publicKey: boxPublicKey,
  role: orgRole,
  sealedKey: sealed(1024),
  tag: hexTag,
  label: envelope(1024),
  appId: id.nullable().optional(),
  folderKeys: z.array(z.object({ folderId: id, sealedKey: sealed(1024) })).max(40),
});
const orgChangeShape = z.object({
  remove: z.array(id).max(100),
  roles: z.array(z.object({ id, role: orgRole, tag: hexTag })).max(100),
  access: z.array(z.object({ folderId: id, access: orgAccess, accessTag: hexTag })).max(40),
  folders: z.array(z.object({ id, epoch: z.number().int().min(2).max(1_000_000), meta: envelope(4096), memories: z.array(spaceMemoryShape).max(2000), keys: z.array(orgFolderKey).max(100) })).max(40),
  keys: z.array(z.object({ folderId: id, memberId: id, sealedKey: sealed(1024) })).max(4000),
  org: z
    .object({
      epoch: z.number().int().min(2).max(1_000_000),
      meta: envelope(4096),
      members: z.array(z.object({ id, sealedKey: sealed(1024), tag: hexTag, label: envelope(1024) })).min(1).max(100),
      former: z.array(z.object({ id, label: envelope(1024) })).max(2000),
      access: z.array(z.object({ folderId: id, accessTag: hexTag })).max(40),
    })
    .nullable(),
  fleets: z
    .object({
      was: hexTag.nullable(),
      tag: hexTag,
      list: z.array(z.object({ id, meta: envelope(1024).optional(), agents: z.array(id).max(100), folders: z.array(id).max(40) })).max(20),
    })
    .nullable()
    .optional(),
});
const orgBudgetShape = z.custom<OrgBudget>(isOrgBudget, "Expected whole numbers of reads and writes a day, or no limit");
const orgScopeShape = z.union([z.object({ kind: z.literal("agents") }).strict(), z.object({ kind: z.literal("agent"), id }).strict(), z.object({ kind: z.literal("fleet"), id }).strict()]);
const orgHandoffShape = z.object({ statement: z.string().min(2).max(16 * 1024), signingKey: signKey, signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/, "Expected a signature"), sealed: sealed(160 * 1024) });
/** Something about a request, sealed to each of the owner and admins. */
const orgNamesShape = z.array(z.object({ memberId: id, sealed: sealed(64 * 1024) })).min(1).max(100);
const requesterShape = z.union([id, z.literal("self")]);
const publicItemShape = z.object({ id, title: z.string().max(300), body: z.string().max(20_000), tags: z.array(z.string().max(48)).max(32), editedAt: isoTime });
const wallShape = z.object({ question: z.string().max(2000), answer: z.string().max(4000), sources: z.array(z.object({ id, title: z.string().max(300) })).max(12) });
const meetBox = z.string().max(16 * 1024).refine(isMeetBox, "Expected a meet box");
const matchStep = z.string().max(16 * 1024).refine(isMatchStep, "Expected a match step");
const roomStep = z.string().max(4000).refine(isRoomStep, "Expected a room invite");
const introStep = z.string().max(16 * 1024).refine(isIntroStep, "Expected an introduction step");
const hex32 = z.string().regex(/^0x[0-9a-f]{64}$/, "Expected a 32-byte hash");
const evmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Expected an address");
const edSignature = z.string().regex(/^[A-Za-z0-9_-]{86}$/, "Expected a signature");
const pairingCodeShape = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/, "Invalid code");
const sha256Shape = z.string().regex(/^[0-9a-f]{64}$/, "Expected a hash");
// The bundle's own checks (form, hash, signature, restore statement) run in importBundle; this only rejects what is plainly not one.
const bundleShape = z.custom<VaultBundle>((v) => {
  const b = v as Partial<VaultBundle> | null;
  return !!b && typeof b === "object" && b.format === BUNDLE_FORMAT && b.version === 1 && !!b.body && typeof b.hash === "string";
}, "Expected a Sigil vault bundle");
const signInShape = z.object({ kind: z.enum(["wallet", "phrase"]), ref: z.string().min(8).max(200), authToken: token });
const runShape = z.object({ id, hash: hex32Shape(), size: z.number().int().min(0).max(1e10), record: z.string().max(64 * 1024).refine(isSealed, "Expected a sealed box"), places: z.number().int().min(0).max(20) });
function hex32Shape() {
  return z.string().regex(/^0x[0-9a-f]{64}$/, "Expected a 32-byte hash");
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new HttpError(400, `Invalid request: ${issue.path.join(".") || "body"}: ${issue.message}`, "invalid");
  }
  return r.data;
}

const KB = 1024;
const MB = 1024 * KB;

// ---------------------------------------------------------------- context

interface Ctx {
  req: Request;
  db: Db;
  method: string;
  path: string[];
  url: URL;
}

function userOf(ctx: Ctx): string {
  const userId = sessionUser(ctx.db, getCookie(ctx.req, SESSION_COOKIE));
  if (!userId) throw new HttpError(401, "Please sign in to your vault.", "signed_out");
  assertNotCrossSite(ctx.req);
  if (ctx.method !== "GET") assertSameOrigin(ctx.req);
  // Any vault action counts as alive for the owner's legacy plan.
  markActive(ctx.db, userId);
  return userId;
}

function appOf(ctx: Ctx): AppAuth {
  const header = ctx.req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+([A-Za-z0-9_-]{43})$/.exec(header.trim());
  rateLimit(`app-ip:${clientIp(ctx.req)}`, 600, 60_000);
  const auth = m ? appByToken(ctx.db, m[1]) : null;
  if (!auth) throw new HttpError(401, "This app key was revoked or does not exist. Create a new one in your Sigil vault.", "app_revoked");
  assertNotMoved(ctx.db, "vault", auth.userId);
  // Paused by its owner: the key opens nothing until they let it go on.
  if (isPaused(ctx.db, auth.appId)) throw new HttpError(403, "The owner paused this app. It can go on when they resume it in their vault.", "app_paused");
  rateLimit(`app:${auth.appId}`, APP_REQUESTS[tierOf(ctx.db, auth.userId) ?? "none"], 60_000);
  return auth;
}

/** A capture key's device: write-only into the inbox. */
function captureOf(ctx: Ctx): CaptureAuth {
  const header = ctx.req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+([A-Za-z0-9_-]{43})$/.exec(header.trim());
  rateLimit(`capture-ip:${clientIp(ctx.req)}`, 120, 60_000);
  const auth = m ? captureByToken(ctx.db, m[1]) : null;
  if (!auth) throw new HttpError(401, "This capture key was revoked or does not exist. Make a new one in your Sigil vault, under Devices.", "capture_revoked");
  assertNotMoved(ctx.db, "vault", auth.userId);
  rateLimit(`capture:${auth.id}`, CAPTURE_PER_MINUTE, 60_000);
  return auth;
}

/** The bearer of a session link. */
function sessionBearer(ctx: Ctx): string {
  const m = /^Bearer\s+([A-Za-z0-9_-]{43})$/.exec((ctx.req.headers.get("authorization") ?? "").trim());
  if (!m) throw new HttpError(401, "This session link is not complete. Open it again from where you saved it.", "no_session");
  return m[1];
}

function signedIn(ctx: Ctx, userId: string, body: Record<string, unknown>, keyslotId: string | null = null): Response {
  // A vault that moved to another node signs in there now.
  assertNotMoved(ctx.db, "vault", userId);
  markActive(ctx.db, userId);
  const sessionToken = createSession(ctx.db, userId, keyslotId);
  return json({ userId, ...body }, 200, { "set-cookie": sessionCookie(ctx.req, sessionToken, serverConfig.sessionDays * 86400) });
}

function authLimit(ctx: Ctx) {
  rateLimit(`auth:${clientIp(ctx.req)}`, 40, 60_000);
}

/** After a lockdown the AI self answers and acts on nothing until the owner unfreezes it in the vault. */
function assertNotFrozen(ctx: Ctx, userId: string): void {
  if (frozenAt(ctx.db, userId)) throw new HttpError(423, "This vault's AI self is frozen after a lockdown. Its owner can unfreeze it in the vault, under Telegram.", "frozen");
}

// ---------------------------------------------------------------- routes

type Handler = (ctx: Ctx, params: string[]) => Promise<Response> | Response;
const routes: [string, string, Handler][] = [];
const route = (method: string, pattern: string, handler: Handler) => routes.push([method, pattern, handler]);

// ---- public

const STARTED_AT = Date.now();

route("GET", "status", (ctx) => {
  const anchor = anchorStatus();
  // The seal job runs here too, so the page that shows this always shows a finished job or a real fault.
  let job: "ok" | "off" | "failed" = serverConfig.sealsEnabled ? "ok" : "off";
  try {
    sealPending(ctx.db);
  } catch {
    job = "failed";
  }
  const queue = sealQueue(ctx.db);
  if (job === "ok" && queue.overdue > 0) job = "failed";
  purgeExpired(ctx.db);
  return json({
    ok: true,
    time: new Date().toISOString(),
    upSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
    database: "ok",
    seals: { enabled: serverConfig.sealsEnabled, periodSeconds: serverConfig.sealSeconds, mode: anchor.mode, job, ...queue, ...sealStats(ctx.db) },
  });
});

// A node's health, for a load balancer, a container's health check, or another node.
route("GET", "health", (ctx) => json({ ...health(siteOrigin(ctx.req)), backup: snapshotStatus(dataFile()) }, 200, { "access-control-allow-origin": "*" }));

// Alex's vault on /vault: ask before signing up. Answered from Alex's memories, no model; each answer is a logged, sealed read.
route("GET", "ready-self", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json(readySelf(ctx.db), 200, { "cache-control": "no-store" });
});

route("POST", "ready-self/ask", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`ready-self:${clientIp(ctx.req)}`, 8, 60_000);
  rateLimit(`ready-self-hour:${clientIp(ctx.req)}`, 60, 3600_000);
  const body = parse(z.object({ question: z.string().trim().min(1).max(QUESTION_CHARS) }), await readJson(ctx.req, 4 * KB));
  return json(askReadySelf(ctx.db, body.question));
});

route("GET", "stats", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json(publicStats(ctx.db));
});

// The numbers behind /stats: every hour of the last day, every day of the last ninety, and how the server answered.
route("GET", "stats/detail", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json(statsDetail(ctx.db, STARTED_AT), 200, { "cache-control": "no-store" });
});

// How far each piece of the site's art is lit, and the public numbers behind it (lib/growth.ts).
route("GET", "growth", async (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json(await readGrowth(ctx.db));
});

/** With signatures=on the list is at most this many seals: a signature is 7,856 bytes, about 16 KB as hex. */
const SIGNED_SEALS_MAX = 50;

route("GET", "seals", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  // The signatures are left out unless asked for: each one is about 16 KB. signed says whether an hour has one.
  const withSignatures = /^(on|1|true)$/i.test(ctx.url.searchParams.get("signatures") ?? "");
  if (withSignatures) rateLimit(`seals-signed:${clientIp(ctx.req)}`, 30, 60_000);
  sealPending(ctx.db);
  const limit = Math.min(Math.max(Number(ctx.url.searchParams.get("limit")) || 24, 1), withSignatures ? SIGNED_SEALS_MAX : 200);
  const anchor = anchorStatus();
  const seals = listSeals(ctx.db, limit);
  return json({
    mode: anchor.mode,
    periodSeconds: serverConfig.sealSeconds,
    chain: chainInfo(),
    pq: sealSigningInfo(),
    seals: withSignatures ? signed(ctx.db, seals) : flagged(ctx.db, seals),
  });
});

/** The seals with whether each one is signed, without the signatures. */
function flagged<T extends { hour: number }>(db: Db, seals: T[]): (T & { signed: boolean })[] {
  const has = signedHours(db, seals.map((s) => s.hour));
  return seals.map((s) => ({ ...s, signed: has.has(s.hour) }));
}

/**
 * The seals with their post-quantum signature, the 96-byte message it signs and the public key it was
 * made with, as kept with the seal (null when an hour is not signed yet).
 */
function signed<T extends { hour: number }>(
  db: Db,
  seals: T[],
): (T & { signed: boolean; pqSignature: string | null; pqMessage: string | null; pqPublicKey: string | null })[] {
  const sigs = sealSignatures(db, seals.map((s) => s.hour));
  return seals.map((s) => {
    const sig = sigs.get(s.hour);
    return { ...s, signed: !!sig, pqSignature: sig?.signature ?? null, pqMessage: sig?.message ?? null, pqPublicKey: sig?.publicKey ?? null };
  });
}

/** Where a browser can read the anchored roots itself: only when anchoring is on and a public read address is set. */
function chainInfo(): { contract: string; rpcUrl: string } | null {
  const a = anchorStatus();
  return a.mode === "anchored" && serverConfig.chainReadRpc ? { contract: a.contract, rpcUrl: serverConfig.chainReadRpc } : null;
}

// Published roots for many hours at once, for checking a life certificate.
route("POST", "seals/roots", async (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  sealPending(ctx.db);
  const body = parse(z.object({ hours: z.array(z.number().int().min(0).max(1e12)).max(MAX_CERT_HOURS) }), await readJson(ctx.req, 512 * KB));
  return json({ roots: rootsFor(ctx.db, body.hours) });
});

// A published life certificate, by its link. Anyone with the link may read it; it holds no content.
route("GET", "certificates/:id", (ctx, [certId]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return new Response(getCertificate(ctx.db, certId), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
});

const sealHour = (value: string) => {
  if (!/^\d{1,12}$/.test(value)) throw new HttpError(400, "Invalid seal number.", "invalid");
  return Number(value);
};

route("GET", "seals/:hour", (ctx, [hour]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  sealPending(ctx.db);
  const seal = getSeal(ctx.db, sealHour(hour));
  if (!seal) throw new HttpError(404, "There is no seal with that number.", "no_seal");
  return json({ mode: anchorStatus().mode, periodSeconds: serverConfig.sealSeconds, pq: sealSigningInfo(), seal: signed(ctx.db, [seal])[0] });
});

// Anyone holding a fingerprint can ask for its proof. The fingerprint is a salted
// hash, so neither the question nor the answer shows what was read, or by whom.
route("GET", "seals/:hour/proof", (ctx, [hour]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  sealPending(ctx.db);
  const leaf = (ctx.url.searchParams.get("leaf") ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(leaf)) throw new HttpError(400, "A fingerprint is 0x followed by 64 hex characters.", "invalid");
  const n = sealHour(hour);
  if (!getSeal(ctx.db, n)) throw new HttpError(404, "There is no seal with that number.", "no_seal");
  const proof = proofForLeaf(ctx.db, n, leaf);
  if (!proof) throw new HttpError(404, "That fingerprint is not part of this seal.", "not_in_seal");
  return json(proof);
});

// ---- session

route("GET", "session", (ctx) => {
  const userId = sessionUser(ctx.db, getCookie(ctx.req, SESSION_COOKIE));
  return json({ signedIn: !!userId && userExists(ctx.db, userId) });
});

route("POST", "auth/logout", (ctx) => {
  assertSameOrigin(ctx.req);
  const t = getCookie(ctx.req, SESSION_COOKIE);
  if (t) deleteSession(ctx.db, t);
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(ctx.req) });
});

// ---- passkey

route("POST", "auth/passkey/register/options", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  return json(await registrationOptions(ctx.db, ctx.req, randomId()));
});

route("POST", "auth/passkey/register", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  const body = parse(z.object({ challengeId: id, response: z.record(z.string(), z.unknown()) }).and(vaultInitShape), await readJson(ctx.req, 64 * KB));
  const { userId, passkey } = await verifyRegistration(ctx.db, ctx.req, body.challengeId, body.response);
  createUser(
    ctx.db,
    {
      primary: { kind: "passkey", ref: passkey.credentialId, wrappedKey: body.wrappedKey },
      recovery: { kind: "phrase", ref: body.recovery.lookupId, authToken: body.recovery.authToken, wrappedKey: body.recovery.wrappedKey },
      folder: body.folder,
      passkey,
    },
    userId,
  );
  if (body.box) setBoxKey(ctx.db, userId, body.box);
  return signedIn(ctx, userId, {});
});

route("POST", "auth/passkey/login/options", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  return json(await authenticationOptions(ctx.db, ctx.req));
});

route("POST", "auth/passkey/login", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  const body = parse(z.object({ challengeId: id, response: z.record(z.string(), z.unknown()) }), await readJson(ctx.req, 64 * KB));
  const { userId, credentialId } = await verifyAuthentication(ctx.db, ctx.req, body.challengeId, body.response);
  const slot = keyslotForPasskey(ctx.db, credentialId);
  if (!slot) throw new HttpError(404, "This passkey is no longer linked to a vault.", "unknown_passkey");
  // The session belongs to the sign-in method that opened it: removing the method ends it.
  return signedIn(ctx, userId, { keyslot: { kind: slot.kind, wrappedKey: slot.wrappedKey } }, slot.id);
});

// ---- wallet

route("POST", "auth/wallet/register", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  const body = parse(z.object({ address, authToken: token }).and(vaultInitShape), await readJson(ctx.req, 64 * KB));
  const userId = createUser(ctx.db, {
    primary: { kind: "wallet", ref: body.address, authToken: body.authToken, wrappedKey: body.wrappedKey },
    recovery: { kind: "phrase", ref: body.recovery.lookupId, authToken: body.recovery.authToken, wrappedKey: body.recovery.wrappedKey },
    folder: body.folder,
  });
  if (body.box) setBoxKey(ctx.db, userId, body.box);
  return signedIn(ctx, userId, {});
});

route("POST", "auth/wallet/login", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  const body = parse(z.object({ address, authToken: token }), await readJson(ctx.req, 8 * KB));
  const slot = keyslotByToken(ctx.db, "wallet", body.address, body.authToken);
  if (!slot) throw new HttpError(404, "No vault opens with this wallet. Create one, or sign in another way.", "unknown_wallet");
  return signedIn(ctx, slot.userId, { keyslot: { kind: slot.kind, wrappedKey: slot.wrappedKey } }, slot.id);
});

// ---- recovery phrase

route("POST", "auth/phrase/login", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  const body = parse(z.object({ lookupId, authToken: token }), await readJson(ctx.req, 8 * KB));
  const slot = keyslotByToken(ctx.db, "phrase", body.lookupId, body.authToken);
  if (!slot) throw new HttpError(404, "No vault opens with this recovery phrase.", "unknown_phrase");
  return signedIn(ctx, slot.userId, { keyslot: { kind: slot.kind, wrappedKey: slot.wrappedKey } }, slot.id);
});

// ---- a paired device: its own secret gives the token and the key that wraps the vault key

route("POST", "auth/device/login", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  const body = parse(z.object({ deviceId: id, authToken: token }), await readJson(ctx.req, 8 * KB));
  const before = deviceSlot(ctx.db, body.deviceId);
  const slot = keyslotByToken(ctx.db, "device", body.deviceId, body.authToken);
  if (!slot) throw new HttpError(404, "This device was removed from the vault. Add it again from a signed-in device.", "unknown_device");
  if (before && !before.lastUsedAt) logDeviceStep(ctx.db, slot.userId, `signed-in-${body.deviceId}`);
  return signedIn(ctx, slot.userId, { keyslot: { kind: slot.kind, wrappedKey: slot.wrappedKey } }, slot.id);
});

// ---- sign-in methods on an open vault

route("GET", "keyslots", (ctx) => json({ keyslots: listKeyslots(ctx.db, userOf(ctx)) }));

route("POST", "keyslots/passkey/options", async (ctx) => {
  const userId = userOf(ctx);
  return json(await registrationOptions(ctx.db, ctx.req, userId));
});

route("POST", "keyslots/passkey", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ challengeId: id, response: z.record(z.string(), z.unknown()), wrappedKey: envelope(256) }), await readJson(ctx.req, 64 * KB));
  const { userId: forUser, passkey } = await verifyRegistration(ctx.db, ctx.req, body.challengeId, body.response);
  if (forUser !== userId) throw new HttpError(400, "This passkey was made for another vault.");
  addKeyslot(ctx.db, userId, { kind: "passkey", ref: passkey.credentialId, wrappedKey: body.wrappedKey }, passkey);
  return json({ keyslots: listKeyslots(ctx.db, userId) });
});

route("POST", "keyslots/wallet", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ address, authToken: token, wrappedKey: envelope(256) }), await readJson(ctx.req, 8 * KB));
  addKeyslot(ctx.db, userId, { kind: "wallet", ref: body.address, authToken: body.authToken, wrappedKey: body.wrappedKey });
  return json({ keyslots: listKeyslots(ctx.db, userId) });
});

route("POST", "keyslots/phrase", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(recoveryShape, await readJson(ctx.req, 8 * KB));
  addKeyslot(ctx.db, userId, { kind: "phrase", ref: body.lookupId, authToken: body.authToken, wrappedKey: body.wrappedKey });
  return json({ keyslots: listKeyslots(ctx.db, userId) });
});

route("DELETE", "keyslots/:id", (ctx, [slotId]) => {
  const userId = userOf(ctx);
  removeKeyslot(ctx.db, userId, slotId);
  return json({ keyslots: listKeyslots(ctx.db, userId) });
});

// ---- the vault

// Asked by an open vault every half minute: has anything changed? It reads two
// numbers, writes nothing, and on purpose does not count as the owner being
// active, so a tab left open never keeps a legacy plan from starting.
route("GET", "vault/changes", (ctx) => {
  const userId = sessionUser(ctx.db, getCookie(ctx.req, SESSION_COOKIE));
  if (!userId) throw new HttpError(401, "Please sign in to your vault.", "signed_out");
  assertNotCrossSite(ctx.req);
  return json(vaultStamp(ctx.db, userId), 200, { "cache-control": "no-store" });
});

/** Bodies asked for in one request, at most. */
const BODIES_PAGE = 500;

route("GET", "vault", (ctx) => {
  const userId = userOf(ctx);
  purgeExpired(ctx.db);
  const inbox = appInboxStates(ctx.db, userId);
  const selfApps = selfAppIds(ctx.db, userId);
  const actApps = actAppIds(ctx.db, userId);
  // ?heads=1: every memory's head without its body, for a fast unlock; the bodies follow from vault/bodies.
  // &since=<time>: heads the device already holds are left out too.
  const headsOnly = ctx.url.searchParams.get("heads") === "1";
  const sinceRaw = ctx.url.searchParams.get("since");
  const since = sinceRaw && Number.isFinite(Date.parse(sinceRaw)) && sinceRaw.length <= 40 ? sinceRaw : null;
  return json({
    folders: listFolders(ctx.db, userId),
    memories: headsOnly ? listMemoryHeads(ctx.db, userId, since) : listMemories(ctx.db, userId),
    ...(headsOnly ? { headsOnly: true } : {}),
    apps: listApps(ctx.db, userId).map((a) => ({ ...a, canPropose: !a.revokedAt && inbox.get(a.id) === true, canAskSelf: !a.revokedAt && selfApps.has(a.id), canAct: !a.revokedAt && actApps.has(a.id) })),
    settings: listSettings(ctx.db, userId),
    askLinks: listLinks(ctx.db, userId),
    keyslots: listKeyslots(ctx.db, userId),
    usage: vaultUsage(ctx.db, userId),
    box: getBoxKey(ctx.db, userId),
    proposals: listProposals(ctx.db, userId),
    shares: { outgoing: listOutgoing(ctx.db, userId), incoming: listIncoming(ctx.db, userId) },
    legacy: ownerPlan(ctx.db, userId),
    trusted: trustedPlans(ctx.db, userId),
    capsules: capsuleViews(ctx.db, userId),
    instructions: instructionViews(ctx.db, userId),
    agents: listAgents(ctx.db, userId),
    spaces: vaultSpaces(ctx.db, userId),
    orgs: vaultOrgs(ctx.db, userId),
    signKey: getSignKeyFor(ctx.db, userId),
    presence: presenceCounts(ctx.db, userId),
    certificates: listCertificates(ctx.db, userId),
    access: listRequests(ctx.db, userId),
    sync: listSources(ctx.db, userId),
    publicSelf: ownerPublicSelf(ctx.db, userId),
    meets: listMeets(ctx.db, userId),
    identity: getIdentity(ctx.db, userId),
    drafts: listDrafts(ctx.db, userId),
    acts: listActs(ctx.db, userId),
    disclosures: listDisclosures(ctx.db, userId),
    proofRequests: listProofRequests(ctx.db, userId),
    sharedScores: myScores(ctx.db, userId),
    holder: holderStatus(ctx.db, userId),
    emergency: { card: ownerCard(ctx.db, userId), opens: cardOpens(ctx.db, userId) },
    agreements: listAgreements(ctx.db, userId),
    packs: listPacks(ctx.db, userId),
    captureKeys: listCaptureKeys(ctx.db, userId),
    backups: { runs: listRuns(ctx.db, userId), apps: [...backupAppIds(ctx.db, userId)] },
    nodes: vaultNodes(ctx.db, userId, siteOrigin(ctx.req)),
    sessions: ownerSessions(ctx.db, userId),
  });
});

// The bodies a fast unlock left out, a page at a time. Only the owner's own memories; nothing readable leaves the server.
route("POST", "vault/bodies", async (ctx) => {
  const userId = userOf(ctx);
  assertNotCrossSite(ctx.req);
  const body = parse(z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(BODIES_PAGE) }), await readJson(ctx.req, 64 * KB));
  return json({ bodies: memoryBodies(ctx.db, userId, [...new Set(body.ids)]) }, 200, { "cache-control": "no-store" });
});

function getSignKeyFor(db: Db, userId: string): string | null {
  return presenceTask(db, userId, "").signingKey;
}

route("POST", "vault/sign-key", async (ctx) => {
  const userId = userOf(ctx);
  setSignKey(ctx.db, userId, parse(z.object({ publicKey: signKey }), await readJson(ctx.req, 4 * KB)).publicKey);
  return json({ ok: true }, 201);
});

// A vault made before vault public keys existed gets one the first time it is opened.
route("POST", "vault/box-key", async (ctx) => {
  const userId = userOf(ctx);
  setBoxKey(ctx.db, userId, parse(boxShape, await readJson(ctx.req, 8 * KB)));
  return json({ ok: true }, 201);
});

// Search by meaning: which model the page should load. Its files come from /models.
route("GET", "semantic", () => json({ enabled: serverConfig.semanticEnabled, model: serverConfig.embedModel }));

route("GET", "usage", (ctx) => json(vaultUsage(ctx.db, userOf(ctx))));

route("POST", "folders", async (ctx) => {
  const userId = userOf(ctx);
  createFolder(ctx.db, userId, parse(folderShape, await readJson(ctx.req, 16 * KB)));
  return json({ ok: true }, 201);
});

route("PATCH", "folders/:id", async (ctx, [folderId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ meta: envelope(4096) }), await readJson(ctx.req, 16 * KB));
  renameFolder(ctx.db, userId, folderId, body.meta);
  return json({ ok: true });
});

route("DELETE", "folders/:id", (ctx, [folderId]) => {
  deleteFolder(ctx.db, userOf(ctx), folderId);
  return json({ ok: true });
});

route("PUT", "memories", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ memories: z.array(memoryShape).min(1).max(500) }), await readJson(ctx.req, 24 * MB));
  return json({ saved: putMemories(ctx.db, userId, body.memories) });
});

route("POST", "memories/delete-after", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ items: z.array(z.object({ id, deleteAfter: isoTime.nullable() })).min(1).max(5000) }), await readJson(ctx.req, 1 * MB));
  return json({ updated: setDeleteAfter(ctx.db, userId, body.items) });
});

// ---- vault settings: each one an envelope under the vault key

route("PUT", "settings/:name", async (ctx, [name]) => {
  const userId = userOf(ctx);
  if (!isSettingName(name)) throw new HttpError(404, "There is no such setting.", "not_found");
  // A model of you keeps its history and choices, so it may be larger than the other settings.
  const max = name === "you" ? 768 * KB : 64 * KB;
  const body = parse(z.object({ value: envelope(max) }), await readJson(ctx.req, max + 16 * KB));
  putSetting(ctx.db, userId, name, body.value);
  // The self wallet's rules are part of its identity's history: each saved draft is a line in the log.
  if (name === "wallet") logRead(ctx.db, { appId: "self", userId }, "identity", "rules-saved", 1);
  return json({ ok: true });
});

route("DELETE", "settings/:name", (ctx, [name]) => {
  const userId = userOf(ctx);
  if (!isSettingName(name)) throw new HttpError(404, "There is no such setting.", "not_found");
  deleteSetting(ctx.db, userId, name);
  return json({ ok: true });
});

route("POST", "memories/delete", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ ids: z.array(id).min(1).max(5000) }), await readJson(ctx.req, 512 * KB));
  return json({ deleted: deleteMemories(ctx.db, userId, body.ids) });
});

route("POST", "apps", async (ctx) => {
  const userId = userOf(ctx);
  createApp(ctx.db, userId, parse(appShape, await readJson(ctx.req, 64 * KB)));
  return json({ ok: true }, 201);
});

route("PUT", "apps/:id/grants", async (ctx, [appId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ grants: z.array(grantShape).max(200) }), await readJson(ctx.req, 64 * KB));
  setGrants(ctx.db, userId, appId, body.grants);
  return json({ ok: true });
});

// One memory across AI sites: which folders the browser extension may show each AI, chosen here by the owner.
const siteRulesShape = z.object({ sites: z.strictObject(Object.fromEntries(AI_SITE_IDS.map((s) => [s, z.array(id).max(200).optional()])) as Record<AiSite, z.ZodOptional<z.ZodArray<typeof id>>>) });

route("PUT", "apps/:id/sites", async (ctx, [appId]) => {
  const userId = userOf(ctx);
  const body = parse(siteRulesShape, await readJson(ctx.req, 64 * KB));
  setAppSites(ctx.db, userId, appId, body.sites);
  return json({ ok: true });
});

route("PUT", "apps/:id/inbox", async (ctx, [appId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ enabled: z.boolean(), tag: tagShape.optional() }), await readJson(ctx.req, 8 * KB));
  setAppInbox(ctx.db, userId, appId, body.enabled, body.tag ?? null);
  return json({ ok: true });
});

route("PUT", "apps/:id/self", async (ctx, [appId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ config: envelope(128 * KB) }), await readJson(ctx.req, 160 * KB));
  setSelfApp(ctx.db, userId, appId, body.config);
  return json({ ok: true });
});

route("DELETE", "apps/:id/self", (ctx, [appId]) => {
  setSelfApp(ctx.db, userOf(ctx), appId, null);
  return json({ ok: true });
});

route("POST", "apps/:id/revoke", (ctx, [appId]) => {
  revokeApp(ctx.db, userOf(ctx), appId);
  return json({ ok: true });
});

route("DELETE", "apps/:id", (ctx, [appId]) => {
  deleteApp(ctx.db, userOf(ctx), appId);
  return json({ ok: true });
});

// ---- the inbox

route("GET", "proposals", (ctx) => json({ proposals: listProposals(ctx.db, userOf(ctx)) }));

route("POST", "proposals/:id/approve", async (ctx, [proposalId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ memory: memoryShape }), await readJson(ctx.req, 4 * MB));
  approveProposal(ctx.db, userId, proposalId, body.memory);
  return json({ ok: true });
});

route("DELETE", "proposals/:id", (ctx, [proposalId]) => {
  rejectProposal(ctx.db, userOf(ctx), proposalId);
  return json({ ok: true });
});

// ---- sharing

route("POST", "shares", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ id, folderId: id, recipientKey: boxPublicKey, sealedKey: sealed(512), note: envelope(2048) }), await readJson(ctx.req, 16 * KB));
  createShare(ctx.db, userId, body);
  return json({ ok: true }, 201);
});

route("POST", "shares/:id/accept", (ctx, [shareId]) => {
  acceptShare(ctx.db, userOf(ctx), shareId);
  return json({ ok: true });
});

route("DELETE", "shares/:id", (ctx, [shareId]) => {
  leaveShare(ctx.db, userOf(ctx), shareId);
  return json({ ok: true });
});

route("POST", "folders/:id/rotate", async (ctx, [folderId]) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({
      wrappedKey: envelope(256),
      meta: envelope(4096),
      memories: z.array(memoryShape).max(20_000),
      grants: z.array(z.object({ appId: id, wrappedKey: envelope(256) })).max(200),
      shares: z.array(z.object({ id, sealedKey: sealed(512) })).max(200),
      revoke: z.array(id).max(200),
    }),
    await readJson(ctx.req, 64 * MB),
  );
  rotateFolder(ctx.db, userId, folderId, body);
  return json({ ok: true });
});

// ---- your AI self: links, and the owner's open vault answering them

route("POST", "self/links", async (ctx) => {
  const userId = userOf(ctx);
  createLink(ctx.db, userId, parse(linkShape, await readJson(ctx.req, 300 * KB)));
  return json({ ok: true }, 201);
});

route("POST", "self/links/:id/revoke", (ctx, [linkId]) => {
  revokeLink(ctx.db, userOf(ctx), linkId);
  return json({ ok: true });
});

route("DELETE", "self/links/:id", (ctx, [linkId]) => {
  deleteLink(ctx.db, userOf(ctx), linkId);
  return json({ ok: true });
});

route("GET", "self/links", (ctx) => json({ links: listLinks(ctx.db, userOf(ctx)) }));

route("GET", "self/pending", (ctx) => {
  const userId = userOf(ctx);
  if (frozenAt(ctx.db, userId)) return json({ questions: [] });
  return json({ questions: pendingFor(ctx.db, { kind: "vault", userId }) });
});

route("POST", "self/questions/:id/answer", async (ctx, [questionId]) => {
  const userId = userOf(ctx);
  answerQuestion(ctx.db, { kind: "vault", userId }, questionId, parse(answerShape, await readJson(ctx.req, 200 * KB)));
  return json({ ok: true });
});

// ---- the public side of a link: anyone holding it; the server only relays boxes

route("GET", "ask/:id", (ctx, [linkId]) => {
  rateLimit(`ask-read:${clientIp(ctx.req)}`, 120, 60_000);
  assertNotMoved(ctx.db, "ask", linkId);
  return json(publicLink(ctx.db, linkId));
});

route("POST", "ask/:id/questions", async (ctx, [linkId]) => {
  const owner = linkOwner(ctx.db, linkId);
  rateLimit(`ask:${clientIp(ctx.req)}`, VISITOR_QUESTIONS[(owner && tierOf(ctx.db, owner)) || "none"], 60_000);
  rateLimit(`ask-hour:${clientIp(ctx.req)}`, 60, 3600_000);
  assertNotMoved(ctx.db, "ask", linkId);
  const body = parse(z.object({ id, sessionId: id, askerKey: boxPublicKey, sealed: relay(64 * KB) }), await readJson(ctx.req, 80 * KB));
  return json(askQuestion(ctx.db, linkId, body), 201);
});

route("GET", "ask/:id/questions/:qid", (ctx, [linkId, questionId]) => {
  rateLimit(`ask-poll:${clientIp(ctx.req)}`, 240, 60_000);
  return json(questionStatus(ctx.db, linkId, questionId));
});

route("GET", "log", (ctx) => {
  const userId = userOf(ctx);
  sealPending(ctx.db);
  const limit = Math.min(Math.max(Number(ctx.url.searchParams.get("limit")) || 200, 1), 1000);
  const before = ctx.url.searchParams.get("before") ?? undefined;
  const app = ctx.url.searchParams.get("app") ?? undefined;
  if (app !== undefined && !/^[A-Za-z0-9_-]{4,64}$/.test(app)) throw new HttpError(400, "Invalid app id.", "invalid");
  return json({ periodSeconds: serverConfig.sealSeconds, mode: anchorStatus().mode, entries: listLog(ctx.db, userId, limit, before, app) });
});

// The whole read log with the seal proof of every sealed line, as one file to keep.
route("GET", "log/export", (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`log-export:${userId}`, 6, 60_000);
  sealPending(ctx.db);
  const entries = listLog(ctx.db, userId, 1_000_000);
  const lines = entries.map((e) => ({ ...e, proof: e.sealed ? proofFor(ctx.db, e) : null }));
  const file = { kind: "sigil-read-log", version: 1, node: serverConfig.origin || siteOrigin(ctx.req), exportedAt: new Date().toISOString(), periodSeconds: serverConfig.sealSeconds, entries: lines };
  return json(file, 200, { "content-disposition": `attachment; filename="sigil-read-log-${new Date().toISOString().slice(0, 10)}.json"` });
});

// ---- holder tiers: the linked wallet, the tier, included answers

route("GET", "holder", (ctx) => json(holderStatus(ctx.db, userOf(ctx))));

route("POST", "holder/challenge", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`holder:${userId}`, 20, 60_000);
  const body = parse(z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/) }), await readJson(ctx.req, 4 * KB));
  return json(holderChallenge(ctx.db, userId, body.address));
});

route("POST", "holder/link", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`holder:${userId}`, 20, 60_000);
  const body = parse(z.object({ challengeId: id, address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), signature: z.string().regex(/^0x[0-9a-fA-F]{130,}$/) }), await readJson(ctx.req, 8 * KB));
  return json(await linkHolder(ctx.db, userId, body));
});

// Before any vault: one signature shows the tier, and the proof links the wallet to the vault made next.
route("POST", "holder/preview/challenge", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`holder-preview:${clientIp(ctx.req)}`, 30, 60_000);
  const body = parse(z.object({ address: z.string().regex(/^0x[0-9a-fA-F]{40}$/) }), await readJson(ctx.req, 4 * KB));
  return json(previewChallenge(ctx.db, body.address));
});

route("POST", "holder/preview", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`holder-preview:${clientIp(ctx.req)}`, 30, 60_000);
  const body = parse(z.object({ challengeId: id, address: z.string().regex(/^0x[0-9a-fA-F]{40}$/), signature: z.string().regex(/^0x[0-9a-fA-F]{130,}$/) }), await readJson(ctx.req, 8 * KB));
  return json(await previewHolder(ctx.db, body));
});

route("POST", "holder/claim", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`holder:${userId}`, 20, 60_000);
  const body = parse(z.object({ proof: id }), await readJson(ctx.req, 4 * KB));
  return json(await claimHolder(ctx.db, userId, body.proof));
});

route("POST", "holder/refresh", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`holder-refresh:${userId}`, 4, 60_000);
  return json(await refreshHolder(ctx.db, userId));
});

route("DELETE", "holder", (ctx) => {
  const userId = userOf(ctx);
  unlinkHolder(ctx.db, userId);
  return json(holderStatus(ctx.db, userId));
});

// ---- Sigil Pass: the holder makes it; any app checks the tier with one call

route("POST", "holder/pass", (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`holder-pass:${userId}`, 10, 60_000);
  return json(newPass(ctx.db, userId), 201);
});

route("PUT", "holder/pass", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ byWallet: z.boolean() }), await readJson(ctx.req, 1 * KB));
  return json(setPassByWallet(ctx.db, userId, body.byWallet));
});

route("DELETE", "holder/pass", (ctx) => json(endPass(ctx.db, userOf(ctx))));

route("GET", "pass/:key", (ctx, [key]) => {
  rateLimit(`pass:${clientIp(ctx.req)}`, 120, 60_000);
  return json(checkPass(ctx.db, key), 200, { "cache-control": "no-store" });
});

route("POST", "holder/answer", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`holder-answer:${userId}`, 20, 60_000);
  const body = parse(
    z.object({
      system: z.string().max(400_000),
      messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(200_000) })).min(1).max(60),
      maxTokens: z.number().int().min(1).max(4000).optional(),
    }),
    await readJson(ctx.req, 2 * MB),
  );
  return json(await includedAnswer(ctx.db, userId, body));
});

route("GET", "log/:id/proof", (ctx, [entryId]) => {
  const userId = userOf(ctx);
  sealPending(ctx.db);
  const entry = logEntry(ctx.db, userId, entryId);
  if (!entry) throw new HttpError(404, "That log entry was not found.");
  const proof = proofFor(ctx.db, entry);
  if (!proof) throw new HttpError(409, "This entry is not sealed yet. Seals are made once the hour is over.", "not_sealed");
  return json({ entry, ...proof });
});

route("DELETE", "account", (ctx) => {
  const userId = userOf(ctx);
  deleteAccount(ctx.db, userId);
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie(ctx.req) });
});

// ---- connected apps: reads, and suggestions when the owner allows them

/** The AI site a read is for, when the browser extension names one. Anything else is no site. */
const siteOf = (value: string | null): AiSite | null => (isAiSite(value) ? value : null);
/** Written beside the log entry, so the owner sees which AI a read was for. */
const siteNote = (site: AiSite | null): string | null => (site ? `site:${site}` : null);

route("GET", "connector/v1/folders", (ctx) => {
  const auth = appOf(ctx);
  // An agent that may remember but not recall still gets the folders it may write: it needs their keys to write.
  const agent = agentOf(ctx.db, auth.appId);
  if (agent && !agent.rules.recall && !agent.rules.remember) assertTool(ctx.db, auth, "recall");
  const folders = appFolders(ctx.db, auth).filter((f) => !agent || agent.rules.recall || f.mode === "write");
  logRead(ctx.db, auth, "folders", null, folders.length);
  return json({ appId: auth.appId, folders });
});

// The heads of every memory the app may read. Protected folders are left out;
// ?protected=<folder id> asks for that one too, which needs the owner's yes
// (a request waits in the inbox until then, and a yes is good for one look).
route("GET", "connector/v1/index", (ctx) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "recall");
  const folders = appFolders(ctx.db, auth);
  const want = ctx.url.searchParams.get("protected");
  let open: string | null = null;
  const held: { folderId: string; requestId: string; state: string }[] = [];
  if (want) {
    if (!folders.some((f) => f.id === want && f.protected)) throw new HttpError(404, "This app may not read a protected folder with that id.", "not_protected");
    if (takeApproval(ctx.db, auth.userId, auth.appId, want, "index", [])) open = want;
    else {
      const req = requestAccess(ctx.db, auth.userId, { requester: auth.appId, requesterKind: "app", folderId: want, memoryIds: [], scope: "index" });
      held.push({ folderId: want, requestId: req.id, state: req.state });
    }
  }
  // ?site=<an AI site>: only the folders the owner lets that site be shown, and the log says which site it was for.
  const site = siteOf(ctx.url.searchParams.get("site"));
  const shown = siteFolders(ctx.db, auth, site);
  const memories = appIndex(ctx.db, auth, open).filter((m) => !shown || shown.has(m.folderId));
  const inOpen = open ? memories.filter((m) => m.folderId === open).length : 0;
  logRead(ctx.db, auth, "index", null, memories.length - inOpen, new Date(), siteNote(site));
  if (open) logRead(ctx.db, auth, "protected", null, inOpen, new Date(), siteNote(site));
  return json({ appId: auth.appId, folders: shown ? folders.filter((f) => shown.has(f.id)) : folders, memories, held });
});

route("POST", "connector/v1/read", async (ctx) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "recall");
  const body = parse(z.object({ ids: z.array(id).min(1).max(20), site: z.string().max(20).optional() }), await readJson(ctx.req, 16 * KB));
  const unique = [...new Set(body.ids)];
  const site = siteOf(body.site ?? null);
  const shown = siteFolders(ctx.db, auth, site);
  const all = appRead(ctx.db, auth, unique);
  // A memory outside the folders the owner chose for this AI site is answered as if it were not there.
  const found = all.found.filter((m) => !shown || shown.has(m.folderId));
  const missing = [...all.missing, ...all.found.filter((m) => shown && !shown.has(m.folderId)).map((m) => m.id)];
  // Memories in protected folders are handed over only with the owner's yes for this read.
  const { open, protectedRead, held } = gateRead(ctx.db, auth, found);
  // One write for the whole read, not one per memory.
  tx(ctx.db, () => {
    for (const m of open) logRead(ctx.db, auth, "read", m.id, 1, new Date(), siteNote(site));
    for (const m of protectedRead) logRead(ctx.db, auth, "protected", m.id, 1, new Date(), siteNote(site));
  });
  const memories = [...open, ...protectedRead];
  const folders = appFolders(ctx.db, auth).filter((f) => memories.some((m) => m.folderId === f.id));
  return json({ appId: auth.appId, folders, memories, missing, held });
});

// The owner's choice of folders per AI site for this key, so the extension can show it. Folder ids only, and only ids the key holds: not a read of any memory.
route("GET", "connector/v1/sites", (ctx) => {
  const auth = appOf(ctx);
  const granted = new Set(appFolders(ctx.db, auth).map((f) => f.id));
  const sites: SiteRules = {};
  for (const [site, ids] of Object.entries(appSites(ctx.db, auth.appId))) sites[site as AiSite] = ids.filter((x) => granted.has(x));
  return json({ appId: auth.appId, sites });
});

// The vault public key and the tag that lets the app check it. Not a read of any memory, so not logged.
route("GET", "connector/v1/inbox", (ctx) => {
  const auth = appOf(ctx);
  return json({ appId: auth.appId, ...appInbox(ctx.db, auth) });
});

route("POST", "connector/v1/proposals", async (ctx) => {
  const auth = appOf(ctx);
  rateLimit(`propose:${auth.appId}`, 10, 60_000);
  const body = parse(z.object({ id, sealed: sealed(600 * KB) }), await readJson(ctx.req, 700 * KB));
  const p = createProposal(ctx.db, auth, body.id, body.sealed);
  return json({ appId: auth.appId, id: p.id, createdAt: p.createdAt }, 201);
});

// The AI self on the owner's machine: its encrypted config, and the questions for the links it answers.
route("GET", "connector/v1/self", (ctx) => {
  const auth = appOf(ctx);
  assertNotFrozen(ctx, auth.userId);
  return json({ appId: auth.appId, ...selfForApp(ctx.db, auth) });
});

route("GET", "connector/v1/self/pending", (ctx) => {
  const auth = appOf(ctx);
  assertNotFrozen(ctx, auth.userId);
  selfForApp(ctx.db, auth);
  return json({ appId: auth.appId, questions: pendingFor(ctx.db, { kind: "app", auth }) });
});

route("POST", "connector/v1/self/questions/:id/answer", async (ctx, [questionId]) => {
  const auth = appOf(ctx);
  answerQuestion(ctx.db, { kind: "app", auth }, questionId, parse(answerShape, await readJson(ctx.req, 200 * KB)));
  return json({ ok: true });
});

route("POST", "connector/v1/self/asked", async (ctx) => {
  const auth = appOf(ctx);
  rateLimit(`self-asked:${auth.appId}`, 30, 60_000);
  const body = parse(z.object({ id, note: sealed(128 * KB), cited: z.number().int().min(0).max(50) }), await readJson(ctx.req, 160 * KB));
  logSelfAnswer(ctx.db, auth, body.id, body.note, body.cited);
  return json({ ok: true }, 201);
});

// ---- recovery through trusted people: the slot and the pieces, a request from a new device, each person's yes

route("GET", "recovery", (ctx) => json(recoveryView(ctx.db, userOf(ctx))));

route("PUT", "recovery", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`recovery-deal:${userId}`, 30, 3_600_000);
  saveDeal(ctx.db, userId, parse(recoveryDealShape, await readJson(ctx.req, 128 * KB)));
  return json(recoveryView(ctx.db, userId));
});

route("DELETE", "recovery", (ctx) => {
  const userId = userOf(ctx);
  removeDeal(ctx.db, userId);
  return json(recoveryView(ctx.db, userId));
});

// A new device has no session: it holds nothing yet. Its request is a public key and the hash of a secret only it keeps.
route("POST", "recovery/requests", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`recovery-request:${clientIp(ctx.req)}`, 10, 3_600_000);
  const body = parse(z.object({ id, publicKey: boxPublicKey, pollSecret: token }), await readJson(ctx.req, 4 * KB));
  return json(openRequest(ctx.db, body), 201);
});

route("POST", "recovery/requests/:id/status", async (ctx, [requestId]) => {
  assertSameOrigin(ctx.req);
  rateLimit(`recovery-status:${clientIp(ctx.req)}`, 240, 3_600_000);
  const body = parse(z.object({ pollSecret: token }), await readJson(ctx.req, 4 * KB));
  return json(requestStatus(ctx.db, requestId, body.pollSecret), 200, { "cache-control": "no-store" });
});

route("POST", "recovery/requests/:id/withdraw", async (ctx, [requestId]) => {
  assertSameOrigin(ctx.req);
  authLimit(ctx);
  withdrawRequest(ctx.db, requestId, parse(z.object({ pollSecret: token }), await readJson(ctx.req, 4 * KB)).pollSecret);
  return json({ ok: true });
});

route("POST", "recovery/requests/:id/cancel", (ctx, [requestId]) => {
  const userId = userOf(ctx);
  cancelRequest(ctx.db, userId, requestId);
  return json(recoveryView(ctx.db, userId));
});

route("POST", "recovery/yes", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`recovery-yes:${userId}`, 30, 3_600_000);
  const body = parse(recoveryYesShape.extend({ planId: id, holderId: id }), await readJson(ctx.req, 16 * KB));
  return json(approveWithVault(ctx.db, userId, body));
});

// A person without a vault: the token their code gives stands in for a sign-in, for their own piece alone.
route("POST", "recovery/code/held", async (ctx) => {
  assertSameOrigin(ctx.req);
  const body = parse(z.object({ holderId: id, auth: token }), await readJson(ctx.req, 4 * KB));
  rateLimit(`recovery-code:${clientIp(ctx.req)}`, 30, 3_600_000);
  rateLimit(`recovery-code-holder:${body.holderId}`, 20, 3_600_000);
  return json(heldByCode(ctx.db, body.holderId, body.auth), 200, { "cache-control": "no-store" });
});

route("POST", "recovery/code/yes", async (ctx) => {
  assertSameOrigin(ctx.req);
  const body = parse(recoveryYesShape.extend({ holderId: id, auth: token }), await readJson(ctx.req, 16 * KB));
  rateLimit(`recovery-code:${clientIp(ctx.req)}`, 30, 3_600_000);
  rateLimit(`recovery-code-holder:${body.holderId}`, 20, 3_600_000);
  return json(approveWithCode(ctx.db, body));
});

// The rebuilt secret signs in, like a recovery phrase does: a lookup id and a token, and the slot comes back.
route("POST", "recovery/open", async (ctx) => {
  authLimit(ctx);
  assertSameOrigin(ctx.req);
  const body = parse(z.object({ lookupId, authToken: token, requestId: id.optional(), pollSecret: token.optional() }), await readJson(ctx.req, 8 * KB));
  const slot = openSlot(ctx.db, body);
  return signedIn(ctx, slot.userId, { recovery: { planId: slot.planId, epoch: slot.epoch, wrappedKey: slot.wrappedKey } });
});

// ---- legacy: the owner's plan

route("PUT", "legacy", async (ctx) => {
  const userId = userOf(ctx);
  savePlan(ctx.db, userId, parse(planShape, await readJson(ctx.req, 4 * MB)));
  return json(ownerPlan(ctx.db, userId));
});

route("DELETE", "legacy", (ctx) => {
  cancelPlan(ctx.db, userOf(ctx));
  return json({ ok: true });
});

route("POST", "legacy/check-in", (ctx) => {
  const userId = userOf(ctx);
  checkIn(ctx.db, userId);
  return json(ownerPlan(ctx.db, userId));
});

route("POST", "legacy/dismiss", (ctx) => {
  dismissMissed(ctx.db, userOf(ctx));
  return json({ ok: true });
});

// ---- legacy: invites and trusted people

route("GET", "legacy/invites/:id", (ctx, [personId]) => {
  userOf(ctx);
  return json(inviteFor(ctx.db, personId));
});

route("POST", "legacy/invites/:id", async (ctx, [personId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ publicKey: boxPublicKey, tag: hexTag }), await readJson(ctx.req, 4 * KB));
  answerInvite(ctx.db, userId, personId, body.publicKey, body.tag);
  return json({ ok: true });
});

route("GET", "legacy/trusted", (ctx) => json({ plans: trustedPlans(ctx.db, userOf(ctx)) }));

route("POST", "legacy/plans/:id/request", (ctx, [planId]) => {
  requestRelease(ctx.db, userOf(ctx), planId);
  return json({ ok: true });
});

route("POST", "legacy/plans/:id/pass", async (ctx, [planId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ to: id, sealed: sealed(4096) }), await readJson(ctx.req, 16 * KB));
  passShare(ctx.db, userId, planId, body.to, body.sealed);
  return json({ ok: true });
});

route("GET", "legacy/plans/:id/bundle", (ctx, [planId]) => json(bundleFor(ctx.db, userOf(ctx), planId)));

route("POST", "legacy/plans/:id/opened", async (ctx, [planId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ kept: envelope(512 * KB), proof: hexTag }), await readJson(ctx.req, 600 * KB));
  markOpened(ctx.db, userId, planId, body.kept, body.proof);
  return json({ ok: true });
});

route("GET", "legacy/plans/:id/folders", (ctx, [planId]) => json(releasedFolders(ctx.db, userOf(ctx), planId)));

route("POST", "legacy/plans/:id/asked", async (ctx, [planId]) => {
  const userId = userOf(ctx);
  rateLimit(`legacy-ask:${userId}`, 30, 60_000);
  const body = parse(z.object({ id, note: sealed(128 * KB), cited: z.number().int().min(0).max(50) }), await readJson(ctx.req, 160 * KB));
  logLegacyAsk(ctx.db, userId, planId, body.id, body.note, body.cited);
  return json({ ok: true }, 201);
});

// ---- time capsules: the owner seals one, the node keeps it back, the people it is for open it

route("GET", "capsules", (ctx) => json(capsuleViews(ctx.db, userOf(ctx))));

route("POST", "capsules", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`capsule-seal:${userId}`, 60, 3_600_000);
  saveCapsule(ctx.db, userId, parse(capsuleShape, await readJson(ctx.req, 5 * MB)));
  return json(capsuleViews(ctx.db, userId), 201);
});

route("DELETE", "capsules/:id", (ctx, [capsuleId]) => {
  const userId = userOf(ctx);
  discardCapsule(ctx.db, userId, capsuleId);
  return json(capsuleViews(ctx.db, userId));
});

route("POST", "capsules/:id/confirm", async (ctx, [capsuleId]) => {
  const userId = userOf(ctx);
  rateLimit(`capsule-confirm:${userId}`, 60, 3_600_000);
  const body = parse(z.object({ passes: z.array(z.object({ to: id, sealed: sealed(1024) })).min(1).max(12) }), await readJson(ctx.req, 32 * KB));
  confirmCapsule(ctx.db, userId, capsuleId, body.passes);
  return json(capsuleViews(ctx.db, userId));
});

route("GET", "capsules/:id/content", (ctx, [capsuleId]) => json(capsuleContent(ctx.db, userOf(ctx), capsuleId), 200, { "cache-control": "no-store" }));

route("POST", "capsules/:id/opened", async (ctx, [capsuleId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ kept: envelope(4 * 1024 * 1024 + 1024), proof: hexTag }), await readJson(ctx.req, 5 * MB));
  markCapsuleOpened(ctx.db, userId, capsuleId, body.kept, body.proof);
  return json(capsuleViews(ctx.db, userId));
});

route("GET", "capsules/:id/kept", (ctx, [capsuleId]) => json(keptCapsule(ctx.db, userOf(ctx), capsuleId), 200, { "cache-control": "no-store" }));

// ---- last instructions: the owner signs a set, the node carries it out when the legacy plan is released

route("GET", "instructions", (ctx) => json(instructionViews(ctx.db, userOf(ctx)), 200, { "cache-control": "no-store" }));

route("PUT", "instructions", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`instructions-sign:${userId}`, 120, 3_600_000);
  saveInstructions(ctx.db, userId, parse(instructionsShape, await readJson(ctx.req, 26 * MB)));
  return json(instructionViews(ctx.db, userId));
});

route("DELETE", "instructions", (ctx) => {
  const userId = userOf(ctx);
  revokeInstructions(ctx.db, userId);
  return json(instructionViews(ctx.db, userId));
});

route("GET", "instructions/handovers/:id", (ctx, [setId]) => json(handoverFor(ctx.db, userOf(ctx), setId), 200, { "cache-control": "no-store" }));

route("POST", "instructions/handovers/:id/opened", async (ctx, [setId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ kept: envelope(3 * 1024 * 1024), proof: token }), await readJson(ctx.req, 4 * MB));
  markHandoverOpened(ctx.db, userId, setId, body.kept, body.proof);
  return json(instructionViews(ctx.db, userId));
});

route("GET", "instructions/handovers/:id/kept", (ctx, [setId]) => json(keptHandover(ctx.db, userOf(ctx), setId), 200, { "cache-control": "no-store" }));

route("GET", "instructions/handovers/:id/folders", (ctx, [setId]) => json(handoverFolders(ctx.db, userOf(ctx), setId), 200, { "cache-control": "no-store" }));

// Only on a node run for tests, with local seals: the capsule clock moved ahead, so a browser test can let years pass.
route("POST", "dev/capsule-clock", async (ctx) => {
  if (process.env.SIGIL_DEV_TOOLS !== "on" || anchorStatus().mode !== "local") throw new HttpError(404, "Not found.", "not_found");
  userOf(ctx);
  const body = parse(z.object({ aheadMs: z.number().int().min(0).max(200 * 366 * 86_400_000) }), await readJson(ctx.req, 1 * KB));
  setCapsuleClockAhead(body.aheadMs);
  return json({ ok: true, aheadMs: body.aheadMs });
});

// ---- devices: the new device opens a pairing and picks up its sealed keys; the signed-in device sends them

route("POST", "devices/pairings", async (ctx) => {
  rateLimit(`pair:${clientIp(ctx.req)}`, 20, 60_000);
  const body = parse(z.object({ id, publicKey: boxPublicKey, code: pairingCodeShape, pollSecret: token }), await readJson(ctx.req, 4 * KB));
  return json(openPairing(ctx.db, body), 201);
});

route("POST", "devices/pairings/:id/poll", async (ctx, [pairingId]) => {
  rateLimit(`pair-poll:${clientIp(ctx.req)}`, 120, 60_000);
  const body = parse(z.object({ pollSecret: token }), await readJson(ctx.req, 4 * KB));
  return json(pickUp(ctx.db, pairingId, body.pollSecret));
});

route("GET", "devices/pairings", (ctx) => {
  userOf(ctx);
  rateLimit(`pair-find:${clientIp(ctx.req)}`, 30, 60_000);
  return json(findPairing(ctx.db, parse(pairingCodeShape, ctx.url.searchParams.get("code") ?? "")));
});

route("GET", "devices/pairings/:id", (ctx, [pairingId]) => {
  userOf(ctx);
  return json(pairingById(ctx.db, pairingId));
});

route("POST", "devices/pairings/:id/send", async (ctx, [pairingId]) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({ sealed: sealed(4096), deviceId: id, authToken: token, wrappedKey: envelope(256), note: envelope(1024) }),
    await readJson(ctx.req, 16 * KB),
  );
  sendToDevice(ctx.db, userId, pairingId, body.sealed, { kind: "device", ref: body.deviceId, authToken: body.authToken, wrappedKey: body.wrappedKey, note: body.note });
  return json({ keyslots: listKeyslots(ctx.db, userId) });
});

route("DELETE", "devices/:id", (ctx, [keyslotId]) => {
  const userId = userOf(ctx);
  revokeDevice(ctx.db, userId, keyslotId);
  return json({ keyslots: listKeyslots(ctx.db, userId) });
});

// ---- direct sync: a vault's own devices exchange changes with each other. The node lists the devices, carries their
// sealed introductions, and takes in what a device changed while the node could not be reached. It carries no memory
// from one device to another on this path.

const directKey = z.string().refine(isDirectPublicKey, "Expected a device key");
const directIntro = z.string().max(DIRECT_LIMITS.introBytes).refine(isDirectIntro, "Expected a sealed introduction");
const versionShape = z.string().regex(/^[0-9a-f]{64}$/, "Expected a version");
const conflictRule = z.enum(["edit-edit", "edit-delete", "delete-delete", "move-edit", "move-move", "same"]);
const keptShape = z.object({ vh: versionShape, memoryId: id, folderId: id, head: envelope(64_000), body: envelope(3_000_000), rule: conflictRule, device: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/), at: isoTime });

/** The key slot the session was opened with: a device that syncs directly is removed together with its way in. */
function sessionKeyslot(ctx: Ctx): string | null {
  const cookie = getCookie(ctx.req, SESSION_COOKIE);
  if (!cookie) return null;
  const r = ctx.db.prepare("SELECT keyslot_id FROM sessions WHERE token_hash = ?").get(tokenHash(cookie)) as { keyslot_id: string | null } | undefined;
  return r?.keyslot_id ?? null;
}

route("GET", "direct", (ctx) => json({ devices: listDirectDevices(ctx.db, userOf(ctx)) }, 200, { "cache-control": "no-store" }));

route("PUT", "direct/devices/:id", async (ctx, [deviceId]) => {
  const userId = userOf(ctx);
  rateLimit(`direct-enrol:${userId}`, 30, 60_000);
  const body = parse(z.object({ publicKey: directKey, seal: envelope(1024) }), await readJson(ctx.req, 4 * KB));
  enrolDirectDevice(ctx.db, userId, sessionKeyslot(ctx), { id: parse(id, deviceId), publicKey: body.publicKey, seal: body.seal });
  return json({ devices: listDirectDevices(ctx.db, userId) });
});

route("DELETE", "direct/devices/:id", (ctx, [deviceId]) => {
  const userId = userOf(ctx);
  removeDirectDevice(ctx.db, userId, deviceId);
  return json({ devices: listDirectDevices(ctx.db, userId) });
});

// Asked every few seconds while direct sync is on. Like vault/changes it does not count as the owner being active,
// so a tab left open never keeps a legacy plan from starting.
route("POST", "direct/poll", async (ctx) => {
  const userId = sessionUser(ctx.db, getCookie(ctx.req, SESSION_COOKIE));
  if (!userId) throw new HttpError(401, "Please sign in to your vault.", "signed_out");
  assertNotCrossSite(ctx.req);
  assertSameOrigin(ctx.req);
  rateLimit(`direct-poll:${userId}`, 600, 60_000);
  const body = parse(z.object({ device: id }), await readJson(ctx.req, 1 * KB));
  return json(pollDirect(ctx.db, userId, sessionKeyslot(ctx), body.device), 200, { "cache-control": "no-store" });
});

route("POST", "direct/intros", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`direct-intro:${userId}`, 120, 60_000);
  const body = parse(z.object({ from: id, to: id, kind: z.enum(["offer", "answer"]), sealed: directIntro }), await readJson(ctx.req, DIRECT_LIMITS.introBytes + 2 * KB));
  return json(postIntro(ctx.db, userId, sessionKeyslot(ctx), body), 201);
});

route("POST", "direct/flush", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`direct-flush:${userId}`, 240, 60_000);
  const body = parse(
    z.object({
      device: id.optional(),
      items: z
        .array(z.object({ id, expect: versionShape.nullable(), put: memoryShape.nullable(), clock: z.object({ t: z.number().int().min(0).max(8.64e15), c: z.number().int().min(0).max(1e9) }).optional(), device: id.optional() }))
        .max(FLUSH_ITEMS),
      kept: z.array(keptShape).max(50).optional(),
    }),
    await readJson(ctx.req, 24 * MB),
  );
  return json(flushDirect(ctx.db, userId, body.items, body.kept ?? []));
});

route("POST", "direct/versions", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ ids: z.array(id).min(1).max(2000) }), await readJson(ctx.req, 256 * KB));
  return json(versionsOf(ctx.db, userId, [...new Set(body.ids)]), 200, { "cache-control": "no-store" });
});

route("GET", "direct/kept", (ctx) => json({ kept: listKept(ctx.db, userOf(ctx)) }, 200, { "cache-control": "no-store" }));

route("DELETE", "direct/kept/:vh", (ctx, [vh]) => {
  const userId = userOf(ctx);
  return json({ deleted: dropKept(ctx.db, userId, parse(versionShape, vh)) });
});

// ---- quick capture: sealed on the phone to the vault public key, into the inbox, without opening the vault

route("GET", "capture/key", (ctx) => {
  const userId = userOf(ctx);
  const key = getBoxKey(ctx.db, userId);
  if (!key) throw new HttpError(409, "Open your vault once on this device first.", "no_box");
  return json({ publicKey: key.publicKey });
});

route("POST", "capture", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`capture:${userId}`, 30, 60_000);
  const body = parse(z.object({ id, sealed: sealed(3 * MB) }), await readJson(ctx.req, 4 * MB));
  return json(createCapture(ctx.db, userId, body.id, body.sealed), 201);
});

// ---- agents

route("POST", "agents", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({
      app: z.object({ id, meta: envelope(4096), secret: envelope(256), tokenHash: z.string().regex(/^[0-9a-f]{64}$/), grants: z.array(modeGrant).min(1).max(200) }),
      folder: folderShape,
      rules: agentRulesShape,
      publicKey: boxPublicKey,
    }),
    await readJson(ctx.req, 64 * KB),
  );
  createAgent(ctx.db, userId, body);
  return json({ ok: true }, 201);
});

route("PUT", "agents/:id", async (ctx, [appId]) => {
  const userId = userOf(ctx);
  updateAgent(ctx.db, userId, appId, parse(z.object({ rules: agentRulesShape, grants: z.array(modeGrant).min(1).max(200) }), await readJson(ctx.req, 64 * KB)));
  return json({ ok: true });
});

route("GET", "agents/:id/handoffs", (ctx, [appId]) => json({ handoffs: ownerHandoffs(ctx.db, userOf(ctx), appId) }));
route("GET", "agents/:id/pins", (ctx, [appId]) => json({ pins: pinsOf(ctx.db, userOf(ctx), appId) }));

// ---- team spaces

route("POST", "spaces", async (ctx) => {
  const userId = userOf(ctx);
  createSpace(
    ctx.db,
    userId,
    parse(z.object({ id, meta: envelope(4096), member: memberShape, kind: z.string().refine(isSpaceKind, "Expected team, family or history").optional() }), await readJson(ctx.req, 16 * KB)) as Parameters<typeof createSpace>[2],
  );
  return json({ ok: true }, 201);
});

route("POST", "spaces/:id/members", async (ctx, [spaceId]) => {
  const userId = userOf(ctx);
  addMember(ctx.db, userId, spaceId, parse(memberShape, await readJson(ctx.req, 16 * KB)));
  return json({ ok: true }, 201);
});

route("POST", "spaces/:id/accept", (ctx, [spaceId]) => {
  acceptSpace(ctx.db, userOf(ctx), spaceId);
  return json({ ok: true });
});

route("PUT", "spaces/:id/members/:mid/role", async (ctx, [spaceId, memberId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ role: spaceRole, tag: hexTag }), await readJson(ctx.req, 4 * KB));
  setRole(ctx.db, userId, spaceId, memberId, body.role as "read" | "write" | "admin", body.tag);
  return json({ ok: true });
});

route("POST", "spaces/:id/rotate", async (ctx, [spaceId]) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({
      epoch: z.number().int().min(2),
      meta: envelope(4096),
      memories: z.array(spaceMemoryShape).max(5000),
      members: z.array(z.object({ id, sealedKey: sealed(1024), tag: hexTag, label: envelope(1024) })).max(50),
      remove: z.array(id).min(1).max(50),
      heirs: z.array(z.object({ id, sealedKey: sealed(1024), tag: hexTag, label: envelope(1024) })).max(20).optional(),
    }),
    await readJson(ctx.req, 64 * MB),
  );
  rotateSpace(ctx.db, userId, spaceId, body);
  return json({ ok: true });
});

route("DELETE", "spaces/:id", (ctx, [spaceId]) => {
  deleteSpace(ctx.db, userOf(ctx), spaceId);
  return json({ ok: true });
});

route("PUT", "spaces/:id/memories", async (ctx, [spaceId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ memories: z.array(spaceMemoryShape).min(1).max(200) }), await readJson(ctx.req, 24 * MB));
  return json({ saved: putSpaceMemories(ctx.db, { kind: "vault", userId }, spaceId, body.memories) });
});

route("POST", "spaces/:id/memories/delete", async (ctx, [spaceId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ ids: z.array(id).min(1).max(1000) }), await readJson(ctx.req, 128 * KB));
  return json({ deleted: deleteSpaceMemories(ctx.db, { kind: "vault", userId }, spaceId, body.ids) });
});

// ---- proof of a real life

route("GET", "presence", (ctx) => json(presenceTask(ctx.db, userOf(ctx), siteOrigin(ctx.req))));

route("POST", "presence", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`presence:${userId}`, 20, 60_000);
  const body = parse(z.object({ hour: z.number().int().min(0), sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }), await readJson(ctx.req, 4 * KB));
  return json(recordPresence(ctx.db, userId, siteOrigin(ctx.req), body.hour, body.sig));
});

route("GET", "proof/presence", (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`presence-proofs:${userId}`, 10, 60_000);
  const hours = presenceProofs(ctx.db, userId);
  return json({ origin: siteOrigin(ctx.req), periodSeconds: serverConfig.sealSeconds, hours, anchored: presenceAnchors(ctx.db, hours.map((h) => h.hour)) });
});

// Only on a node run for tests, with local seals: presence for past periods, so a browser test can prove years of history.
route("POST", "dev/presence", async (ctx) => {
  if (process.env.SIGIL_DEV_TOOLS !== "on" || anchorStatus().mode !== "local") throw new HttpError(404, "Not found.", "not_found");
  const userId = userOf(ctx);
  const body = parse(z.object({ items: z.array(z.object({ hour: z.number().int().min(0), sig: z.string().regex(/^[A-Za-z0-9_-]{86}$/) })).min(1).max(5000) }), await readJson(ctx.req, 1 * MB));
  return json(backfillPresence(ctx.db, userId, siteOrigin(ctx.req), body.items));
});

route("POST", "certificates", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ id, certificate: z.string().max(MAX_CERT_BYTES) }), await readJson(ctx.req, MAX_CERT_BYTES + 4 * KB));
  return json(publishCertificate(ctx.db, userId, body.id, body.certificate), 201);
});

route("DELETE", "certificates/:id", (ctx, [certId]) => {
  deleteCertificate(ctx.db, userOf(ctx), certId);
  return json({ ok: true });
});

// ---- agents through the connector: their own memory, handoff notes and team spaces

route("GET", "connector/v1/agent", (ctx) => {
  const auth = appOf(ctx);
  return json(agentProfile(ctx.db, auth));
});

// Pinned versions of the agent's own folder: the version now, a pin (the pointer
// to keep, in a checkpoint for example), and the folder exactly as it was at a version.
route("GET", "connector/v1/version", (ctx) => json(currentVersion(ctx.db, appOf(ctx))));

route("POST", "connector/v1/pins", (ctx) => {
  const auth = appOf(ctx);
  const pin = pinVersion(ctx.db, auth, serverConfig.origin || siteOrigin(ctx.req));
  // The owner hears about it in Telegram, with a button to restore that version.
  void notifyAgent(ctx.db, auth, { kind: "pin", version: pin.version }).catch(() => undefined);
  return json(pin, 201);
});

route("GET", "connector/v1/version/:v", (ctx, [v]) => {
  const auth = appOf(ctx);
  if (!/^\d{1,12}$/.test(v)) throw new HttpError(400, "A version is a whole number.", "bad_version");
  const out = versionFor(ctx.db, auth, Number(v));
  if (Number(v) < currentVersion(ctx.db, auth).version) void notifyAgent(ctx.db, auth, { kind: "rollback", version: Number(v) }).catch(() => undefined);
  return json(out);
});

route("POST", "connector/v1/remember", async (ctx) => {
  const auth = appOf(ctx);
  const body = parse(z.object({ memories: z.array(z.object({ id, folderId: id, head: envelope(64_000), body: envelope(3_000_000) })).min(1).max(20) }), await readJson(ctx.req, 8 * MB));
  return json({ appId: auth.appId, saved: agentRemember(ctx.db, auth, body.memories) }, 201);
});

route("POST", "connector/v1/forget", async (ctx) => {
  const auth = appOf(ctx);
  const body = parse(z.object({ ids: z.array(id).min(1).max(50) }), await readJson(ctx.req, 16 * KB));
  return json({ appId: auth.appId, ...agentForget(ctx.db, auth, body.ids) });
});

route("GET", "connector/v1/handoffs", (ctx) => {
  const auth = appOf(ctx);
  return json({ appId: auth.appId, handoffs: pendingHandoffs(ctx.db, auth, agentSpaceIds(ctx.db, auth.appId)) });
});

route("POST", "connector/v1/handoffs", async (ctx) => {
  const auth = appOf(ctx);
  rateLimit(`handoff:${auth.appId}`, 30, 60_000);
  const body = parse(z.object({ id, sealed: envelope(64 * KB), spaceId: id.nullable().optional() }), await readJson(ctx.req, 80 * KB));
  leaveHandoff(ctx.db, auth, { id: body.id, sealed: body.sealed, spaceId: body.spaceId ?? null }, (spaceId) => !!memberFor(ctx.db, spaceId, { kind: "agent", auth }));
  return json({ appId: auth.appId, id: body.id }, 201);
});

route("POST", "connector/v1/handoffs/picked", async (ctx) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "handoff");
  pickHandoffs(ctx.db, auth, parse(z.object({ ids: z.array(id).min(1).max(100) }), await readJson(ctx.req, 16 * KB)).ids, agentSpaceIds(ctx.db, auth.appId));
  return json({ ok: true });
});

route("GET", "connector/v1/spaces", (ctx) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "recall");
  return json({ appId: auth.appId, spaces: agentSpaces(ctx.db, auth) });
});

route("POST", "connector/v1/spaces/:id/memories", async (ctx, [spaceId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "remember");
  const body = parse(z.object({ memories: z.array(spaceMemoryShape).min(1).max(20) }), await readJson(ctx.req, 8 * MB));
  return json({ appId: auth.appId, saved: putSpaceMemories(ctx.db, { kind: "agent", auth }, spaceId, body.memories) }, 201);
});

route("POST", "connector/v1/spaces/:id/forget", async (ctx, [spaceId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "forget");
  const body = parse(z.object({ ids: z.array(id).min(1).max(50) }), await readJson(ctx.req, 16 * KB));
  return json({ appId: auth.appId, deleted: deleteSpaceMemories(ctx.db, { kind: "agent", auth }, spaceId, body.ids) });
});

// ---- organisations: one memory for a company, with roles, a rule per folder and a read log of its own

route("GET", "orgs", (ctx) => json({ orgs: vaultOrgs(ctx.db, userOf(ctx)) }, 200, { "cache-control": "no-store" }));

route("POST", "orgs", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`org-make:${userId}`, 20, 3_600_000);
  createOrg(ctx.db, userId, parse(z.object({ id, meta: envelope(4096), member: orgMemberShape.omit({ folderKeys: true, appId: true }) }), await readJson(ctx.req, 16 * KB)));
  return json({ ok: true }, 201);
});

route("POST", "orgs/:id/members", async (ctx, [orgId]) => {
  const userId = userOf(ctx);
  rateLimit(`org-invite:${userId}`, 120, 3_600_000);
  inviteOrgMember(ctx.db, userId, orgId, parse(orgMemberShape, await readJson(ctx.req, 96 * KB)));
  return json({ ok: true }, 201);
});

route("POST", "orgs/:id/accept", (ctx, [orgId]) => {
  acceptOrg(ctx.db, userOf(ctx), orgId);
  return json({ ok: true });
});

route("POST", "orgs/:id/leave", async (ctx, [orgId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ agent: id.nullable().optional() }), await readJson(ctx.req, 4 * KB));
  leaveOrg(ctx.db, userId, orgId, body.agent ?? null);
  return json({ ok: true });
});

route("DELETE", "orgs/:id", (ctx, [orgId]) => {
  deleteOrg(ctx.db, userOf(ctx), orgId);
  return json({ ok: true });
});

route("POST", "orgs/:id/folders", async (ctx, [orgId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ id, meta: envelope(4096), access: orgAccess, accessTag: hexTag, keys: z.array(orgFolderKey).min(1).max(100) }), await readJson(ctx.req, 160 * KB));
  createOrgFolder(ctx.db, userId, orgId, body);
  return json({ ok: true }, 201);
});

route("DELETE", "orgs/:id/folders/:fid", (ctx, [orgId, folderId]) => {
  deleteOrgFolder(ctx.db, userOf(ctx), orgId, folderId);
  return json({ ok: true });
});

// People removed, roles and folder rules changed, with the new keys that go with it, in one step or not at all.
route("POST", "orgs/:id/change", async (ctx, [orgId]) => {
  const userId = userOf(ctx);
  rateLimit(`org-change:${userId}`, 120, 3_600_000);
  changeOrg(ctx.db, userId, orgId, parse(orgChangeShape, await readJson(ctx.req, 48 * MB)));
  return json({ ok: true });
});

// Serving a folder's titles or a memory is a read: each of these writes to the organisation's read log before it answers.
route("GET", "orgs/:id/folders/:fid/index", (ctx, [orgId, folderId]) => {
  const userId = userOf(ctx);
  return json({ memories: orgFolderIndex(ctx.db, { kind: "vault", userId }, orgId, folderId) }, 200, { "cache-control": "no-store" });
});

route("POST", "orgs/:id/folders/:fid/read", async (ctx, [orgId, folderId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ ids: z.array(id).min(1).max(50).optional(), purpose: z.enum(["read", "rekey"]).optional() }), await readJson(ctx.req, 16 * KB));
  if (body.purpose !== "rekey" && !body.ids) throw new HttpError(400, "Name the memories to read.", "invalid");
  return json(orgRead(ctx.db, { kind: "vault", userId }, orgId, folderId, body.ids ?? null, body.purpose ?? "read"), 200, { "cache-control": "no-store" });
});

route("PUT", "orgs/:id/folders/:fid/memories", async (ctx, [orgId, folderId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ memories: z.array(spaceMemoryShape).min(1).max(200) }), await readJson(ctx.req, 24 * MB));
  return json({ saved: putOrgMemories(ctx.db, { kind: "vault", userId }, orgId, folderId, body.memories) });
});

route("POST", "orgs/:id/folders/:fid/memories/delete", async (ctx, [orgId, folderId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ ids: z.array(id).min(1).max(200) }), await readJson(ctx.req, 16 * KB));
  return json({ deleted: deleteOrgMemories(ctx.db, { kind: "vault", userId }, orgId, folderId, body.ids) });
});

route("GET", "orgs/:id/log", (ctx, [orgId]) => {
  const userId = userOf(ctx);
  sealPending(ctx.db);
  const q = ctx.url.searchParams;
  const member = q.get("member");
  if (member !== null && !/^[A-Za-z0-9_-]{8,64}$/.test(member)) throw new HttpError(400, "Invalid member id.", "invalid");
  const fleet = q.get("fleet");
  if (fleet !== null && !/^[A-Za-z0-9_-]{8,64}$/.test(fleet)) throw new HttpError(400, "Invalid fleet id.", "invalid");
  const out = orgLogList(ctx.db, userId, orgId, { member, fleet, reads: q.get("reads") === "1", before: q.get("before"), limit: Number(q.get("limit")) || 200 });
  return json({ periodSeconds: serverConfig.sealSeconds, mode: anchorStatus().mode, ...out }, 200, { "cache-control": "no-store" });
});

route("GET", "orgs/:id/log/:eid/proof", (ctx, [orgId, entryId]) => {
  const userId = userOf(ctx);
  sealPending(ctx.db);
  return json(orgLogProof(ctx.db, userId, orgId, entryId), 200, { "cache-control": "no-store" });
});

// Budgets and pauses. Set by the owner and admins (a member pauses their own agents); no agent route reaches them.
route("PUT", "orgs/:id/budgets", async (ctx, [orgId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ scope: orgScopeShape, budget: orgBudgetShape.nullable() }), await readJson(ctx.req, 4 * KB));
  setOrgBudget(ctx.db, userId, orgId, body.scope, body.budget);
  return json({ ok: true });
});

const pauseShape = z.object({ paused: z.boolean() });

route("POST", "orgs/:id/agents/:mid/pause", async (ctx, [orgId, memberId]) => {
  const userId = userOf(ctx);
  pauseOrgAgent(ctx.db, userId, orgId, memberId, parse(pauseShape, await readJson(ctx.req, 4 * KB)).paused);
  return json({ ok: true });
});

route("POST", "orgs/:id/fleets/:fid/pause", async (ctx, [orgId, fleetId]) => {
  const userId = userOf(ctx);
  pauseOrgFleet(ctx.db, userId, orgId, fleetId, parse(pauseShape, await readJson(ctx.req, 4 * KB)).paused);
  return json({ ok: true });
});

route("GET", "orgs/:id/handoffs", (ctx, [orgId]) => json({ handoffs: orgHandoffs(ctx.db, userOf(ctx), orgId) }, 200, { "cache-control": "no-store" }));

// The sealed task, to the member whose agent received it. A line in the read log.
route("POST", "orgs/:id/handoffs/:hid/open", (ctx, [orgId, handoffId]) => json(openOrgHandoffFor(ctx.db, userOf(ctx), orgId, handoffId), 200, { "cache-control": "no-store" }));

// Requests to see or delete a person's data: for the owner and admins only. The node never learns the name.
route("GET", "orgs/:id/requests", (ctx, [orgId]) => json({ origin: serverConfig.origin || siteOrigin(ctx.req), requests: orgRequests(ctx.db, userOf(ctx), orgId) }, 200, { "cache-control": "no-store" }));

route("POST", "orgs/:id/requests", async (ctx, [orgId]) => {
  const userId = userOf(ctx);
  rateLimit(`org-request:${userId}`, 120, 3_600_000);
  openOrgRequest(ctx.db, userId, orgId, parse(z.object({ id, kind: z.enum(["see", "delete"]), names: orgNamesShape }), await readJson(ctx.req, 1 * MB)));
  return json({ ok: true }, 201);
});

route("POST", "orgs/:id/requests/:rid/search", async (ctx, [orgId, requestId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ folderId: id }), await readJson(ctx.req, 4 * KB));
  return json(searchOrgFolder(ctx.db, userId, orgId, requestId, body.folderId), 200, { "cache-control": "no-store" });
});

// The signed answer: carried out once and whole, or not at all.
route("POST", "orgs/:id/requests/:rid/answer", async (ctx, [orgId, requestId]) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({
      body: z.string().min(2).max(64 * 1024),
      signature: edSignature,
      items: z.array(z.object({ folderId: id, id, hash: sha256Shape })).max(5000),
      names: orgNamesShape,
    }),
    await readJson(ctx.req, 8 * MB),
  );
  return json(answerOrgRequest(ctx.db, userId, orgId, requestId, body, serverConfig.origin || siteOrigin(ctx.req)), 200, { "cache-control": "no-store" });
});

route("POST", "orgs/:id/requests/:rid/withdraw", (ctx, [orgId, requestId]) => {
  withdrawOrgRequest(ctx.db, userOf(ctx), orgId, requestId);
  return json({ ok: true });
});

route("POST", "orgs/:id/requests/:rid/forget", (ctx, [orgId, requestId]) => {
  forgetOrgRequest(ctx.db, userOf(ctx), orgId, requestId);
  return json({ ok: true });
});

// An agent in an organisation, through its app key. What it may open is set per folder; every listing and every memory served is in the organisation's read log and in its owner's.
route("GET", "connector/v1/orgs", (ctx) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "recall");
  return json({ appId: auth.appId, orgs: agentOrgs(ctx.db, auth) }, 200, { "cache-control": "no-store" });
});

route("GET", "connector/v1/orgs/:id/folders/:fid/index", (ctx, [orgId, folderId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "recall");
  return json({ appId: auth.appId, memories: orgFolderIndex(ctx.db, { kind: "agent", auth }, orgId, folderId) }, 200, { "cache-control": "no-store" });
});

route("POST", "connector/v1/orgs/:id/folders/:fid/read", async (ctx, [orgId, folderId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "recall");
  const body = parse(z.object({ ids: z.array(id).min(1).max(50) }), await readJson(ctx.req, 16 * KB));
  return json({ appId: auth.appId, ...orgRead(ctx.db, { kind: "agent", auth }, orgId, folderId, body.ids) }, 200, { "cache-control": "no-store" });
});

route("POST", "connector/v1/orgs/:id/folders/:fid/memories", async (ctx, [orgId, folderId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "remember");
  const body = parse(z.object({ memories: z.array(spaceMemoryShape).min(1).max(20) }), await readJson(ctx.req, 8 * MB));
  return json({ appId: auth.appId, saved: putOrgMemories(ctx.db, { kind: "agent", auth }, orgId, folderId, body.memories) }, 201);
});

route("POST", "connector/v1/orgs/:id/folders/:fid/forget", async (ctx, [orgId, folderId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "forget");
  const body = parse(z.object({ ids: z.array(id).min(1).max(50) }), await readJson(ctx.req, 16 * KB));
  return json({ appId: auth.appId, deleted: deleteOrgMemories(ctx.db, { kind: "agent", auth }, orgId, folderId, body.ids) });
});

// Tasks between agents of one fleet: a signed statement of ids and a box only the receiver opens.
route("GET", "connector/v1/orgs/:id/handoffs", (ctx, [orgId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "handoff");
  return json({ appId: auth.appId, ...agentHandoffs(ctx.db, auth, orgId) }, 200, { "cache-control": "no-store" });
});

route("POST", "connector/v1/orgs/:id/handoffs", async (ctx, [orgId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "handoff");
  return json({ appId: auth.appId, id: sendOrgHandoff(ctx.db, auth, orgId, parse(orgHandoffShape, await readJson(ctx.req, 256 * KB))) }, 201);
});

route("POST", "connector/v1/orgs/:id/handoffs/:hid/answer", async (ctx, [orgId, handoffId]) => {
  const auth = appOf(ctx);
  assertTool(ctx.db, auth, "handoff");
  answerOrgHandoff(ctx.db, auth, orgId, handoffId, parse(z.object({ answer: z.enum(["accepted", "declined"]) }), await readJson(ctx.req, 4 * KB)).answer);
  return json({ appId: auth.appId, ok: true });
});

// ---- live memory: told the moment something changes, and rules that wake an agent

const ruleShape = z
  .object({
    appId: id,
    scope: z.object({
      source: z.object({ kind: z.enum(["folder", "space", "org", "tasks", "agent"]), id, orgId: id.optional() }).strict(),
      kinds: z.array(z.enum(WAKE_KINDS)).min(1).max(WAKE_KINDS.length),
      write: z.array(id).max(200),
    }).strict(),
    sealed: envelope(32 * KB),
    enabled: z.boolean(),
    daily: z.number().int().min(1).max(LIVE.maxDaily),
    quiet: z.number().int().min(0).max(LIVE.maxQuietSeconds),
  })
  .strict();

route("GET", "live", (ctx) => {
  const userId = userOf(ctx);
  return json(liveView(ctx.db, userId, (appId) => connectionsOf(ctx.db, appId)));
});

route("PUT", "live/apps/:id", async (ctx, [appId]) => {
  const userId = userOf(ctx);
  setChanges(ctx.db, userId, appId, parse(z.object({ changes: z.boolean() }).strict(), await readJson(ctx.req, KB)).changes);
  return json({ ok: true });
});

route("POST", "apps/:id/pause", async (ctx, [appId]) => {
  const userId = userOf(ctx);
  pauseApp(ctx.db, userId, appId, parse(z.object({ paused: z.boolean() }).strict(), await readJson(ctx.req, KB)).paused);
  return json({ ok: true });
});

route("PUT", "live/rules/:id", async (ctx, [ruleId]) => {
  const userId = userOf(ctx);
  saveRule(ctx.db, userId, { id: parse(id, ruleId), ...parse(ruleShape, await readJson(ctx.req, 64 * KB)) });
  return json({ ok: true });
});

route("DELETE", "live/rules/:id", (ctx, [ruleId]) => {
  deleteRule(ctx.db, userOf(ctx), ruleId);
  return json({ ok: true });
});

const subscriber = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "Invalid name");

// The open connection. What travels on it is ids, a folder, a kind, a version and a number.
route("GET", "connector/v1/live", (ctx) => {
  const auth = appOf(ctx);
  rateLimit(`live:${auth.appId}`, 60, 60_000);
  return openLive(ctx.db, auth, parse(subscriber, ctx.url.searchParams.get("sub") ?? "main"));
});

route("POST", "connector/v1/live/ack", async (ctx) => {
  const auth = appOf(ctx);
  const body = parse(z.object({ sub: subscriber, seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), listed: z.boolean().optional() }).strict(), await readJson(ctx.req, KB));
  return json({ appId: auth.appId, acked: ackLive(ctx.db, auth, body.sub, body.seq, body.listed ?? false) });
});

// The wake an agent can take now, for a client that asks instead of holding a connection.
route("GET", "connector/v1/live/wake", (ctx) => {
  const auth = appOf(ctx);
  assertLive(ctx.db, auth);
  pumpLive(ctx.db);
  return json({ appId: auth.appId, id: readyWake(ctx.db, auth.appId) });
});

route("POST", "connector/v1/live/wakes/:id/start", async (ctx, [wakeId]) => {
  const auth = appOf(ctx);
  const body = parse(z.object({ seconds: z.number().int().min(10).max(LIVE.maxRunSeconds) }).strict(), await readJson(ctx.req, KB));
  return json({ appId: auth.appId, ...startWake(ctx.db, auth, wakeId, body.seconds) });
});

route("POST", "connector/v1/live/wakes/:id/end", async (ctx, [wakeId]) => {
  const auth = appOf(ctx);
  finishWake(ctx.db, auth, wakeId, parse(z.object({ result: z.enum(["done", "failed", "released"]) }).strict(), await readJson(ctx.req, KB)).result);
  return json({ appId: auth.appId, ok: true });
});

// ---- protected folders: the owner's yes for each read

route("PUT", "folders/:id/protect", async (ctx, [folderId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ protected: z.boolean(), meta: envelope(4096) }), await readJson(ctx.req, 16 * KB));
  setProtected(ctx.db, userId, folderId, body.protected, body.meta);
  return json({ ok: true });
});

route("GET", "access", (ctx) => json({ requests: listRequests(ctx.db, userOf(ctx)) }));

// The owner's device asks too, when the AI self it runs (for a link, the public page or another self) needs a protected folder.
route("POST", "access", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`access:${userId}`, 60, 60_000);
  const body = parse(
    z.object({
      id,
      requester: requesterShape,
      requesterKind: z.enum(["link", "public", "meet", "self"]),
      folderId: id,
      memoryIds: z.array(id).max(50),
      approve: z.boolean().optional(),
    }),
    await readJson(ctx.req, 16 * KB),
  );
  let req = requestAccess(ctx.db, userId, { id: body.id, requester: body.requester, requesterKind: body.requesterKind, folderId: body.folderId, memoryIds: body.memoryIds, scope: "read" });
  // A yes given on the vault screen itself, for the owner's own test chat.
  if (body.approve && req.state === "pending") req = answerRequest(ctx.db, userId, req.id, true);
  return json({ request: req }, 201);
});

route("POST", "access/:id/approve", (ctx, [requestId]) => json({ request: answerRequest(ctx.db, userOf(ctx), requestId, true) }));
route("POST", "access/:id/deny", (ctx, [requestId]) => json({ request: answerRequest(ctx.db, userOf(ctx), requestId, false) }));

route("POST", "access/:id/use", async (ctx, [requestId]) => {
  const userId = userOf(ctx);
  useApproval(ctx.db, userId, requestId, parse(z.object({ memoryIds: z.array(id).min(1).max(50) }), await readJson(ctx.req, 16 * KB)).memoryIds);
  return json({ ok: true });
});

// ---- live sync: sources under the vault key; fetching and encrypting happen on the device

route("GET", "sync/config", () => json({ clients: serverConfig.syncClients }));

route("GET", "sync", (ctx) => json({ sources: listSources(ctx.db, userOf(ctx)) }));

route("POST", "sync", async (ctx) => {
  const userId = userOf(ctx);
  addSource(ctx.db, userId, parse(z.object({ id, folderId: id, ownerBox: envelope(256 * KB), rev: z.number().int().min(0) }), await readJson(ctx.req, 300 * KB)));
  return json({ ok: true }, 201);
});

route("PUT", "sync/:id", async (ctx, [sourceId]) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({ ownerBox: envelope(256 * KB), rev: z.number().int().min(0), appBox: envelope(256 * KB).nullable().optional(), appRev: z.number().int().min(0).optional(), synced: z.boolean().optional() }),
    await readJson(ctx.req, 600 * KB),
  );
  return json({ source: saveSource(ctx.db, userId, sourceId, body) });
});

route("POST", "sync/:id/pause", async (ctx, [sourceId]) => {
  const userId = userOf(ctx);
  pauseSource(ctx.db, userId, sourceId, parse(z.object({ paused: z.boolean() }), await readJson(ctx.req, 4 * KB)).paused);
  return json({ ok: true });
});

route("DELETE", "sync/:id", (ctx, [sourceId]) => {
  removeSource(ctx.db, userOf(ctx), sourceId);
  return json({ ok: true });
});

route("PUT", "sync/:id/app", async (ctx, [sourceId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ appId: id, appBox: envelope(256 * KB), appRev: z.number().int().min(0), wrappedKey: envelope(256) }), await readJson(ctx.req, 300 * KB));
  setSourceApp(ctx.db, userId, sourceId, body);
  return json({ ok: true });
});

route("DELETE", "sync/:id/app", (ctx, [sourceId]) => {
  setSourceApp(ctx.db, userOf(ctx), sourceId, null);
  return json({ ok: true });
});

route("GET", "connector/v1/sync", (ctx) => {
  const auth = appOf(ctx);
  return json({ appId: auth.appId, sources: appSources(ctx.db, auth) });
});

route("PUT", "connector/v1/sync/:id", async (ctx, [sourceId]) => {
  const auth = appOf(ctx);
  const body = parse(z.object({ box: envelope(256 * KB), rev: z.number().int().min(0) }), await readJson(ctx.req, 300 * KB));
  saveAppSource(ctx.db, auth, sourceId, body.box, body.rev);
  return json({ ok: true });
});

route("POST", "connector/v1/sync/:id/memories", async (ctx, [sourceId]) => {
  const auth = appOf(ctx);
  const body = parse(z.object({ memories: z.array(z.object({ id, folderId: id, head: envelope(64_000), body: envelope(3_000_000) })).min(1).max(100) }), await readJson(ctx.req, 24 * MB));
  return json({ appId: auth.appId, saved: syncWrite(ctx.db, auth, sourceId, body.memories) }, 201);
});

route("POST", "connector/v1/sync/:id/delete", async (ctx, [sourceId]) => {
  const auth = appOf(ctx);
  const body = parse(z.object({ ids: z.array(id).min(1).max(500) }), await readJson(ctx.req, 64 * KB));
  return json({ appId: auth.appId, deleted: syncDelete(ctx.db, auth, sourceId, body.ids) });
});

// ---- the public AI self: the owner's settings and public copy

const publicShape = z.object({
  id,
  handle: z.string().refine(isHandle, "Expected a handle of 3 to 30 lowercase letters, digits, - or _"),
  name: z.string().trim().min(1).max(80),
  greeting: z.string().max(400),
  publicKey: boxPublicKey,
  ownerBox: envelope(128 * KB),
  appId: id.nullable(),
  appBox: envelope(128 * KB).nullable(),
  perVisitorHour: z.number().int().min(1).max(PUBLIC_MAX_PER_VISITOR),
  showAnswers: z.boolean(),
  enabled: z.boolean(),
  voice: z.boolean().optional(),
});

route("GET", "public/self", (ctx) => {
  const userId = userOf(ctx);
  return json({ self: ownerPublicSelf(ctx.db, userId), items: ownerItems(ctx.db, userId) });
});

route("PUT", "public/self", async (ctx) => {
  const userId = userOf(ctx);
  savePublicSelf(ctx.db, userId, parse(publicShape, await readJson(ctx.req, 300 * KB)));
  return json({ self: ownerPublicSelf(ctx.db, userId) });
});

route("DELETE", "public/self", (ctx) => {
  deletePublicSelf(ctx.db, userOf(ctx));
  return json({ ok: true });
});

route("PUT", "public/self/items", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ items: z.array(publicItemShape).max(2000), hash: z.string().regex(/^[0-9a-f]{64}$/) }), await readJson(ctx.req, 10 * MB));
  return json({ published: publishItems(ctx.db, userId, body.items, body.hash) });
});

route("POST", "public/wall/:id/hide", async (ctx, [answerId]) => {
  const userId = userOf(ctx);
  hideAnswer(ctx.db, userId, answerId, parse(z.object({ hidden: z.boolean() }), await readJson(ctx.req, 4 * KB)).hidden);
  return json({ ok: true });
});

route("GET", "public/pending", (ctx) => {
  const userId = userOf(ctx);
  if (frozenAt(ctx.db, userId)) return json({ questions: [] });
  return json({ questions: publicPending(ctx.db, { kind: "vault", userId }) });
});

const publicAnswerShape = z.object({ sealed: relay(64 * KB), note: sealed(128 * KB), cited: z.number().int().min(0).max(50), wall: wallShape.nullable() });

route("POST", "public/questions/:id/answer", async (ctx, [questionId]) => {
  const userId = userOf(ctx);
  answerPublic(ctx.db, { kind: "vault", userId }, questionId, parse(publicAnswerShape, await readJson(ctx.req, 200 * KB)));
  return json({ ok: true });
});

route("GET", "connector/v1/public", (ctx) => {
  const auth = appOf(ctx);
  return json({ appId: auth.appId, self: appPublicSelf(ctx.db, auth) });
});

route("GET", "connector/v1/public/pending", (ctx) => {
  const auth = appOf(ctx);
  assertNotFrozen(ctx, auth.userId);
  return json({ appId: auth.appId, questions: publicPending(ctx.db, { kind: "app", auth }) });
});

route("POST", "connector/v1/public/questions/:id/answer", async (ctx, [questionId]) => {
  const auth = appOf(ctx);
  answerPublic(ctx.db, { kind: "app", auth }, questionId, parse(publicAnswerShape, await readJson(ctx.req, 200 * KB)));
  return json({ ok: true });
});

// ---- the public page at /@handle: anyone may read it and ask; the server relays boxes

route("GET", "public/at/:handle", (ctx, [handle]) => {
  rateLimit(`public-read:${clientIp(ctx.req)}`, 120, 60_000);
  return json(publicPage(ctx.db, handle.toLowerCase()));
});

route("GET", "public/at/:handle/items/:id", (ctx, [handle, itemId]) => {
  rateLimit(`public-read:${clientIp(ctx.req)}`, 120, 60_000);
  return json(publicItem(ctx.db, handle.toLowerCase(), itemId));
});

route("POST", "public/at/:handle/questions", async (ctx, [handle]) => {
  const ip = clientIp(ctx.req);
  const page = publicPage(ctx.db, handle.toLowerCase());
  rateLimit(`public-ask:${ip}`, VISITOR_QUESTIONS[page.holder ?? "none"], 60_000);
  const body = parse(z.object({ id, sessionId: id, askerKey: boxPublicKey, sealed: relay(64 * KB) }), await readJson(ctx.req, 80 * KB));
  return json(askPublic(ctx.db, page.handle, visitorOf(ip, page.id), body), 201);
});

route("GET", "public/at/:handle/questions/:qid", (ctx, [handle, questionId]) => {
  rateLimit(`public-poll:${clientIp(ctx.req)}`, 240, 60_000);
  return json(publicQuestionStatus(ctx.db, handle.toLowerCase(), questionId));
});

// ---- selves meet selves: invites, answers and turns, all boxes the server cannot open

route("GET", "meets", (ctx) => json({ meets: listMeets(ctx.db, userOf(ctx)) }));

route("POST", "meets", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ id, toKey: boxPublicKey, invite: sealed(8 * KB), box: envelope(64 * KB), turnLimit: z.number().int().min(2).max(12) }), await readJson(ctx.req, 100 * KB));
  return json({ meet: invite(ctx.db, userId, body) }, 201);
});

route("POST", "meets/:id/accept", async (ctx, [meetId]) => {
  const userId = userOf(ctx);
  return json({ meet: acceptMeet(ctx.db, userId, meetId, parse(z.object({ answer: sealed(8 * KB), box: envelope(64 * KB) }), await readJson(ctx.req, 100 * KB))) });
});

route("POST", "meets/:id/decline", (ctx, [meetId]) => {
  declineMeet(ctx.db, userOf(ctx), meetId);
  return json({ ok: true });
});

route("POST", "meets/:id/stop", (ctx, [meetId]) => {
  stopMeet(ctx.db, userOf(ctx), meetId);
  return json({ ok: true });
});

route("DELETE", "meets/:id", (ctx, [meetId]) => {
  removeMeet(ctx.db, userOf(ctx), meetId);
  return json({ ok: true });
});

route("GET", "meets/waiting", (ctx) => json({ meets: meetsWaiting(ctx.db, userOf(ctx)) }));

route("POST", "meets/:id/turns", async (ctx, [meetId]) => {
  const userId = userOf(ctx);
  rateLimit(`meet-turn:${userId}`, 30, 60_000);
  const body = parse(z.object({ turn: z.number().int().min(1).max(12), box: meetBox, done: z.boolean(), cited: z.number().int().min(0).max(50) }), await readJson(ctx.req, 32 * KB));
  return json({ meet: addTurn(ctx.db, userId, meetId, body) }, 201);
});

// ---- private matching: two vaults compare lists, each learns only what both hold; every step a box the server cannot open

route("GET", "matches", (ctx) => json({ matches: listMatches(ctx.db, userOf(ctx)) }));

route("GET", "matches/waiting", (ctx) => json({ matches: matchesToFinish(ctx.db, userOf(ctx)) }));

route("POST", "matches", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`match-invite:${userId}`, 20, 3_600_000);
  const body = parse(z.object({ id, toKey: boxPublicKey, invite: matchStep, box: envelope(32 * KB) }), await readJson(ctx.req, 64 * KB));
  return json({ match: inviteMatch(ctx.db, userId, body) }, 201);
});

route("POST", "matches/:id/answer", async (ctx, [matchId]) => {
  const userId = userOf(ctx);
  return json({ match: answerMatch(ctx.db, userId, matchId, parse(z.object({ answer: matchStep, box: envelope(32 * KB) }), await readJson(ctx.req, 64 * KB))) });
});

route("POST", "matches/:id/finish", async (ctx, [matchId]) => {
  const userId = userOf(ctx);
  return json({ match: finishMatch(ctx.db, userId, matchId, parse(z.object({ finish: matchStep, box: envelope(32 * KB) }), await readJson(ctx.req, 64 * KB))) });
});

route("POST", "matches/:id/decline", (ctx, [matchId]) => {
  declineMatch(ctx.db, userOf(ctx), matchId);
  return json({ ok: true });
});

route("POST", "matches/:id/stop", (ctx, [matchId]) => {
  stopMatch(ctx.db, userOf(ctx), matchId);
  return json({ ok: true });
});

route("DELETE", "matches/:id", (ctx, [matchId]) => {
  removeMatch(ctx.db, userOf(ctx), matchId);
  return json({ ok: true });
});

// ---- encrypted rooms: many vaults, a chain of signed entries, a room key per epoch the server never holds

const roomEntryShape = z.object({
  entry: z.object({
    room: id,
    seq: z.number().int().min(1).max(1_000_000),
    prev: hex32.nullable(),
    epoch: z.number().int().min(1).max(1_000_000),
    by: signKey,
    kind: z.enum(["epoch", "say", "leave"]),
    body: z.string().max(24_000),
    at: isoTime,
  }),
  signature: edSignature,
});

route("GET", "rooms", (ctx) => json({ rooms: listRooms(ctx.db, userOf(ctx)) }));

route("POST", "rooms", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`room-open:${userId}`, 30, 3_600_000);
  return json({ room: openRoom(ctx.db, userId, parse(roomEntryShape, await readJson(ctx.req, 64 * KB))) }, 201);
});

route("GET", "rooms/:id/entries", (ctx, [roomId]) => {
  const after = Number(ctx.url.searchParams.get("after") ?? 0);
  return json(roomEntries(ctx.db, userOf(ctx), roomId, Number.isFinite(after) && after > 0 ? after : 0));
});

route("POST", "rooms/:id/entries", async (ctx, [roomId]) => {
  const userId = userOf(ctx);
  rateLimit(`room-entry:${userId}`, 240, 60_000);
  return json({ room: addRoomEntry(ctx.db, userId, roomId, parse(roomEntryShape, await readJson(ctx.req, 64 * KB))) }, 201);
});

route("POST", "rooms/:id/invites", async (ctx, [roomId]) => {
  const userId = userOf(ctx);
  rateLimit(`room-invite:${userId}`, 60, 3_600_000);
  return json({ room: inviteToRoom(ctx.db, userId, roomId, parse(z.object({ toKey: boxPublicKey, invite: roomStep }), await readJson(ctx.req, 16 * KB))) }, 201);
});

route("DELETE", "rooms/:id/invites/:key", (ctx, [roomId, key]) => {
  withdrawInvite(ctx.db, userOf(ctx), roomId, parse(boxPublicKey, key));
  return json({ ok: true });
});

route("POST", "rooms/:id/accept", async (ctx, [roomId]) => {
  const userId = userOf(ctx);
  return json({ room: acceptRoom(ctx.db, userId, roomId, parse(z.object({ answer: roomStep }), await readJson(ctx.req, 16 * KB))) });
});

route("POST", "rooms/:id/decline", (ctx, [roomId]) => {
  declineRoom(ctx.db, userOf(ctx), roomId);
  return json({ ok: true });
});

route("PUT", "rooms/:id/box", async (ctx, [roomId]) => {
  const userId = userOf(ctx);
  setRoomBox(ctx.db, userId, roomId, parse(z.object({ box: envelope(4 * KB) }), await readJson(ctx.req, 16 * KB)).box);
  return json({ ok: true });
});

route("DELETE", "rooms/:id", (ctx, [roomId]) => {
  removeRoom(ctx.db, userOf(ctx), roomId);
  return json({ ok: true });
});

// ---- introductions: cards compared blinded, ranked on the device, sent only with a yes from each side

route("GET", "intros/card", (ctx) => json({ card: getIntroCard(ctx.db, userOf(ctx)) }));

route("PUT", "intros/card", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`intro-card:${userId}`, 60, 3_600_000);
  const body = parse(z.object({ introKey: boxPublicKey, box: envelope(32 * KB), reputation: z.boolean(), open: z.boolean() }), await readJson(ctx.req, 48 * KB));
  return json({ card: putIntroCard(ctx.db, userId, body) });
});

route("GET", "intros", (ctx) => json(listIntros(ctx.db, userOf(ctx))));

route("GET", "intros/candidates", (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`intro-look:${userId}`, 30, 3_600_000);
  return json({ candidates: introCandidates(ctx.db, userId) });
});

route("POST", "intros/compares", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`intro-compare:${userId}`, 40, 3_600_000);
  const body = parse(z.object({ id, toKey: boxPublicKey, eph: boxPublicKey, query: introStep, box: envelope(32 * KB) }), await readJson(ctx.req, 64 * KB));
  return json(askCompare(ctx.db, userId, body), 201);
});

route("GET", "intros/compares/waiting", (ctx) => json({ compares: comparesToAnswer(ctx.db, userOf(ctx)) }));

route("GET", "intros/compares/finish", (ctx) => json({ compares: comparesToFinish(ctx.db, userOf(ctx)) }));

route("POST", "intros/compares/:id/answer", async (ctx, [introId]) => {
  const userId = userOf(ctx);
  answerCompare(ctx.db, userId, introId, parse(z.object({ answer: introStep, box: envelope(32 * KB) }), await readJson(ctx.req, 64 * KB)));
  return json({ ok: true });
});

route("POST", "intros/compares/:id/finish", async (ctx, [introId]) => {
  const userId = userOf(ctx);
  finishCompare(ctx.db, userId, introId, parse(z.object({ box: envelope(32 * KB) }), await readJson(ctx.req, 48 * KB)));
  return json({ ok: true });
});

route("POST", "intros/:id/dismiss", (ctx, [introId]) => {
  dismissIntro(ctx.db, userOf(ctx), introId);
  return json({ ok: true });
});

route("POST", "intros/:id/send", async (ctx, [introId]) => {
  const userId = userOf(ctx);
  rateLimit(`intro-send:${userId}`, 20, 3_600_000);
  return json({ intro: sendIntro(ctx.db, userId, introId, parse(z.object({ request: introStep, box: envelope(32 * KB) }), await readJson(ctx.req, 64 * KB))) });
});

route("POST", "intros/:id/accept", async (ctx, [introId]) => {
  const userId = userOf(ctx);
  return json({ intro: acceptIntro(ctx.db, userId, introId, parse(z.object({ reply: introStep, box: envelope(32 * KB) }), await readJson(ctx.req, 64 * KB))) });
});

route("POST", "intros/:id/decline", (ctx, [introId]) => {
  declineIntro(ctx.db, userOf(ctx), introId);
  return json({ ok: true });
});

route("POST", "intros/:id/withdraw", (ctx, [introId]) => {
  withdrawIntro(ctx.db, userOf(ctx), introId);
  return json({ ok: true });
});

route("PUT", "intros/:id/box", async (ctx, [introId]) => {
  const userId = userOf(ctx);
  setIntroBox(ctx.db, userId, introId, parse(z.object({ box: envelope(32 * KB) }), await readJson(ctx.req, 48 * KB)).box);
  return json({ ok: true });
});

route("POST", "intros/:id/room", async (ctx, [introId]) => {
  const userId = userOf(ctx);
  return json({ intro: linkIntroRoom(ctx.db, userId, introId, parse(z.object({ roomId: id }), await readJson(ctx.req, 4 * KB)).roomId) });
});

route("DELETE", "intros/:id", (ctx, [introId]) => {
  removeIntro(ctx.db, userOf(ctx), introId);
  return json({ ok: true });
});

// ---- the AI self's identity: its self key, a signed statement, and where the registry is

route("GET", "identity/config", () => json({ chain: serverConfig.identityChain }));

// The public statement of a self key: what the registry's metadata address points at.
route("GET", "identity/at/:address", (ctx, [address]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new HttpError(400, "That is not an address.", "invalid");
  return new Response(publicStatement(ctx.db, address), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } });
});

route("POST", "self/identity", async (ctx) => {
  const userId = userOf(ctx);
  return json({ identity: setSelfKey(ctx.db, userId, parse(z.object({ address: evmAddress }), await readJson(ctx.req, 4 * KB)).address) }, 201);
});

route("PUT", "self/identity/statement", async (ctx) => {
  const userId = userOf(ctx);
  return json({ identity: putStatement(ctx.db, userId, parse(z.object({ statement: z.string().max(16 * KB) }), await readJson(ctx.req, 20 * KB)).statement) });
});

route("DELETE", "self/identity/statement", (ctx) => {
  withdrawStatement(ctx.db, userOf(ctx));
  return json({ ok: true });
});

// ---- receipts of what the AI self did on its own: a fingerprint for the seal, the receipt under the vault key

route("GET", "self/receipts", (ctx) => {
  sealPending(ctx.db);
  return json({ receipts: listReceipts(ctx.db, userOf(ctx)) });
});

route("POST", "self/receipts", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`receipts:${userId}`, 120, 60_000);
  const body = parse(z.object({ id, leaf: hex32, box: envelope(16 * KB) }), await readJson(ctx.req, 20 * KB));
  return json({ receipt: addReceipt(ctx.db, userId, body) }, 201);
});

route("DELETE", "self/receipts/:id", (ctx, [receiptId]) => {
  deleteReceipt(ctx.db, userOf(ctx), receiptId);
  return json({ ok: true });
});

// ---- a self that acts: apps that may act within the thresholds, and steps with mail, invites and offers

const actArea = z.enum(["mail", "calendar", "negotiation"]);
const actShape = z.object({ id, area: actArea, state: z.enum(["allowed", "waiting", "refused"]), box: sealed(256 * KB) });

route("PUT", "apps/:id/acting", async (ctx, [appId]) => {
  const body = parse(z.object({ config: envelope(128 * KB) }), await readJson(ctx.req, 160 * KB));
  setActApp(ctx.db, userOf(ctx), appId, body.config);
  return json({ ok: true });
});

route("DELETE", "apps/:id/acting", (ctx, [appId]) => {
  setActApp(ctx.db, userOf(ctx), appId, null);
  return json({ ok: true });
});

route("GET", "acting", (ctx) => {
  const userId = userOf(ctx);
  const since = ctx.url.searchParams.get("since");
  return json({ acts: listActs(ctx.db, userId), today: since && Number.isFinite(Date.parse(since)) ? aloneSince(ctx.db, userId, new Date(since).toISOString()) : null });
});

route("POST", "acting", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`acts:${userId}`, 120, 60_000);
  return json({ act: createAct(ctx.db, userId, null, parse(actShape, await readJson(ctx.req, 300 * KB))) }, 201);
});

route("POST", "acting/:id/decide", async (ctx, [actId]) => {
  const body = parse(z.object({ state: z.enum(["approved", "declined"]), answer: envelope(64 * KB).nullable() }), await readJson(ctx.req, 80 * KB));
  return json({ act: decideAct(ctx.db, userOf(ctx), actId, body) });
});

route("POST", "acting/:id/done", async (ctx, [actId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ receipt: z.object({ id, leaf: hex32, box: envelope(16 * KB) }) }), await readJson(ctx.req, 20 * KB));
  return json(finishAct(ctx.db, userId, null, actId, body.receipt));
});

route("DELETE", "acting/:id", (ctx, [actId]) => {
  deleteAct(ctx.db, userOf(ctx), actId);
  return json({ ok: true });
});

// An app the owner lets act: its thresholds (wrapped for it) and when the steps taken alone lately happened.
route("GET", "connector/v1/acting", (ctx) => {
  const auth = appOf(ctx);
  return json({ appId: auth.appId, ...actingForApp(ctx.db, auth) });
});

route("POST", "connector/v1/acting", async (ctx) => {
  const auth = appOf(ctx);
  assertNotFrozen(ctx, auth.userId);
  rateLimit(`acts-app:${auth.appId}`, 60, 60_000);
  const a = createActForApp(ctx.db, auth, parse(actShape, await readJson(ctx.req, 300 * KB)));
  return json({ appId: auth.appId, act: { id: a.id, state: a.state, createdAt: a.createdAt } }, 201);
});

route("GET", "connector/v1/acting/:id", (ctx, [actId]) => {
  const auth = appOf(ctx);
  const a = actForApp(ctx.db, auth, actId);
  return json({ appId: auth.appId, act: { id: a.id, area: a.area, state: a.state, answer: a.answer, receiptId: a.receiptId, createdAt: a.createdAt, updatedAt: a.updatedAt } });
});

route("POST", "connector/v1/acting/:id/receipt", async (ctx, [actId]) => {
  const auth = appOf(ctx);
  rateLimit(`acts-app:${auth.appId}`, 60, 60_000);
  const body = parse(z.object({ receipt: z.object({ id, leaf: hex32, box: sealed(32 * KB) }) }), await readJson(ctx.req, 40 * KB));
  const r = finishActForApp(ctx.db, auth, actId, body.receipt);
  return json({ appId: auth.appId, act: { id: r.act.id, state: r.act.state }, receipt: { id: r.receipt.id, leaf: r.receipt.leaf, hour: r.receipt.hour } }, 201);
});

// ---- the AI self at work: drafts waiting for the owner, each sealed under the vault key

route("GET", "drafts", (ctx) => json({ drafts: listDrafts(ctx.db, userOf(ctx)) }));

route("POST", "drafts", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`drafts:${userId}`, 60, 60_000);
  const body = parse(z.object({ id, kind: z.enum(["reply", "plan", "answer", "payment"]), ref: z.string().regex(/^[A-Za-z0-9_:-]{4,140}$/).nullable(), box: envelope(160 * KB) }), await readJson(ctx.req, 200 * KB));
  return json({ draft: createDraft(ctx.db, userId, body) }, 201);
});

route("PUT", "drafts/:id", async (ctx, [draftId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ box: envelope(160 * KB), state: z.enum(["waiting", "approved", "discarded"]).optional(), learned: z.boolean().optional() }), await readJson(ctx.req, 200 * KB));
  return json({ draft: updateDraft(ctx.db, userId, draftId, body) });
});

route("DELETE", "drafts/:id", (ctx, [draftId]) => {
  deleteDraft(ctx.db, userOf(ctx), draftId);
  return json({ ok: true });
});

route("POST", "work/lessons", async (ctx) => {
  const userId = userOf(ctx);
  logLesson(ctx.db, userId, parse(z.object({ step: z.enum(["lesson-edited", "lesson-deleted"]) }), await readJson(ctx.req, 1 * KB)).step);
  return json({ ok: true });
});

// ---- proofs of a fact: the statement's hash goes into the log; the proof is complete once its hour is sealed

route("POST", "disclosures", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`disclose:${userId}`, 30, 60_000);
  const body = parse(z.object({ id, hash: hex32, box: envelope(MAX_PROOF_BYTES * 2) }), await readJson(ctx.req, MAX_PROOF_BYTES * 2 + 4 * KB));
  return json({ disclosure: createDisclosure(ctx.db, userId, body) }, 201);
});

route("PUT", "disclosures/:id", async (ctx, [disclosureId]) => {
  const userId = userOf(ctx);
  updateDisclosureBox(ctx.db, userId, disclosureId, parse(z.object({ box: envelope(MAX_PROOF_BYTES * 2) }), await readJson(ctx.req, MAX_PROOF_BYTES * 2 + 4 * KB)).box);
  return json({ ok: true });
});

route("GET", "disclosures/:id/anchor", (ctx, [disclosureId]) => json({ anchor: disclosureAnchor(ctx.db, userOf(ctx), disclosureId) }));

route("PUT", "disclosures/:id/publish", async (ctx, [disclosureId]) => {
  const userId = userOf(ctx);
  await publishDisclosure(ctx.db, userId, disclosureId, parse(z.object({ proof: z.string().max(MAX_PROOF_BYTES) }), await readJson(ctx.req, MAX_PROOF_BYTES + 4 * KB)).proof);
  return json({ ok: true });
});

route("DELETE", "disclosures/:id/publish", (ctx, [disclosureId]) => {
  unpublishDisclosure(ctx.db, userOf(ctx), disclosureId);
  return json({ ok: true });
});

route("DELETE", "disclosures/:id", (ctx, [disclosureId]) => {
  deleteDisclosure(ctx.db, userOf(ctx), disclosureId);
  return json({ ok: true });
});

// ---- proof requests: an app asks a question, the owner answers with a proof or says no

const proofAnswerShape = z.object({ disclosure: z.object({ id, hash: hex32, box: envelope(MAX_PROOF_BYTES * 2) }), answer: envelope(MAX_PROOF_BYTES * 2) });

route("GET", "proof-requests", (ctx) => json({ requests: listProofRequests(ctx.db, userOf(ctx)) }));

route("POST", "proof-requests/:id/answer", async (ctx, [requestId]) => {
  const userId = userOf(ctx);
  rateLimit(`disclose:${userId}`, 30, 60_000);
  const body = parse(proofAnswerShape, await readJson(ctx.req, MAX_PROOF_BYTES * 4 + 8 * KB));
  return json({ request: answerProofRequest(ctx.db, userId, requestId, body) });
});

route("POST", "proof-requests/:id/deny", (ctx, [requestId]) => json({ request: denyProofRequest(ctx.db, userOf(ctx), requestId) }));

route("DELETE", "proof-requests/:id", (ctx, [requestId]) => {
  deleteProofRequest(ctx.db, userOf(ctx), requestId);
  return json({ ok: true });
});

// An app asks: the request is sealed for the owner's vault; the server keeps its expiry and state.
route("POST", "connector/v1/proof-requests", async (ctx) => {
  const auth = appOf(ctx);
  rateLimit(`proof-asks:${auth.appId}`, 20, 60_000);
  const body = parse(z.object({ id, box: envelope(16 * KB), expiresAt: z.string().max(40) }), await readJson(ctx.req, 20 * KB));
  const r = createProofRequest(ctx.db, auth, body);
  return json({ appId: auth.appId, request: { id: r.id, state: r.state, expiresAt: r.expiresAt, createdAt: r.createdAt } }, 201);
});

route("GET", "connector/v1/proof-requests/:id", (ctx, [requestId]) => {
  const auth = appOf(ctx);
  return json({ appId: auth.appId, request: proofRequestForApp(ctx.db, auth, requestId) });
});

// A shared proof, by its link. It holds the one claim and its evidence. A shared privacy score is served the same way, with its seal once its hour is over.
route("GET", "proofs/:id", (ctx, [proofId]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  let text: string;
  try {
    text = publishedDisclosure(ctx.db, proofId);
  } catch (err) {
    const score = err instanceof HttpError && err.status === 404 ? sharedScoreProof(ctx.db, proofId) : null;
    if (!score) throw err;
    text = score;
  }
  return new Response(text, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
});

// ---- privacy scores owners chose to share, and the public picture they add up to

route("GET", "scores", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  const app = ctx.url.searchParams.get("app") ?? undefined;
  if (app !== undefined && !/^[a-z0-9:.-]{1,140}$/.test(app)) throw new HttpError(400, "Invalid app id.", "invalid");
  return new Response(JSON.stringify(scorePicture(ctx.db, { app })), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
});

// The hash is written without its 0x.
route("GET", "scores/status/:hash", (ctx, [hash]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  if (!/^[0-9a-fA-F]{64}$/.test(hash)) throw new HttpError(400, "Expected a 32-byte hash in hex, without 0x.", "invalid");
  const status = scoreStatus(ctx.db, `0x${hash}`);
  if (!status) throw new HttpError(404, "This site does not hold that score.", "no_score");
  return new Response(JSON.stringify({ status }), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
});

route("POST", "scores", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`score-share:${userId}`, 30, 3600_000);
  const body = parse(z.object({ id, appId: id, proof: z.string().max(MAX_SCORE_PROOF_BYTES) }), await readJson(ctx.req, MAX_SCORE_PROOF_BYTES + 4 * KB));
  return json({ score: shareScore(ctx.db, userId, siteOrigin(ctx.req), body) }, 201);
});

route("GET", "scores/mine", (ctx) => json({ scores: myScores(ctx.db, userOf(ctx)) }));

route("DELETE", "scores/mine/:id", (ctx, [scoreId]) => {
  const userId = userOf(ctx);
  withdrawScore(ctx.db, userId, scoreId);
  return json({ scores: myScores(ctx.db, userId) });
});

route("GET", "proof/space/:id", (ctx, [spaceId]) => json({ entry: spaceJoinEntry(ctx.db, userOf(ctx), spaceId) }));

// The tag of a team space's key for one epoch: set by a member for zero-knowledge proofs of membership, read by anyone checking one.
route("PUT", "spaces/:id/proof-tag", async (ctx, [spaceId]) => {
  const userId = userOf(ctx);
  rateLimit(`space-tag:${userId}`, 30, 60_000);
  const body = parse(z.object({ epoch: z.number().int().min(1), tag: hex32 }), await readJson(ctx.req, 4 * KB));
  setSpaceProofTag(ctx.db, userId, spaceId, body.epoch, body.tag);
  return json({ ok: true });
});

route("GET", "spaces/:id/proof-tag/:epoch", (ctx, [spaceId, epoch]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  const n = Number(epoch);
  const tag = Number.isInteger(n) && n >= 1 ? spaceProofTag(ctx.db, spaceId, n) : null;
  if (!tag) throw new HttpError(404, "This site has no tag for that space's key.", "no_tag");
  return new Response(JSON.stringify({ tag }), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
});

// ---- the emergency card: ciphertext under a key the server never receives

route("PUT", "emergency", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ id, card: envelope(16 * KB), ownerBox: envelope(24 * KB) }), await readJson(ctx.req, 48 * KB));
  return json({ card: putCard(ctx.db, userId, body) });
});

route("DELETE", "emergency", (ctx) => {
  revokeCard(ctx.db, userOf(ctx));
  return json({ ok: true });
});

route("GET", "emergency/opens", (ctx) => json({ opens: cardOpens(ctx.db, userOf(ctx)) }));

// Anyone with the link: the card's ciphertext. Each opening is logged for the owner without anything that identifies the opener.
route("GET", "e/:id", (ctx, [cardId]) => {
  rateLimit(`emergency:${clientIp(ctx.req)}`, 60, 60_000);
  assertNotMoved(ctx.db, "emergency", cardId);
  return json(openPublicCard(ctx.db, cardId, ctx.req));
});

// ---- sealed agreements between two vaults

route("GET", "agreements", (ctx) => json({ agreements: listAgreements(ctx.db, userOf(ctx)) }));

route("GET", "agreements/peer/:key", (ctx, [key]) => {
  userOf(ctx);
  return json({ signingKey: peerSigningKey(ctx.db, parse(boxPublicKey, key)) });
});

route("POST", "agreements", async (ctx) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({
      id,
      toKey: boxPublicKey,
      hash: hex32,
      version: z.number().int().min(1).max(1000),
      previous: hex32.nullable(),
      offer: sealed(160 * KB),
      box: envelope(160 * KB),
      signature: edSignature,
    }),
    await readJson(ctx.req, 360 * KB),
  );
  return json({ agreement: proposeAgreement(ctx.db, userId, body) }, 201);
});

route("POST", "agreements/:id/sign", async (ctx, [agreementId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ signature: edSignature, box: envelope(160 * KB) }), await readJson(ctx.req, 180 * KB));
  return json({ agreement: signAgreementRow(ctx.db, userId, agreementId, body) });
});

route("POST", "agreements/:id/decline", (ctx, [agreementId]) => {
  declineAgreement(ctx.db, userOf(ctx), agreementId);
  return json({ ok: true });
});

route("DELETE", "agreements/:id", (ctx, [agreementId]) => {
  removeAgreement(ctx.db, userOf(ctx), agreementId);
  return json({ ok: true });
});

route("GET", "agreements/:id/seal", (ctx, [agreementId]) => json({ seal: agreementSeal(ctx.db, userOf(ctx), agreementId), periodSeconds: serverConfig.sealSeconds }));

// ---- sealed reputation: verdicts on signed agreements, kept or broken

route("GET", "agreements/:id/verdict", (ctx, [agreementId]) => json(verdictTask(ctx.db, userOf(ctx), agreementId)));

route("POST", "agreements/:id/verdict", async (ctx, [agreementId]) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({
      verdict: z.object({
        agreement: hex32,
        by: signKey,
        about: signKey,
        outcome: z.enum(["kept", "broken"]),
        seq: z.number().int().min(1).max(1_000_000),
        prev: hex32.nullable(),
        at: z.string().max(40),
      }),
      signature: edSignature,
    }),
    await readJson(ctx.req, 8 * KB),
  );
  return json({ verdict: giveVerdict(ctx.db, userId, agreementId, body) }, 201);
});

route("GET", "reputation", (ctx) => {
  const r = reputationEntries(ctx.db, userOf(ctx));
  // The address a file names is the one the world reaches this node at, not the one a proxy passes the request on with.
  return json({ ...r, node: siteOrigin(ctx.req), periodSeconds: serverConfig.sealSeconds });
});

// Public: the head of a vault's chain of verdicts, so a reputation file shown anywhere can be checked for verdicts left off the end.
route("GET", "reputation/head/:key", (ctx, [key]) => {
  rateLimit(`rephead:${clientIp(ctx.req)}`, 120, 60_000);
  const head = publicHead(ctx.db, parse(signKey, key));
  if (!head) throw new HttpError(404, "This node keeps no vault with that signing key.", "no_vault");
  return json({ head });
});

// Public: a reputation kept on another node, asked for from here, so this node's verify page can check a file from any node.
route("POST", "reputation/remote", async (ctx) => {
  rateLimit(`repremote:${clientIp(ctx.req)}`, 30, 60_000);
  const body = parse(z.object({ node: z.string().min(1).max(300), key: signKey, hours: z.array(z.number().int().min(0).max(1e12)).max(MAX_CERT_HOURS).default([]) }), await readJson(ctx.req, 512 * KB));
  return json(await remoteReputation(body.node, body.key, body.hours));
});

// ---- knowledge packs: public and signed; followed from each follower's own vault

route("GET", "packs", (ctx) => json({ packs: listPacks(ctx.db, userOf(ctx)) }));

route("POST", "packs", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`packs:${userId}`, 20, 60_000);
  const body = parse(z.object({ folderId: id, pack: z.string().max(2_200_000) }), await readJson(ctx.req, 2_300_000));
  return json({ pack: publishPack(ctx.db, userId, body) }, 201);
});

route("DELETE", "packs/:id", (ctx, [packId]) => {
  deletePack(ctx.db, userOf(ctx), packId);
  return json({ ok: true });
});

route("POST", "packs/:id/log", async (ctx, [packId]) => {
  const userId = userOf(ctx);
  const body = parse(z.object({ step: z.enum(["followed", "updated", "unfollowed"]), version: z.number().int().min(0).max(100_000), items: z.number().int().min(0).max(10_000) }), await readJson(ctx.req, 2 * KB));
  logFollow(ctx.db, userId, packId, body.step, body.version, body.items);
  return json({ ok: true });
});

// A pack, by its link: the latest version, or one by number. Public, like the pack itself.
route("GET", "packs/at/:id", (ctx, [packId]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  assertNotMoved(ctx.db, "pack", packId);
  const v = ctx.url.searchParams.get("version");
  const version = v && /^\d{1,6}$/.test(v) ? Number(v) : undefined;
  return new Response(publicPack(ctx.db, packId, version), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } });
});

route("GET", "packs/at/:id/versions", (ctx, [packId]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json({ versions: packVersions(ctx.db, packId) });
});

// ---- shared memory: leaving it, and heirs

route("POST", "spaces/:id/leave", (ctx, [spaceId]) => {
  leaveSpace(ctx.db, userOf(ctx), spaceId);
  return json({ ok: true });
});

route("POST", "spaces/:id/heirs", async (ctx, [spaceId]) => {
  const userId = userOf(ctx);
  const body = parse(
    z.object({ id, publicKey: boxPublicKey, role: spaceRole, sealedKey: sealed(1024), tag: hexTag, label: envelope(1024), forMember: id.nullable() }),
    await readJson(ctx.req, 16 * KB),
  );
  addHeir(ctx.db, userId, spaceId, body as Parameters<typeof addHeir>[3]);
  return json({ ok: true }, 201);
});

route("DELETE", "spaces/:id/heirs/:hid", (ctx, [spaceId, heirId]) => {
  removeHeir(ctx.db, userOf(ctx), spaceId, heirId);
  return json({ ok: true });
});

// ---- the vault as one bundle, backups and restoring

// What this node keeps for the vault, for the owner's device to seal and store.
route("GET", "bundle", (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`bundle:${userId}`, 20, 60_000);
  return json({ body: bundleBody(ctx.db, userId, siteOrigin(ctx.req), "vault") });
});

route("POST", "backups", async (ctx) => {
  const userId = userOf(ctx);
  recordRun(ctx.db, userId, parse(runShape, await readJson(ctx.req, 80 * KB)));
  return json({ runs: listRuns(ctx.db, userId) }, 201);
});

route("PUT", "apps/:id/backup", async (ctx, [appId]) => {
  const userId = userOf(ctx);
  setBackupApp(ctx.db, userId, appId, parse(z.object({ box: envelope(128 * KB) }), await readJson(ctx.req, 160 * KB)).box);
  return json({ ok: true });
});

route("DELETE", "apps/:id/backup", (ctx, [appId]) => {
  setBackupApp(ctx.db, userOf(ctx), appId, null);
  return json({ ok: true });
});

route("GET", "connector/v1/backup", (ctx) => {
  const auth = appOf(ctx);
  return json({ appId: auth.appId, ...appBackup(ctx.db, auth) });
});

route("GET", "connector/v1/backup/bundle", (ctx) => {
  const auth = appOf(ctx);
  appBackup(ctx.db, auth);
  rateLimit(`bundle:${auth.userId}`, 20, 60_000);
  const body = bundleBody(ctx.db, auth.userId, siteOrigin(ctx.req), "connector");
  // The bundle carries every memory as ciphertext, those of protected folders too: that is on the record like any protected read.
  const guarded = new Set(body.folders.filter((f) => f.protected).map((f) => f.id));
  const inGuarded = body.memories.filter((m) => guarded.has(m.folderId)).length;
  if (inGuarded) logRead(ctx.db, auth, "protected", null, inGuarded);
  return json({ appId: auth.appId, body });
});

route("POST", "connector/v1/backup/done", async (ctx) => {
  const auth = appOf(ctx);
  recordAppRun(ctx.db, auth, parse(runShape, await readJson(ctx.req, 80 * KB)));
  return json({ ok: true }, 201);
});

// A bundle from a public address (an IPFS or Arweave gateway, a presigned bucket address), fetched for a restore. Nothing is kept.
route("POST", "restore/fetch", async (ctx) => {
  rateLimit(`restore-fetch:${clientIp(ctx.req)}`, 10, 60_000);
  assertSameOrigin(ctx.req);
  const { url } = parse(z.object({ url: z.string().url().max(4000) }), await readJson(ctx.req, 8 * KB));
  // https only (http only on this machine), and never into a private network unless this node allows it.
  remoteOrigin(new URL(url).origin);
  const res = await fetchRemote(url);
  if (!res.ok) throw new HttpError(502, `That address answered ${res.status}.`, "fetch_failed");
  return new Response(new Uint8Array(await res.arrayBuffer()), { status: 200, headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
});

// Restoring a bundle as a new vault on this node, with the owner's sign-in and a statement signed for this node.
route("POST", "restore", async (ctx) => {
  rateLimit(`restore:${clientIp(ctx.req)}`, 10, 60_000);
  assertSameOrigin(ctx.req);
  const body = parse(
    z.object({
      bundle: bundleShape,
      signIn: signInShape,
      statement: z.object({ issuedAt: isoTime, signature: edSignature }),
      arrival: z.object({ code: z.string().max(400), at: isoTime, signature: edSignature, redirectDays: z.number().int().min(1).max(MOVE_MAX_DAYS) }).optional(),
    }),
    await readJson(ctx.req, 512 * MB),
  );
  const origin = siteOrigin(ctx.req);
  let arrival: { moveId: string; from: string; secret: string } | null = null;
  if (body.arrival) {
    // A restore that ends a move: the move must be the one the old node holds for this bundle.
    const fetched = await fetchMove(body.arrival.code, origin);
    if (fetched.bundle.hash !== body.bundle.hash) throw new HttpError(400, "This bundle is not the one the move names.", "bad_bundle");
    const parts = body.arrival.code.split(".");
    arrival = { moveId: fetched.move.statement.id, from: fetched.from, secret: parts[3] };
  }
  const report = importBundle(ctx.db, body.bundle, origin, body.signIn, body.statement);
  let nodeRow: string | null = null;
  if (arrival && body.arrival) {
    nodeRow = recordArrival(ctx.db, report.userId, { ...arrival, at: body.arrival.at, signature: body.arrival.signature }, body.arrival.redirectDays);
  }
  const sessionToken = createSession(ctx.db, report.userId, null);
  const confirmed = nodeRow ? await notifyOldNode(ctx.db, report.userId, nodeRow) : null;
  return json({ report, confirmed }, 201, { "set-cookie": sessionCookie(ctx.req, sessionToken, serverConfig.sessionDays * 86400) });
});

// ---- nodes: where the vault lives, and moving it

route("GET", "nodes", (ctx) => json(vaultNodes(ctx.db, userOf(ctx), siteOrigin(ctx.req))));

route("POST", "nodes/moves", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`move:${userId}`, 10, 60_000);
  const body = parse(
    z.object({ move: z.object({ statement: z.record(z.string(), z.unknown()), signature: edSignature }), secretHash: sha256Shape, bundle: bundleShape }),
    await readJson(ctx.req, 512 * MB),
  );
  return json(startMove(ctx.db, userId, siteOrigin(ctx.req), body as unknown as Parameters<typeof startMove>[3]), 201);
});

route("DELETE", "nodes/moves/:id", (ctx, [moveId]) => {
  cancelMove(ctx.db, userOf(ctx), moveId);
  return json({ ok: true });
});

// The new node asks for the move with the secret from the move code.
route("GET", "nodes/moves/:id", (ctx, [moveId]) => {
  rateLimit(`move-fetch:${clientIp(ctx.req)}`, 30, 60_000);
  const m = /^Bearer\s+([A-Za-z0-9_-]{43})$/.exec((ctx.req.headers.get("authorization") ?? "").trim());
  if (!m) throw new HttpError(401, "This move needs its secret.", "no_secret");
  return json(sendMove(ctx.db, moveId, m[1]));
});

// The new node passes on the arrival the vault's key signed.
route("POST", "nodes/moves/:id/done", async (ctx, [moveId]) => {
  rateLimit(`move-done:${clientIp(ctx.req)}`, 30, 60_000);
  const m = /^Bearer\s+([A-Za-z0-9_-]{43})$/.exec((ctx.req.headers.get("authorization") ?? "").trim());
  if (!m) throw new HttpError(401, "This move needs its secret.", "no_secret");
  const body = parse(z.object({ at: isoTime, signature: edSignature }), await readJson(ctx.req, 4 * KB));
  return json(finishMove(ctx.db, moveId, m[1], body));
});

// The new node fetches a move from the old one, for the owner on the restore page.
route("POST", "nodes/arrive", async (ctx) => {
  rateLimit(`arrive:${clientIp(ctx.req)}`, 10, 60_000);
  assertSameOrigin(ctx.req);
  const { code } = parse(z.object({ code: z.string().max(400) }), await readJson(ctx.req, 4 * KB));
  const got = await fetchMove(code, siteOrigin(ctx.req));
  return json({ move: got.move, bundle: got.bundle });
});

route("POST", "nodes/:id/notify", async (ctx, [rowId]) => {
  const userId = userOf(ctx);
  return json({ confirmed: await notifyOldNode(ctx.db, userId, rowId) });
});

// ---- capture keys: made in the vault, used by a device or a shortcut

route("POST", "capture-keys", async (ctx) => {
  const userId = userOf(ctx);
  createCaptureKey(ctx.db, userId, parse(z.object({ id, tokenHash: sha256Shape, tag: hexTag, note: envelope(2048), plain: z.boolean() }), await readJson(ctx.req, 8 * KB)));
  return json({ captureKeys: listCaptureKeys(ctx.db, userId) }, 201);
});

route("DELETE", "capture-keys/:id", (ctx, [captureId]) => {
  const userId = userOf(ctx);
  revokeCaptureKey(ctx.db, userId, captureId);
  return json({ captureKeys: listCaptureKeys(ctx.db, userId) });
});

route("GET", "capture/v1/key", (ctx) => json(captureVaultKey(ctx.db, captureOf(ctx))));

route("POST", "capture/v1", async (ctx) => {
  const auth = captureOf(ctx);
  const body = parse(z.object({ id, sealed: sealed(3 * MB) }), await readJson(ctx.req, 4 * MB));
  return json(captureInto(ctx.db, auth, body.id, body.sealed), 201);
});

route("POST", "capture/v1/text", async (ctx) => {
  const auth = captureOf(ctx);
  const body = parse(z.object({ text: z.string().max(CAPTURE_TEXT_LIMIT), title: z.string().max(300).optional() }), await readJson(ctx.req, 16 * KB));
  return json(captureText(ctx.db, auth, body.text, body.title ?? ""), 201);
});

// ---- sessions with the public AI self

route("PUT", "public/self/sessions", async (ctx) => {
  const userId = userOf(ctx);
  return json({ offer: saveOffer(ctx.db, userId, parse(z.object({ offer: z.record(z.string(), z.unknown()) }), await readJson(ctx.req, 32 * KB)).offer) });
});

route("GET", "sessions", (ctx) => json(ownerSessions(ctx.db, userOf(ctx))));

route("POST", "sessions/:id/end", (ctx, [bookingId]) => {
  closeSession(ctx.db, userOf(ctx), bookingId, false);
  return json({ ok: true });
});

route("POST", "sessions/:id/block", (ctx, [bookingId]) => {
  closeSession(ctx.db, userOf(ctx), bookingId, true);
  return json({ ok: true });
});

route("GET", "public/at/:handle/sessions", (ctx, [handle]) => {
  rateLimit(`public-read:${clientIp(ctx.req)}`, 120, 60_000);
  assertNotMoved(ctx.db, "public", handle.toLowerCase());
  return json(publicOffer(ctx.db, handle.toLowerCase()));
});

route("POST", "public/at/:handle/sessions", async (ctx, [handle]) => {
  const ip = clientIp(ctx.req);
  rateLimit(`book:${ip}`, 6, 60_000);
  const offer = publicOffer(ctx.db, handle.toLowerCase());
  const body = parse(
    z.object({ id, slotStart: isoTime, topic: z.string().max(80), intake: sealed(32 * KB), tokenHash: sha256Shape, askerKey: boxPublicKey }),
    await readJson(ctx.req, 48 * KB),
  );
  return json(book(ctx.db, handle.toLowerCase(), visitorOf(ip, offer.selfId), { ...body, slotStart: new Date(body.slotStart).toISOString() }), 201);
});

route("GET", "sessions/:id", (ctx, [bookingId]) => {
  rateLimit(`session-read:${clientIp(ctx.req)}`, 240, 60_000);
  return json(sessionStatus(ctx.db, bookingId, sessionBearer(ctx)));
});

route("POST", "sessions/:id/questions", async (ctx, [bookingId]) => {
  rateLimit(`session-ask:${clientIp(ctx.req)}`, 8, 60_000);
  const body = parse(z.object({ id, sealed: relay(64 * KB) }), await readJson(ctx.req, 80 * KB));
  return json(askInSession(ctx.db, bookingId, sessionBearer(ctx), body), 201);
});

route("GET", "sessions/:id/questions/:qid", (ctx, [bookingId, questionId]) => {
  rateLimit(`session-poll:${clientIp(ctx.req)}`, 240, 60_000);
  return json(sessionQuestionStatus(ctx.db, bookingId, sessionBearer(ctx), questionId));
});

// ---- the immune system: what it caught goes on the record (counts only; the content never leaves the device)

const caughtShape = z.object({ where: z.enum(["quarantine", "self", "link", "public", "session", "meet", "legacy", "connector", "proposal"]), count: z.number().int().min(1).max(10_000), ref: z.string().regex(/^[A-Za-z0-9_-]{0,64}$/).optional() });

route("POST", "immune/caught", async (ctx) => {
  const userId = userOf(ctx);
  rateLimit(`immune:${userId}`, 60, 60_000);
  const body = parse(caughtShape, await readJson(ctx.req, 2 * KB));
  logRead(ctx.db, { appId: "immune", userId }, "injection", body.ref ? `${body.where}-${body.ref}` : body.where, body.count);
  return json({ ok: true }, 201);
});

route("POST", "connector/v1/immune", async (ctx) => {
  const auth = appOf(ctx);
  rateLimit(`immune:${auth.appId}`, 60, 60_000);
  const body = parse(caughtShape, await readJson(ctx.req, 2 * KB));
  logRead(ctx.db, auth, "injection", body.ref ? `${body.where}-${body.ref}` : body.where, body.count);
  void notifyAgent(ctx.db, auth, { kind: "problem", text: `text it handled carried hidden instructions; the immune system caught ${body.count} ${body.count === 1 ? "place" : "places"} on its machine before any model saw them.` }).catch(() => undefined);
  return json({ ok: true }, 201);
});

// The public record of the immune system's hourly test. Anyone may read it and check each round against its seal.
route("GET", "immune", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  sealPending(ctx.db);
  const limit = Math.min(Math.max(Number(ctx.url.searchParams.get("limit")) || 24, 1), 168);
  return json(immuneRounds(ctx.db, limit), 200, { "access-control-allow-origin": "*" });
});

// ---- Sigil Kept: claims (public, proved on the team's own site), records, and the admin

const keptAddress = (v: string) => {
  if (!isAddress(v)) throw new HttpError(400, "A token address is 0x followed by 40 hex characters.", "invalid");
  return v.toLowerCase();
};
const claimShape = z.object({
  address: z.string().max(64),
  website: z.string().max(300),
  x: z.string().max(100),
  github: z.string().max(300).nullable().optional(),
  promises: z.array(z.unknown()).max(20).optional(),
});

/** What a claim's page may show: never the key, which only the team holds. */
function claimView(ctx: Ctx, id: string) {
  const claim = getClaim(ctx.db, id);
  if (!claim) throw new HttpError(404, "That claim was not found.", "kept_no_claim");
  const token = getToken(ctx.db, claim.address);
  return { claim, token: token ? { address: token.address, name: token.name, symbol: token.symbol } : null, fileUrl: `${claim.website}${KEPT_FILE}` };
}

route("POST", "kept/claims", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-claim:${clientIp(ctx.req)}`, 10, 3_600_000);
  const body = parse(claimShape, await readJson(ctx.req, 32 * KB));
  await lookupToken(ctx.db, keptAddress(body.address));
  await assertLockers(body.promises, keptAddress(body.address));
  const { claim, key, promises } = createClaim(ctx.db, { ...body, address: keptAddress(body.address) });
  return json({ ...claimView(ctx, claim.id), key, promises: promises.length }, 201);
});

route("GET", "kept/claims/:id", (ctx, [claimId]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json(claimView(ctx, claimId));
});

route("POST", "kept/claims/:id/check", async (ctx, [claimId]) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-check:${clientIp(ctx.req)}`, 20, 60_000);
  rateLimit(`kept-check-claim:${claimId}`, 6, 60_000);
  await runClaimCheck(ctx.db, claimId);
  return json(claimView(ctx, claimId));
});

route("POST", "kept/promises", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-promise:${clientIp(ctx.req)}`, 10, 3_600_000);
  const body = parse(z.object({ address: z.string().max(64), key: z.string().max(100), promises: z.array(z.unknown()).max(20) }), await readJson(ctx.req, 32 * KB));
  const added = await addPromises(ctx.db, { ...body, address: keptAddress(body.address) });
  return json({ added: added.length }, 201);
});

// A public record with its leaf and, once its hour is sealed, the proof to the seal's root.
route("GET", "kept/records/:id", (ctx, [recordId]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  sealPending(ctx.db);
  const r = getRecord(ctx.db, recordId);
  if (!r) throw new HttpError(404, "That record was not found.", "kept_no_record");
  const proof = r.sealed ? proofForLeaf(ctx.db, r.hour, r.leaf) : null;
  return json(
    { record: r.record, leaf: r.leaf, hour: r.hour, periodSeconds: serverConfig.sealSeconds, leafData: "sigil-kept-v1\\n + canonical JSON of record", sealed: r.sealed, proof },
    200,
    { "access-control-allow-origin": "*" },
  );
});

// A verified token's promises and their records, for anyone who wants the numbers behind the page.
route("GET", "kept/tokens/:address", (ctx, [address]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  const token = getToken(ctx.db, keptAddress(address));
  if (!token || token.hidden) throw new HttpError(404, "That token is not in Sigil Kept.", "kept_unknown");
  const promises = token.verified ? promisesFor(ctx.db, token.address).map((p) => promiseView(ctx.db, p)) : [];
  const v2 = token.verified ? { links: linksOf(ctx.db, token.address), wallets: walletsOf(ctx.db, token.address), updates: updatesOf(ctx.db, token.address, 20) } : { links: [], wallets: [], updates: [] };
  const alerts = token.verified ? alertsOf(ctx.db, token.address) : [];
  const withdrawn = token.verified ? withdrawnOf(ctx.db, token.address) : [];
  return json({ token, score: tokenScore(ctx.db, token.address), promises, alerts, withdrawn, ...v2 }, 200, { "access-control-allow-origin": "*" });
});

// ---- Kept v2: the link check, a team's own page tools, signed updates, and following a token

// Whose official list a pasted link or address is on.
route("GET", "kept/check", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json(checkLink(ctx.db, ctx.url.searchParams.get("q") ?? ""), 200, { "access-control-allow-origin": "*" });
});

// Every verified token's official hosts, links and wallets, and listed copies: what the browser extension checks pages against, on the visitor's own device.
route("GET", "kept/official", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json({ at: new Date().toISOString(), ...officialList(ctx.db) }, 200, { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" });
});

// Kept for apps: what Kept knows about up to 50 tokens at once (verified, warnings, not claimed, a copy), for launchpads,
// DEXs and wallets that show it next to the tokens they list. Open to any site.
route("GET", "kept/status", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  const tokens = (ctx.url.searchParams.get("tokens") ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  if (!tokens.length) throw new HttpError(400, "Add ?tokens= with up to 50 token addresses, separated by commas.", "invalid");
  if (tokens.length > 50) throw new HttpError(400, "Up to 50 tokens at once.", "invalid");
  return json({ at: new Date().toISOString(), tokens: statusOf(ctx.db, tokens) }, 200, { "access-control-allow-origin": "*", "cache-control": "public, max-age=60" });
});

// ---- Kept v3: checks for any token, insider tracing, bonds, pre-claims, the threat radar, the registry

const v3View = async (ctx: Ctx, address: string, run: boolean) => {
  const a = keptAddress(address);
  const checks = await checksFor(ctx.db, a, { run });
  const token = getToken(ctx.db, a);
  return {
    address: a,
    token: token && !token.hidden ? { name: token.name, symbol: token.symbol, verified: token.verified } : null,
    ...checks,
    lines: {
      sell: checks.sell ? sellLine(checks.sell) : null,
      xray: checks.xray ? xrayLine(checks.xray) : null,
      insiders: checks.insiders ? insiderLine(checks.insiders) : null,
    },
    bonds: bondsOf(ctx.db, a),
    threats: token?.verified ? threatsOf(ctx.db, a) : [],
    preclaim: (() => {
      const p = preclaimOf(ctx.db, a);
      return p ? { id: p.id, recordId: p.recordId, createdAt: p.createdAt, matchedAt: p.matchedAt } : null;
    })(),
  };
};

// What Kept knows from its own checks, without running anything.
route("GET", "kept/checks/:address", async (ctx, [address]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json(await v3View(ctx, address, false), 200, { "access-control-allow-origin": "*" });
});

// Runs the sell test and the X-ray when they are older than six hours, and queues the insider tracing.
route("POST", "kept/checks", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-checks:${clientIp(ctx.req)}`, 20, 10 * 60_000);
  const body = parse(z.object({ address: z.string().max(64) }), await readJson(ctx.req, 4 * KB));
  return json(await v3View(ctx, body.address, true));
});

route("GET", "kept/queue/:address", (ctx, [address]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json({ place: queuePlace(ctx.db, keptAddress(address)) });
});

// Pre-claims: a team claims its token from its launch wallet before the token exists.
route("POST", "kept/preclaims", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-preclaim:${clientIp(ctx.req)}`, 10, 3_600_000);
  const body = parse(z.object({ website: z.string().max(300), x: z.string().max(100), wallet: z.string().max(64), github: z.string().max(300).optional() }), await readJson(ctx.req, 8 * KB));
  const { preclaim, key } = startPreclaim(ctx.db, body);
  return json({ preclaim, key, fileUrl: `${preclaim.website}${KEPT_FILE}` }, 201);
});

route("GET", "kept/preclaims/:id", (ctx, [id]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  const p = getPreclaim(ctx.db, id);
  if (!p) throw new HttpError(404, "That pre-claim was not found.", "kept_no_claim");
  return json({ preclaim: p, fileUrl: `${p.website}${KEPT_FILE}` });
});

route("POST", "kept/preclaims/:id/confirm", async (ctx, [id]) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-preclaim-check:${clientIp(ctx.req)}`, 20, 60_000);
  const body = parse(z.object({ signature: z.string().max(200) }), await readJson(ctx.req, 4 * KB));
  return json({ preclaim: await confirmPreclaim(ctx.db, id, body.signature) });
});

// An X account that looks like a verified team's own, flagged by the extension. Only a handle is sent.
route("POST", "kept/threats", async (ctx) => {
  rateLimit(`kept-threat:${clientIp(ctx.req)}`, 30, 3_600_000);
  const body = parse(z.object({ handle: z.string().max(100) }), await readJson(ctx.req, 2 * KB));
  const r = reportHandle(ctx.db, { handle: body.handle, source: "extension" });
  return json({ noted: Boolean(r.threat), token: r.token }, 200, { "access-control-allow-origin": "*" });
});

// A team reports a fake account, or dismisses something on its radar, with its claim key.
route("POST", "kept/team/threats", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-team-write:${clientIp(ctx.req)}`, 20, 3_600_000);
  const body = parse(z.object({ address: z.string().max(64), key: z.string().max(200), handle: z.string().max(100).optional(), dismiss: z.string().max(64).optional() }), await readJson(ctx.req, 4 * KB));
  const { token } = claimByKey(ctx.db, keptAddress(body.address), body.key);
  if (body.dismiss) dismissThreat(ctx.db, token.address, body.dismiss);
  if (body.handle) reportHandle(ctx.db, { handle: body.handle, address: token.address, source: "team" });
  return json({ threats: threatsOf(ctx.db, token.address) });
});

// Kept Bond: where the contract is, for the team page to post a bond from the team's own wallet.
route("GET", "kept/bond", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json({ ...bondInfo(), totals: bondTotals(ctx.db) }, 200, { "access-control-allow-origin": "*" });
});

// The on-chain registry: where it is, for apps and contracts that read Kept from the chain.
route("GET", "kept/registry", (ctx) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  return json({ address: registryConfig.address, chainId: 4663, live: liveState(ctx.db) }, 200, { "access-control-allow-origin": "*", "cache-control": "public, max-age=60" });
});

// One update with its signature and the key to check it against.
route("GET", "kept/updates/:id", (ctx, [updateId]) => {
  rateLimit(`public:${clientIp(ctx.req)}`, 240, 60_000);
  const u = getUpdate(ctx.db, updateId);
  if (!u) throw new HttpError(404, "That update was not found.", "kept_no_update");
  return json({ statement: u.statement, signature: u.signature, record: u.recordId, message: "sigil-kept-update-v1\\n + canonical JSON of statement, Ed25519" }, 200, { "access-control-allow-origin": "*" });
});

const teamShape = z.object({ address: z.string().max(64), key: z.string().max(100) });

// A team opens its tools with its claim key (nothing is written).
route("POST", "kept/team/open", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-team:${clientIp(ctx.req)}`, 30, 15 * 60_000);
  const body = parse(teamShape, await readJson(ctx.req, 8 * KB));
  const { token } = claimByKey(ctx.db, keptAddress(body.address), body.key);
  const checks = await checksFor(ctx.db, token.address);
  const v3 = {
    clean: checks.clean,
    lines: { sell: checks.sell ? sellLine(checks.sell) : null, xray: checks.xray ? xrayLine(checks.xray) : null, insiders: checks.insiders ? insiderLine(checks.insiders) : null },
    bonds: bondsOf(ctx.db, token.address),
    bond: bondInfo(),
    threats: threatsOf(ctx.db, token.address),
    promises: promisesFor(ctx.db, token.address)
      .filter((p) => p.state === "approved")
      .map((p) => ({ id: p.id, text: promiseView(ctx.db, p).text, hash: promiseHash(p.id) })),
    followers: followerCount(ctx.db, token.address),
  };
  return json({ token, links: linksOf(ctx.db, token.address), wallets: walletsOf(ctx.db, token.address), updates: updatesOf(ctx.db, token.address, 20), v3 });
});

route("POST", "kept/team/links", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-team-write:${clientIp(ctx.req)}`, 20, 3_600_000);
  const body = parse(
    teamShape.extend({ add: z.array(z.object({ kind: z.string().max(20), value: z.string().max(300), label: z.string().max(100).optional() })).max(10).optional(), remove: z.array(z.string().max(64)).max(20).optional() }),
    await readJson(ctx.req, 32 * KB),
  );
  return json({ links: await setLinks(ctx.db, { ...body, address: keptAddress(body.address) }) });
});

route("POST", "kept/team/wallets", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-team-write:${clientIp(ctx.req)}`, 20, 3_600_000);
  const body = parse(
    teamShape.extend({ add: z.array(z.object({ wallet: z.string().max(64), label: z.string().max(100).optional() })).max(10).optional(), remove: z.array(z.string().max(64)).max(20).optional() }),
    await readJson(ctx.req, 16 * KB),
  );
  return json({ wallets: await setWallets(ctx.db, { ...body, address: keptAddress(body.address) }) });
});

route("POST", "kept/team/updates", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-team-write:${clientIp(ctx.req)}`, 20, 3_600_000);
  const body = parse(teamShape.extend({ statement: z.record(z.string(), z.unknown()), signature: z.string().max(200) }), await readJson(ctx.req, 16 * KB));
  const update = await postUpdate(ctx.db, { ...body, address: keptAddress(body.address) });
  return json({ update }, 201);
});

// Following: the server's public push key, then a browser's push subscription for one token.
route("GET", "kept/push-key", (ctx) => json({ publicKey: vapidKeys(ctx.db).publicKey }));

route("POST", "kept/follow", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-follow:${clientIp(ctx.req)}`, 60, 3_600_000);
  const body = parse(z.object({ address: z.string().max(64), subscription: z.unknown() }), await readJson(ctx.req, 8 * KB));
  return json(follow(ctx.db, keptAddress(body.address), body.subscription));
});

route("POST", "kept/unfollow", async (ctx) => {
  assertSameOrigin(ctx.req);
  rateLimit(`kept-follow:${clientIp(ctx.req)}`, 60, 3_600_000);
  const body = parse(z.object({ address: z.string().max(64), endpoint: z.string().max(1000) }), await readJson(ctx.req, 8 * KB));
  return json(unfollow(ctx.db, keptAddress(body.address), body.endpoint));
});

// The admin: the code first, then the one passkey (registered at the first sign-in with the right code).
route("POST", "kept/admin/start", async (ctx) => {
  assertSameOrigin(ctx.req);
  assertNotCrossSite(ctx.req);
  rateLimit(`kept-admin:${clientIp(ctx.req)}`, 10, 15 * 60_000);
  if (!adminConfigured()) throw new HttpError(403, "The admin is switched off: SIGIL_KEPT_ADMIN_CODE_HASH is not set.", "kept_admin_off");
  const body = parse(z.object({ code: z.string().max(256) }), await readJson(ctx.req, 2 * KB));
  if (!adminCodeMatches(body.code)) throw new HttpError(403, "That code is not right.", "kept_code");
  const stored = adminPasskey(ctx.db);
  if (!stored) return json({ mode: "register", ...(await adminRegistrationOptions(ctx.db, ctx.req)) });
  return json({ mode: "login", ...(await adminAuthenticationOptions(ctx.db, ctx.req, stored.credentialId)) });
});

route("POST", "kept/admin/finish", async (ctx) => {
  assertSameOrigin(ctx.req);
  assertNotCrossSite(ctx.req);
  rateLimit(`kept-admin:${clientIp(ctx.req)}`, 10, 15 * 60_000);
  if (!adminConfigured()) throw new HttpError(403, "The admin is switched off: SIGIL_KEPT_ADMIN_CODE_HASH is not set.", "kept_admin_off");
  const body = parse(z.object({ code: z.string().max(256), challengeId: id, response: z.unknown() }), await readJson(ctx.req, 64 * KB));
  if (!adminCodeMatches(body.code)) throw new HttpError(403, "That code is not right.", "kept_code");
  const stored = adminPasskey(ctx.db);
  if (!stored) {
    const passkey = await verifyAdminRegistration(ctx.db, ctx.req, body.challengeId, body.response);
    // Two first sign-ins at once: the second finds a passkey already there and is refused.
    try {
      saveAdminPasskey(ctx.db, passkey);
    } catch {
      throw new HttpError(409, "The admin passkey was registered already. Sign in again.", "kept_passkey");
    }
  } else {
    updateAdminCounter(ctx.db, await verifyAdminAuthentication(ctx.db, ctx.req, body.challengeId, body.response, stored));
  }
  return json({ ok: true }, 200, { "set-cookie": adminCookie(ctx.req, openAdminSession(ctx.db)) });
});

route("POST", "kept/admin/logout", (ctx) => {
  assertSameOrigin(ctx.req);
  closeAdminSession(ctx.db, getCookie(ctx.req, ADMIN_COOKIE));
  return json({ ok: true }, 200, { "set-cookie": adminCookie(ctx.req, "", 0) });
});

route("GET", "kept/admin/state", (ctx) => {
  assertAdmin(ctx.db, ctx.req);
  return json(adminState(ctx.db));
});

const reasonBody = async (ctx: Ctx) => parse(z.object({ reason: z.string().max(500).optional() }), await readJson(ctx.req, 4 * KB)).reason;

route("POST", "kept/admin/claims/:id/check", async (ctx, [claimId]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ claim: await runClaimCheck(ctx.db, claimId) });
});
route("POST", "kept/admin/claims/:id/approve", (ctx, [claimId]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ claim: approveClaim(ctx.db, claimId) });
});
route("POST", "kept/admin/claims/:id/reject", async (ctx, [claimId]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ claim: rejectClaim(ctx.db, claimId, await reasonBody(ctx)) });
});
route("POST", "kept/admin/promises/:id/approve", (ctx, [promiseId]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ promise: approvePromise(ctx.db, promiseId) });
});
route("POST", "kept/admin/promises/:id/reject", async (ctx, [promiseId]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ promise: rejectPromise(ctx.db, promiseId, await reasonBody(ctx)) });
});
// An approved promise that was a mistake: it leaves the score, Kept stops checking it, and the page says why.
route("POST", "kept/admin/promises/:id/withdraw", async (ctx, [promiseId]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ promise: withdrawPromise(ctx.db, promiseId, await reasonBody(ctx)) });
});
route("POST", "kept/admin/tokens/:address/rekey", (ctx, [address]) => {
  assertAdmin(ctx.db, ctx.req);
  return json(newClaimKey(ctx.db, keptAddress(address)));
});
route("POST", "kept/admin/tokens/:address/revoke", async (ctx, [address]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ token: revokeToken(ctx.db, keptAddress(address), await reasonBody(ctx)) });
});
route("POST", "kept/admin/tokens/:address/hide", async (ctx, [address]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ token: hideToken(ctx.db, keptAddress(address), true, await reasonBody(ctx)) });
});
route("POST", "kept/admin/tokens/:address/show", (ctx, [address]) => {
  assertAdmin(ctx.db, ctx.req);
  return json({ token: hideToken(ctx.db, keptAddress(address), false, null) });
});
// The hourly round, now: the listing and every promise.
route("POST", "kept/admin/run", async (ctx) => {
  assertAdmin(ctx.db, ctx.req);
  rateLimit("kept-admin-run", 6, 60_000);
  const summary = await keptTick(ctx.db, { force: true });
  return json({ summary: summary ?? "A round is running already." });
});

// ---- voice: the speech model the page loads when someone turns voice on

route("GET", "voice", () => json({ enabled: serverConfig.voiceEnabled, model: serverConfig.speechModel }));

// ---- the Telegram bot (web/src/server/telegram)

telegramRoutes({ route, userOf, appOf, parse });

// ---------------------------------------------------------------- dispatch

// Apps that run in a web page (Sign in with Sigil) call the connector routes from
// their own origin. These routes take a bearer token and never a cookie, so any
// origin may call them; what a token can do is set by the vault owner.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "600",
};

function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
}

function match(pattern: string, path: string[]): string[] | null {
  const parts = pattern.split("/");
  if (parts.length !== path.length) return null;
  const params: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].startsWith(":")) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(path[i])) return null;
      params.push(path[i]);
    } else if (parts[i] !== path[i]) return null;
  }
  return params;
}

export async function handleApi(req: Request, path: string[], db: Db = getDb()): Promise<Response> {
  const t0 = performance.now();
  const res = await answerApi(req, path, db);
  try {
    nudgeLive(db);
  } catch {
    // What was written stands; the next request or heartbeat hands it out.
  }
  try {
    recordRequest(db, performance.now() - t0, res.status);
  } catch {
    // Counting must never change an answer.
  }
  return res;
}

async function answerApi(req: Request, path: string[], db: Db): Promise<Response> {
  const ctx: Ctx = { req, db, method: req.method.toUpperCase(), path, url: new URL(req.url) };
  // Bearer-only routes: connectors, capture keys and node-to-node calls never use a cookie, so any origin may call them.
  // The published roots are public and read without a cookie: an app checking a proof in its own page reads them too.
  if (path[0] === "connector" || path[0] === "pass" || (path[0] === "seals" && path[1] === "roots" && path.length === 2) || (path[0] === "reputation" && path[1] === "head" && path.length === 3 && ctx.method !== "DELETE") || (path[0] === "capture" && path[1] === "v1") || (path[0] === "nodes" && path[1] === "moves" && path.length >= 3 && ctx.method !== "DELETE")) {
    if (ctx.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
    return withCors(await dispatch(ctx));
  }
  return dispatch(ctx);
}

async function dispatch(ctx: Ctx): Promise<Response> {
  const path = ctx.path;
  try {
    let pathMatched = false;
    for (const [method, pattern, handler] of routes) {
      const params = match(pattern, path);
      if (!params) continue;
      pathMatched = true;
      if (method === ctx.method) return await handler(ctx, params);
    }
    if (pathMatched) return json({ error: "Method not allowed.", code: "method" }, 405);
    return json({ error: "Not found.", code: "not_found" }, 404);
  } catch (err) {
    return errorResponse(err);
  }
}
