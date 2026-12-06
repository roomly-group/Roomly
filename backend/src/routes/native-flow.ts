import { createHash, randomUUID } from "node:crypto";
import { Router, raw, type IRouter, type Request, type Response } from "express";
import { z } from "zod";
import { requireAdmin, requireAuth, type AuthenticatedRequest } from "../middleware/auth.js";
import { chatReadLimiter, messageLimiter, photoUploadLimiter } from "../middleware/rateLimit.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { errorForLog, logger } from "../lib/logger.js";
import { postSystemMessage } from "../lib/chat-system.js";
import {
  CONTRACTS_BUCKET,
  DECLARATIONS_TABLE,
  DOCUMENTS_TABLE,
  PROPOSALS_TABLE,
  hasNeedDocument,
  loadRequestFlowState,
  needPartyOf,
  toProposal,
  type ProposalRow,
} from "../lib/contract-flow.js";
import { requireOwnerAccount } from "./contracts.js";
import { generatePayments } from "./contract-import.js";
import {
  AdminDeclarationDecisionBody,
  AdminDeclarationsResponse,
  CONTRACT_CITY,
  CONTRACT_FILE_MAX_BYTES,
  CONTRACT_FILE_MIME,
  ConcordatoListingData,
  ConversationProposalsResponse,
  NATIVE_FLOW_ROUTE_PATHS,
  OwnerNoticeBody,
  PROPOSAL_MAX_START_AHEAD_DAYS,
  ProposeTermsBody,
  SIGNED_CONTRACT_STATUSES,
  SignedDocumentUrlResponse,
  StudentDeclarationBody,
  UploadedRequestFile,
  WithdrawalBody,
  concordatoRentRange,
  deriveContractType,
  freeContractFirstTerm,
  freeContractSecondTerm,
  italianCityName,
  ownerNoticeDeadline,
  withdrawalEndDate,
  type Art3Reason,
  type ContractType,
  type NativeFlowErrorCode,
  type RentRegime,
} from "@workspace/api-zod";

// Contracts prepared by Roomly under the Napoli rules ("Fase B", migration 026):
//   - dates and rent proposed in the chat after the acceptance (owner or
//     student) and accepted by the other person; the type is derived from the
//     listing regime, the dates and the need, and the rent checked against the
//     accordo range when the proposal is made;
//   - the student's declaration for a transitorio studenti and its admin review;
//   - the PDF of the need of a transitorio ordinario;
//   - the attestazione of a signed canone concordato contract (admin);
//   - 4+4: the student's withdrawal and the owner's notice (art. 3).
// Every route checks that the caller is one of the two people of the request
// (or an admin) before reading or writing anything.

// ===================== CONFIGURATION =====================

/** Time zone and locale of "today" and of the dates written in the chat. */
const TIME_ZONE = "Europe/Rome" as const;
const MESSAGE_LOCALE = "it-IT" as const;
/** A signed link to a request PDF works this long (seconds). */
const DOCUMENT_URL_TTL_SECONDS = 60 as const;
/** Most declarations on the admin queue. */
const ADMIN_QUEUE_LIMIT = 200 as const;
/** How often the 4+4 renewal job runs (ms): once a day is enough for a yearly date. */
const TERMS_JOB_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Contracts renewed per job run. */
const TERMS_JOB_BATCH = 100 as const;
/** Unique violation in Postgres (one pending/accepted proposal, one live declaration). */
const PG_UNIQUE_VIOLATION = "23505" as const;

/** Contract type names written in the chat (Italian, like the other system lines). */
const TYPE_NAMES: Record<ContractType, string> = {
  transitorio_studenti: "transitorio per studenti",
  transitorio_ordinario: "transitorio ordinario",
  libero_4_4: "4+4 a canone libero",
};

/** System lines of this flow, written in Italian like the rest of the chat. */
const FLOW_MESSAGES = {
  proposal: (by: "proprietario" | "studente", terms: string) =>
    `${by === "proprietario" ? "Il proprietario" : "Lo studente"} propone: ${terms}`,
  accepted: (terms: string) => `Date e canone confermati: ${terms}`,
  refused: "Proposta di date e canone non accettata",
  withdrawn: "Proposta di date e canone ritirata",
  needDocument: "Caricato il documento dell'esigenza transitoria: Roomly lo controlla",
  declarationSent: "Lo studente ha inviato la dichiarazione per il contratto per studenti: Roomly la controlla",
  declarationApproved: "Dichiarazione dello studente approvata da Roomly",
  declarationRefused: "Dichiarazione dello studente da correggere: lo studente vede il motivo nella pagina del contratto",
  attestation: "Attestazione di rispondenza caricata da Roomly: ora il contratto può essere registrato",
  withdrawal: (end: string) => `Lo studente ha comunicato il recesso: il contratto termina il ${end}`,
  notice: (end: string) => `Il proprietario ha inviato la disdetta alla prima scadenza: il contratto termina il ${end}`,
} as const;

const router: IRouter = Router();
const IdParam = z.coerce.number().int().positive();

// ===================== HELPERS =====================

const todayIso = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

const addDays = (isoDate: string, days: number) => {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

/** "1 settembre 2027" */
const formatDate = (isoDate: string) =>
  new Intl.DateTimeFormat(MESSAGE_LOCALE, { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" }).format(
    new Date(`${isoDate}T00:00:00Z`),
  );

const formatEuro = (value: number) =>
  new Intl.NumberFormat(MESSAGE_LOCALE, { style: "currency", currency: "EUR", maximumFractionDigits: 2 }).format(value);

/** "dal 1 settembre 2027 al 31 agosto 2028, 450 € al mese (transitorio per studenti)" */
const termsText = (row: Pick<ProposalRow, "data_inizio" | "data_fine" | "canone_mensile" | "tipo_derivato">) =>
  `dal ${formatDate(row.data_inizio)} al ${formatDate(row.data_fine)}, ${formatEuro(Number(row.canone_mensile))} al mese (contratto ${TYPE_NAMES[row.tipo_derivato]})`;

function serverError(res: Response, label: string, error: unknown) {
  logger.error({ error: errorForLog(error) }, label);
  return res.status(500).json({ error: "Internal server error" });
}

/** An error the page turns into a friendly message (code → text in i18n-native-flow). */
function flowError(res: Response, status: number, code: NativeFlowErrorCode, extra: Record<string, number> = {}) {
  return res.status(status).json({ error: code, code, ...extra });
}

const isUniqueViolation = (error: unknown) => (error as { code?: string } | null)?.code === PG_UNIQUE_VIOLATION;

type RequestRoom = {
  id: number;
  proprietario_id: string;
  citta: string | null;
  prezzo: number | string | null;
  regime_canone: RentRegime;
  dati_concordato: unknown;
};

type RequestRow = {
  id: number;
  studente_id: string | null;
  stato_richiesta: string;
  stanza: RequestRoom | null;
};

/** The request and the caller's role in it; null when the caller is not one of its two people. */
async function loadRequest(conversationId: number, userId: string) {
  const { data, error } = await supabaseAdmin
    .from("conversazioni")
    .select("id, studente_id, stato_richiesta, stanza:stanza_id(id, proprietario_id, citta, prezzo, regime_canone, dati_concordato)")
    .eq("id", conversationId)
    .maybeSingle();
  if (error) throw error;
  const request = data as unknown as RequestRow | null;
  if (!request?.stanza) return null;
  if (request.stanza.proprietario_id === userId) return { request, room: request.stanza, role: "proprietario" as const };
  if (request.studente_id === userId) return { request, room: request.stanza, role: "studente" as const };
  return null;
}

/** True once Roomly prepared a (not cancelled) contract for the request: dates and rent are fixed then. */
async function requestHasContract(conversationId: number) {
  const { data, error } = await supabaseAdmin
    .from("contratti")
    .select("id")
    .eq("conversazione_id", conversationId)
    .neq("stato", "annullato")
    .limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
}

/** City of the room in Italian ("Naples" → "Napoli"). */
const roomCity = (room: RequestRoom) => (room.citta ? italianCityName(room.citta) : null);

/** Saved Napoli data of the room, or null when missing / not valid any more. */
const roomConcordato = (room: RequestRoom) => {
  const parsed = ConcordatoListingData.safeParse(room.dati_concordato);
  return parsed.success ? parsed.data : null;
};

/**
 * Why nobody can propose dates for this room right now (outside Napoli, or a
 * canone concordato listing without usable Napoli data), else null.
 */
function roomBlockedReason(room: RequestRoom): NativeFlowErrorCode | null {
  if (roomCity(room) !== CONTRACT_CITY) return "city_not_supported";
  if (room.regime_canone === "libero") return null;
  const data = roomConcordato(room);
  if (!data) return "listing_data_missing";
  const range = concordatoRentRange(data, "transitorio_studenti");
  return range.ok ? null : range.error;
}

/** Monthly rent ranges of the room per concordato type (null when not computable). */
function roomRanges(room: RequestRoom) {
  const data = room.regime_canone === "concordato" ? roomConcordato(room) : null;
  const rangeOf = (type: "transitorio_studenti" | "transitorio_ordinario") => {
    if (!data) return null;
    const range = concordatoRentRange(data, type);
    return range.ok ? { monthlyMin: range.range.monthlyMin, monthlyMax: range.range.monthlyMax } : null;
  };
  return { transitorio_studenti: rangeOf("transitorio_studenti"), transitorio_ordinario: rangeOf("transitorio_ordinario") };
}

/**
 * Stores one PDF of a request (need, enrolment certificate, attestazione) in
 * the private bucket and returns its row id. The bytes must start with "%PDF-".
 */
async function storeRequestPdf(input: {
  file: Buffer;
  kind: "esigenza" | "iscrizione_universita" | "attestazione";
  uploadedBy: string;
  conversationId: number | null;
  contractId?: number;
}) {
  const sha256 = createHash("sha256").update(input.file).digest("hex");
  const path = `richieste/${input.conversationId ?? "contratti"}/${randomUUID()}.pdf`;
  const { error: uploadError } = await supabaseAdmin.storage.from(CONTRACTS_BUCKET).upload(path, input.file, { contentType: CONTRACT_FILE_MIME });
  if (uploadError) throw uploadError;
  const { data, error } = await supabaseAdmin
    .from(DOCUMENTS_TABLE)
    .insert({
      proprietario_id: null,
      caricato_da: input.uploadedBy,
      conversazione_id: input.conversationId,
      contratto_id: input.contractId ?? null,
      tipo: input.kind,
      percorso: path,
      sha256,
      dimensione: input.file.length,
    })
    .select("id")
    .single();
  if (error) {
    // Do not leave an orphan file behind.
    await supabaseAdmin.storage.from(CONTRACTS_BUCKET).remove([path]);
    throw error;
  }
  return data.id as number;
}

/** The uploaded body when it is a non-empty PDF (the signature, not the Content-Type, decides). */
const pdfBody = (req: Request) => {
  const file = Buffer.isBuffer(req.body) ? req.body : null;
  return file && file.length > 0 && file.subarray(0, 5).toString("latin1") === "%PDF-" ? file : null;
};

const rawPdf = raw({ type: () => true, limit: CONTRACT_FILE_MAX_BYTES });

/** Short-lived signed link to a stored PDF. */
async function signedDocumentUrl(path: string) {
  const { data, error } = await supabaseAdmin.storage.from(CONTRACTS_BUCKET).createSignedUrl(path, DOCUMENT_URL_TTL_SECONDS);
  if (error || !data) throw error ?? new Error("No signed URL");
  return data.signedUrl;
}

// ===================== PROPOSALS (chat) =====================

/** GET /api/conversations/:id/proposals - the proposals and what the caller may do. */
router.get(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_PROPOSALS, requireAuth, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid conversation" });
  try {
    const found = await loadRequest(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    const [state, contractExists] = await Promise.all([loadRequestFlowState(id.data), requestHasContract(id.data)]);
    const blockedReason: NativeFlowErrorCode | null =
      found.request.stato_richiesta !== "accettata" ? "not_accepted" : contractExists ? "contract_exists" : roomBlockedReason(found.room);
    // The need PDF is uploaded by the person who has the need (latest proposal that declares one).
    const needProposal = state.pending?.esigenza_parte ? state.pending : state.accepted;
    return res.json(
      ConversationProposalsResponse.parse({
        role: found.role,
        canPropose: blockedReason === null,
        blockedReason,
        listingId: found.room.id,
        regime: found.room.regime_canone,
        suggestedRent: Number(found.room.prezzo ?? 0),
        ranges: roomRanges(found.room),
        pending: state.pending ? toProposal(state.pending, found.role) : null,
        accepted: state.accepted ? toProposal(state.accepted, found.role) : null,
        needDocumentUploaded: hasNeedDocument(state),
        needDocumentMine: Boolean(needProposal?.esigenza_parte && needProposal.esigenza_parte === needPartyOf(found.role)),
        contractExists,
      }),
    );
  } catch (error) {
    return serverError(res, "Error loading proposals:", error);
  }
});

/**
 * POST /api/conversations/:id/proposals { startDate, endDate, monthlyRent, need }
 * Owner or student proposes dates and rent. Blocked outside Napoli, without
 * the listing's Napoli data, with dates that fit no contract type and with a
 * rent outside the accordo range. A new proposal replaces the one waiting
 * for an answer (a counter-proposal refuses the other person's one).
 */
router.post(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_PROPOSALS, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const parsed = ProposeTermsBody.safeParse(req.body);
  if (!id.success || !parsed.success) return flowError(res, 400, "invalid");
  const body = parsed.data;
  const today = todayIso();
  if (body.startDate < today) return flowError(res, 400, "start_in_past");
  if (body.startDate > addDays(today, PROPOSAL_MAX_START_AHEAD_DAYS)) return flowError(res, 400, "start_too_far");

  try {
    const found = await loadRequest(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    const { room, role } = found;
    if (found.request.stato_richiesta !== "accettata") return flowError(res, 409, "not_accepted");
    if (await requestHasContract(id.data)) return flowError(res, 409, "contract_exists");
    const blocked = roomBlockedReason(room);
    if (blocked) return flowError(res, 409, blocked);

    // 4+4: only the start is proposed, the first term follows by law.
    const free = room.regime_canone === "libero";
    const endDate = free ? freeContractFirstTerm(body.startDate) : body.endDate;
    if (!endDate || endDate <= body.startDate) return flowError(res, 400, "invalid");
    const need = free ? null : body.need;

    // Type from the agreed rules: a declared need → transitorio ordinario, else
    // transitorio studenti (the residence is checked with the student's declaration).
    const derived = deriveContractType({
      city: roomCity(room),
      regime: room.regime_canone,
      startDate: body.startDate,
      endDate,
      studentOutsideNapoli: need === null,
      documentedNeed: need !== null,
    });
    if (!derived.ok) return flowError(res, 409, derived.error);
    const type = derived.type;

    if (type !== "libero_4_4") {
      const data = roomConcordato(room);
      if (!data) return flowError(res, 409, "listing_data_missing");
      const range = concordatoRentRange(data, type);
      if (!range.ok) return flowError(res, 409, range.error);
      if (body.monthlyRent < range.range.monthlyMin || body.monthlyRent > range.range.monthlyMax) {
        return flowError(res, 409, "rent_out_of_range", { monthlyMin: range.range.monthlyMin, monthlyMax: range.range.monthlyMax });
      }
    }

    // The proposal waiting for an answer is replaced: withdrawn if it was mine, refused if it was the other person's.
    const now = new Date().toISOString();
    for (const [ownRole, status] of [[role, "ritirata"], [role === "proprietario" ? "studente" : "proprietario", "rifiutata"]] as const) {
      const { error } = await supabaseAdmin
        .from(PROPOSALS_TABLE)
        .update({ stato: status, risposta_at: now })
        .eq("conversazione_id", id.data)
        .eq("stato", "in_attesa")
        .eq("ruolo", ownRole);
      if (error) throw error;
    }

    const { data: row, error } = await supabaseAdmin
      .from(PROPOSALS_TABLE)
      .insert({
        conversazione_id: id.data,
        proposta_da: userId,
        ruolo: role,
        data_inizio: body.startDate,
        data_fine: endDate,
        canone_mensile: body.monthlyRent,
        esigenza_parte: need?.party ?? null,
        esigenza_motivo: need?.reason ?? null,
        esigenza_dettaglio: need?.detail || null,
        tipo_derivato: type,
      })
      .select("*")
      .single();
    if (error) {
      // Two proposals at the same moment: the other one won.
      if (isUniqueViolation(error)) return flowError(res, 409, "proposal_not_found");
      throw error;
    }
    const proposal = row as ProposalRow;
    await postSystemMessage(id.data, userId, FLOW_MESSAGES.proposal(role, termsText(proposal)));
    return res.status(201).json(toProposal(proposal, role));
  } catch (error) {
    return serverError(res, "Error saving proposal:", error);
  }
});

/** Loads a proposal of the request that is still waiting for an answer. */
async function loadPendingProposal(conversationId: number, proposalId: number) {
  const { data, error } = await supabaseAdmin
    .from(PROPOSALS_TABLE)
    .select("*")
    .eq("id", proposalId)
    .eq("conversazione_id", conversationId)
    .eq("stato", "in_attesa")
    .maybeSingle();
  if (error) throw error;
  return (data as ProposalRow | null) ?? null;
}

/**
 * POST /api/conversations/:id/proposals/:proposalId/accept
 * The other person accepts: dates, rent and type are fixed (a previous
 * accepted proposal is replaced, so the type is derived again).
 */
router.post(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_PROPOSAL_ACCEPT, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const proposalId = IdParam.safeParse(req.params.proposalId);
  if (!id.success || !proposalId.success) return flowError(res, 400, "invalid");
  try {
    const found = await loadRequest(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    if (found.request.stato_richiesta !== "accettata") return flowError(res, 409, "not_accepted");
    if (await requestHasContract(id.data)) return flowError(res, 409, "contract_exists");
    const proposal = await loadPendingProposal(id.data, proposalId.data);
    if (!proposal) return flowError(res, 409, "proposal_not_found");
    if (proposal.ruolo === found.role) return flowError(res, 409, "own_proposal");

    const now = new Date().toISOString();
    // One accepted proposal per request (unique index): the old one is replaced first.
    const { data: replaced, error: replaceError } = await supabaseAdmin
      .from(PROPOSALS_TABLE)
      .update({ stato: "superata" })
      .eq("conversazione_id", id.data)
      .eq("stato", "accettata")
      .select("id");
    if (replaceError) throw replaceError;
    const { data: accepted, error } = await supabaseAdmin
      .from(PROPOSALS_TABLE)
      .update({ stato: "accettata", risposta_at: now })
      .eq("id", proposal.id)
      .eq("stato", "in_attesa")
      .select("id");
    if (error || !accepted?.length) {
      // Someone changed it in the meantime: put the previous agreement back.
      if (replaced?.length) {
        await supabaseAdmin.from(PROPOSALS_TABLE).update({ stato: "accettata" }).in("id", replaced.map((row) => row.id));
      }
      if (error && !isUniqueViolation(error)) throw error;
      return flowError(res, 409, "proposal_not_found");
    }
    await postSystemMessage(id.data, userId, FLOW_MESSAGES.accepted(termsText(proposal)));
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error accepting proposal:", error);
  }
});

/**
 * POST /api/conversations/:id/proposals/:proposalId/reject
 * The other person refuses it, or its author withdraws it.
 */
router.post(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_PROPOSAL_REJECT, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const proposalId = IdParam.safeParse(req.params.proposalId);
  if (!id.success || !proposalId.success) return flowError(res, 400, "invalid");
  try {
    const found = await loadRequest(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    const proposal = await loadPendingProposal(id.data, proposalId.data);
    if (!proposal) return flowError(res, 409, "proposal_not_found");
    const own = proposal.ruolo === found.role;
    const { data, error } = await supabaseAdmin
      .from(PROPOSALS_TABLE)
      .update({ stato: own ? "ritirata" : "rifiutata", risposta_at: new Date().toISOString() })
      .eq("id", proposal.id)
      .eq("stato", "in_attesa")
      .select("id");
    if (error) throw error;
    if (!data?.length) return flowError(res, 409, "proposal_not_found");
    await postSystemMessage(id.data, userId, own ? FLOW_MESSAGES.withdrawn : FLOW_MESSAGES.refused);
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error refusing proposal:", error);
  }
});

/**
 * POST /api/conversations/:id/need-document   (body: the PDF bytes)
 * Transitorio ordinario: the person who has the need uploads the PDF proving it.
 */
router.post(
  NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_NEED_DOCUMENT,
  requireAuth,
  photoUploadLimiter,
  rawPdf,
  async (req: Request, res: Response) => {
    const { userId } = req as AuthenticatedRequest;
    const id = IdParam.safeParse(req.params.id);
    const file = pdfBody(req);
    if (!id.success) return flowError(res, 400, "invalid");
    if (!file) return flowError(res, 400, "file_missing");
    try {
      const found = await loadRequest(id.data, userId);
      if (!found) return res.status(404).json({ error: "Conversation not found" });
      if (found.request.stato_richiesta !== "accettata") return flowError(res, 409, "not_accepted");
      if (await requestHasContract(id.data)) return flowError(res, 409, "contract_exists");
      const state = await loadRequestFlowState(id.data);
      const party = needPartyOf(found.role);
      const declared = [state.pending, state.accepted].some((row) => row?.esigenza_parte === party);
      if (!declared) return flowError(res, 409, "need_not_declared");
      const docId = await storeRequestPdf({ file, kind: "esigenza", uploadedBy: userId, conversationId: id.data });
      await postSystemMessage(id.data, userId, FLOW_MESSAGES.needDocument);
      return res.status(201).json(UploadedRequestFile.parse({ id: docId }));
    } catch (error) {
      return serverError(res, "Error uploading need document:", error);
    }
  },
);

// ===================== STUDENT DECLARATION =====================

/**
 * The student may send the declaration now: accepted request, no contract yet,
 * accepted proposal of a transitorio studenti, no declaration under review or approved.
 */
async function declarationAllowed(conversationId: number, userId: string, res: Response) {
  const found = await loadRequest(conversationId, userId);
  if (!found) {
    res.status(404).json({ error: "Conversation not found" });
    return null;
  }
  if (found.role !== "studente") {
    res.status(403).json({ error: "Only the student sends the declaration" });
    return null;
  }
  if (found.request.stato_richiesta !== "accettata") {
    flowError(res, 409, "not_accepted");
    return null;
  }
  if (await requestHasContract(conversationId)) {
    flowError(res, 409, "contract_exists");
    return null;
  }
  const state = await loadRequestFlowState(conversationId);
  if (state.accepted?.tipo_derivato !== "transitorio_studenti") {
    flowError(res, 409, "declaration_not_needed");
    return null;
  }
  if (state.declaration && state.declaration.stato !== "rifiutata") {
    flowError(res, 409, "declaration_exists");
    return null;
  }
  return found;
}

/** POST /api/conversations/:id/declaration/file   (body: the enrolment certificate PDF) */
router.post(
  NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_DECLARATION_FILE,
  requireAuth,
  photoUploadLimiter,
  rawPdf,
  async (req: Request, res: Response) => {
    const { userId } = req as AuthenticatedRequest;
    const id = IdParam.safeParse(req.params.id);
    const file = pdfBody(req);
    if (!id.success) return flowError(res, 400, "invalid");
    if (!file) return flowError(res, 400, "file_missing");
    try {
      if (!(await declarationAllowed(id.data, userId, res))) return;
      const docId = await storeRequestPdf({ file, kind: "iscrizione_universita", uploadedBy: userId, conversationId: id.data });
      return res.status(201).json(UploadedRequestFile.parse({ id: docId }));
    } catch (error) {
      return serverError(res, "Error uploading enrolment certificate:", error);
    }
  },
);

/**
 * POST /api/conversations/:id/declaration { university, course, residenceCity, fileId, truthful }
 * The student's declaration for a transitorio studenti, reviewed by Roomly.
 * A student living in Napoli cannot sign a transitorio studenti.
 */
router.post(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_DECLARATION, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const parsed = StudentDeclarationBody.safeParse(req.body);
  if (!id.success || !parsed.success) return flowError(res, 400, "invalid");
  const body = parsed.data;
  if (italianCityName(body.residenceCity).toLowerCase() === CONTRACT_CITY.toLowerCase()) return flowError(res, 409, "lives_in_napoli");
  try {
    if (!(await declarationAllowed(id.data, userId, res))) return;
    // The PDF must be this student's enrolment certificate for this request.
    const { data: file, error: fileError } = await supabaseAdmin
      .from(DOCUMENTS_TABLE)
      .select("id")
      .eq("id", body.fileId)
      .eq("conversazione_id", id.data)
      .eq("caricato_da", userId)
      .eq("tipo", "iscrizione_universita")
      .is("contratto_id", null)
      .maybeSingle();
    if (fileError) throw fileError;
    if (!file) return flowError(res, 409, "file_missing");

    const { error } = await supabaseAdmin.from(DECLARATIONS_TABLE).insert({
      conversazione_id: id.data,
      studente_id: userId,
      universita: body.university,
      corso: body.course,
      comune_residenza: italianCityName(body.residenceCity),
      documento_id: body.fileId,
      veridicita_at: new Date().toISOString(),
    });
    if (error) {
      if (isUniqueViolation(error)) return flowError(res, 409, "declaration_exists");
      throw error;
    }
    await postSystemMessage(id.data, userId, FLOW_MESSAGES.declarationSent);
    return res.status(201).json({ success: true });
  } catch (error) {
    return serverError(res, "Error saving declaration:", error);
  }
});

// ===================== ADMIN =====================

/** GET /api/admin/declarations - declarations waiting for a review, oldest first. */
router.get(NATIVE_FLOW_ROUTE_PATHS.ADMIN_DECLARATIONS, requireAuth, requireAdmin, async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from(DECLARATIONS_TABLE)
      .select(`
        id, conversazione_id, universita, corso, comune_residenza, documento_id, created_at,
        studente:studente_id(nome_utente, nome, cognome),
        conversazione:conversazione_id(stanza:stanza_id(titolo))
      `)
      .eq("stato", "in_revisione")
      .order("created_at", { ascending: true })
      .limit(ADMIN_QUEUE_LIMIT);
    if (error) throw error;
    type Row = {
      id: number;
      conversazione_id: number;
      universita: string;
      corso: string;
      comune_residenza: string;
      documento_id: number;
      created_at: string;
      studente: { nome_utente?: string | null; nome?: string | null; cognome?: string | null } | null;
      conversazione: { stanza: { titolo?: string | null } | null } | null;
    };
    return res.json(
      AdminDeclarationsResponse.parse({
        items: ((data ?? []) as unknown as Row[]).map((row) => ({
          id: row.id,
          conversationId: row.conversazione_id,
          studentName: `${row.studente?.nome ?? ""} ${row.studente?.cognome ?? ""}`.trim() || row.studente?.nome_utente || "Studente",
          roomTitle: row.conversazione?.stanza?.titolo ?? "",
          university: row.universita,
          course: row.corso,
          residenceCity: row.comune_residenza,
          documentId: row.documento_id,
          createdAt: row.created_at,
        })),
      }),
    );
  } catch (error) {
    return serverError(res, "Error listing declarations:", error);
  }
});

/** POST /api/admin/declarations/:id/decision { approve, note } - a refusal needs the reason the student will read. */
router.post(NATIVE_FLOW_ROUTE_PATHS.ADMIN_DECLARATION_DECISION, requireAuth, requireAdmin, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const body = AdminDeclarationDecisionBody.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: "Invalid decision" });
  try {
    const { data, error } = await supabaseAdmin
      .from(DECLARATIONS_TABLE)
      .update({
        stato: body.data.approve ? "approvata" : "rifiutata",
        nota_admin: body.data.note || null,
        deciso_da: userId,
        deciso_at: new Date().toISOString(),
      })
      .eq("id", id.data)
      .eq("stato", "in_revisione")
      .select("conversazione_id");
    if (error) throw error;
    if (!data?.length) return res.status(409).json({ error: "Not under review" });
    await postSystemMessage(
      data[0].conversazione_id as number,
      null,
      body.data.approve ? FLOW_MESSAGES.declarationApproved : FLOW_MESSAGES.declarationRefused,
    );
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error deciding declaration:", error);
  }
});

/** GET /api/admin/requests/:id/documents/:docId - short-lived link to a PDF of the request. */
router.get(NATIVE_FLOW_ROUTE_PATHS.ADMIN_REQUEST_DOCUMENT, requireAuth, requireAdmin, async (req, res) => {
  const id = IdParam.safeParse(req.params.id);
  const docId = IdParam.safeParse(req.params.docId);
  if (!id.success || !docId.success) return res.status(400).json({ error: "Invalid document" });
  try {
    const { data, error } = await supabaseAdmin
      .from(DOCUMENTS_TABLE)
      .select("percorso")
      .eq("id", docId.data)
      .eq("conversazione_id", id.data)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: "Document not found" });
    res.setHeader("Cache-Control", "no-store");
    return res.json(SignedDocumentUrlResponse.parse({ url: await signedDocumentUrl(data.percorso as string) }));
  } catch (error) {
    return serverError(res, "Error signing request document:", error);
  }
});

/**
 * POST /api/admin/contracts/:id/attestation   (body: the PDF bytes)
 * Canone concordato: Roomly uploads the attestazione di rispondenza of a signed
 * contract, which then moves on to the registration ("firmato").
 */
router.post(
  NATIVE_FLOW_ROUTE_PATHS.ADMIN_CONTRACT_ATTESTATION,
  requireAuth,
  requireAdmin,
  photoUploadLimiter,
  rawPdf,
  async (req: Request, res: Response) => {
    const { userId } = req as AuthenticatedRequest;
    const id = IdParam.safeParse(req.params.id);
    const file = pdfBody(req);
    if (!id.success) return res.status(400).json({ error: "Invalid contract" });
    if (!file) return flowError(res, 400, "file_missing");
    try {
      const { data: contract, error: contractError } = await supabaseAdmin
        .from("contratti")
        .select("id, stato, conversazione_id")
        .eq("id", id.data)
        .maybeSingle();
      if (contractError) throw contractError;
      if (!contract) return res.status(404).json({ error: "Contract not found" });
      if (contract.stato !== "in_attesa_attestazione") return res.status(409).json({ error: "The contract is not waiting for the attestazione" });

      const docId = await storeRequestPdf({
        file,
        kind: "attestazione",
        uploadedBy: userId,
        conversationId: (contract.conversazione_id as number | null) ?? null,
        contractId: id.data,
      });
      const { data: moved, error } = await supabaseAdmin
        .from("contratti")
        .update({ stato: "firmato", updated_at: new Date().toISOString() })
        .eq("id", id.data)
        .eq("stato", "in_attesa_attestazione")
        .select("id");
      if (error) throw error;
      if (!moved?.length) {
        // Changed in the meantime: drop the file just stored.
        const { data: doc } = await supabaseAdmin.from(DOCUMENTS_TABLE).delete().eq("id", docId).select("percorso").maybeSingle();
        if (doc?.percorso) await supabaseAdmin.storage.from(CONTRACTS_BUCKET).remove([doc.percorso as string]);
        return res.status(409).json({ error: "The contract is not waiting for the attestazione" });
      }
      if (contract.conversazione_id != null) await postSystemMessage(contract.conversazione_id as number, null, FLOW_MESSAGES.attestation);
      return res.status(201).json({ success: true });
    } catch (error) {
      return serverError(res, "Error uploading attestazione:", error);
    }
  },
);

// ===================== 4+4: WITHDRAWAL AND NOTICE =====================

type FreeContractRow = {
  id: number;
  tipo: ContractType;
  stato: string;
  conversazione_id: number | null;
  data_fine: string;
  prima_scadenza: string | null;
  data_fine_effettiva: string | null;
  recesso_comunicato_il: string | null;
  disdetta_il: string | null;
};

const FREE_CONTRACT_SELECT = "id, tipo, stato, conversazione_id, data_fine, prima_scadenza, data_fine_effettiva, recesso_comunicato_il, disdetta_il";

/**
 * POST /api/me/contracts/:id/withdrawal { date }
 * 4+4: the student records the withdrawal (6 months' notice) they communicated on `date`.
 */
router.post(NATIVE_FLOW_ROUTE_PATHS.ME_CONTRACT_WITHDRAWAL, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const body = WithdrawalBody.safeParse(req.body);
  if (!id.success || !body.success) return flowError(res, 400, "invalid");
  if (body.data.date > todayIso()) return flowError(res, 400, "date_in_future");
  try {
    const { data, error } = await supabaseAdmin
      .from("contratti")
      .select(FREE_CONTRACT_SELECT)
      .eq("id", id.data)
      .eq("studente_id", userId)
      .maybeSingle();
    if (error) throw error;
    const contract = data as FreeContractRow | null;
    if (!contract) return res.status(404).json({ error: "Contract not found" });
    if (contract.tipo !== "libero_4_4" || !(SIGNED_CONTRACT_STATUSES as readonly string[]).includes(contract.stato)) {
      return flowError(res, 409, "not_4_4");
    }
    if (contract.recesso_comunicato_il) return flowError(res, 409, "already_communicated");

    const end = withdrawalEndDate(body.data.date, contract.data_fine);
    // An earlier end already set by the owner's notice stays.
    const effective = contract.data_fine_effettiva && contract.data_fine_effettiva < end ? contract.data_fine_effettiva : end;
    const { data: saved, error: saveError } = await supabaseAdmin
      .from("contratti")
      .update({ recesso_comunicato_il: body.data.date, data_fine_effettiva: effective, updated_at: new Date().toISOString() })
      .eq("id", contract.id)
      .is("recesso_comunicato_il", null)
      .select("id");
    if (saveError) throw saveError;
    if (!saved?.length) return flowError(res, 409, "already_communicated");
    if (contract.conversazione_id != null) await postSystemMessage(contract.conversazione_id, userId, FLOW_MESSAGES.withdrawal(formatDate(effective)));
    return res.json({ success: true, effectiveEnd: effective });
  } catch (error) {
    return serverError(res, "Error saving withdrawal:", error);
  }
});

/**
 * POST /api/owner/contracts/:id/notice { date, reason }
 * 4+4: the owner records the notice of non-renewal at the first term, only for
 * an art. 3 reason and at least 6 months before that term. The tenancy then
 * ends at the first term.
 */
router.post(NATIVE_FLOW_ROUTE_PATHS.OWNER_CONTRACT_NOTICE, requireAuth, requireOwnerAccount, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const body = OwnerNoticeBody.safeParse(req.body);
  if (!id.success || !body.success) return flowError(res, 400, "invalid");
  if (body.data.date > todayIso()) return flowError(res, 400, "date_in_future");
  try {
    const { data, error } = await supabaseAdmin
      .from("contratti")
      .select(FREE_CONTRACT_SELECT)
      .eq("id", id.data)
      .eq("proprietario_id", userId)
      .maybeSingle();
    if (error) throw error;
    const contract = data as FreeContractRow | null;
    if (!contract) return res.status(404).json({ error: "Contract not found" });
    // Only before the renewal: after it the contract ends at the second term (or with a withdrawal).
    if (contract.tipo !== "libero_4_4" || !contract.prima_scadenza || !["firmato", "registrato"].includes(contract.stato)) {
      return flowError(res, 409, "not_4_4");
    }
    if (contract.disdetta_il || contract.recesso_comunicato_il) return flowError(res, 409, "already_communicated");
    if (body.data.date > ownerNoticeDeadline(contract.prima_scadenza)) return flowError(res, 409, "notice_too_late");

    const reason: Art3Reason = body.data.reason;
    const { data: saved, error: saveError } = await supabaseAdmin
      .from("contratti")
      .update({
        disdetta_il: body.data.date,
        disdetta_motivo: reason,
        data_fine_effettiva: contract.prima_scadenza,
        updated_at: new Date().toISOString(),
      })
      .eq("id", contract.id)
      .is("disdetta_il", null)
      .select("id");
    if (saveError) throw saveError;
    if (!saved?.length) return flowError(res, 409, "already_communicated");
    if (contract.conversazione_id != null) {
      await postSystemMessage(contract.conversazione_id, userId, FLOW_MESSAGES.notice(formatDate(contract.prima_scadenza)));
    }
    return res.json({ success: true, effectiveEnd: contract.prima_scadenza });
  } catch (error) {
    return serverError(res, "Error saving notice:", error);
  }
});

// ===================== 4+4 RENEWAL JOB =====================

/**
 * 4+4 contracts past their first term renew by law for 4 more years
 * ("rinnovato", second term = start + 8 years), unless the owner sent the
 * notice or the tenancy ends earlier with the tenant's withdrawal. Contracts
 * with monthly rows (imported) get the rows of the new term. Each contract is
 * claimed with a conditional update, so two servers never renew it twice.
 * Returns how many contracts were renewed.
 */
export async function renewFreeContracts(today = todayIso()) {
  const { data, error } = await supabaseAdmin
    .from("contratti")
    .select("id, data_inizio, prima_scadenza, data_fine, data_fine_effettiva, metodo_pagamento, giorno_pagamento")
    .eq("tipo", "libero_4_4")
    .eq("stato", "registrato")
    .is("disdetta_il", null)
    .lt("prima_scadenza", today)
    .limit(TERMS_JOB_BATCH);
  if (error) throw error;
  type Row = {
    id: number;
    data_inizio: string;
    prima_scadenza: string;
    data_fine: string;
    data_fine_effettiva: string | null;
    metodo_pagamento: string | null;
    giorno_pagamento: number | null;
  };
  let renewed = 0;
  for (const row of (data ?? []) as Row[]) {
    // Ended with a withdrawal at (or before) the first term: nothing to renew.
    if (row.data_fine_effettiva && row.data_fine_effettiva <= row.prima_scadenza) continue;
    const secondTerm = freeContractSecondTerm(row.data_inizio);
    const renewedOn = addDays(row.prima_scadenza, 1);
    const { data: claimed, error: claimError } = await supabaseAdmin
      .from("contratti")
      .update({
        stato: "rinnovato",
        rinnovato_il: renewedOn,
        seconda_scadenza: secondTerm,
        data_fine: secondTerm,
        updated_at: new Date().toISOString(),
      })
      .eq("id", row.id)
      .eq("stato", "registrato")
      .select("id");
    if (claimError) throw claimError;
    if (!claimed?.length) continue;
    renewed += 1;
    if (row.metodo_pagamento && row.giorno_pagamento) {
      try {
        await generatePayments(row.id, renewedOn);
      } catch (paymentError) {
        logger.error({ error: errorForLog(paymentError), contractId: row.id }, "4+4 renewed but the monthly rows were not created");
      }
    }
  }
  return renewed;
}

/** Runs renewFreeContracts now and once a day. */
export function scheduleContractTermsJob() {
  const run = async () => {
    try {
      const count = await renewFreeContracts();
      if (count > 0) logger.info({ count }, "4+4 contracts renewed at their first term");
    } catch (error) {
      logger.warn({ error: errorForLog(error) }, "4+4 renewal job failed");
    }
  };
  void run();
  setInterval(() => void run(), TERMS_JOB_INTERVAL_MS).unref();
}

export default router;
