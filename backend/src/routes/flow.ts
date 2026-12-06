import { raw, Router, type IRouter, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireAdmin, requireAuth, type AuthenticatedRequest } from "../middleware/auth.js";
import { chatReadLimiter, messageLimiter, photoUploadLimiter } from "../middleware/rateLimit.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { errorForLog, logger } from "../lib/logger.js";
import { CONTRACT_SYSTEM_MESSAGES, postSystemMessage } from "../lib/chat-system.js";
import {
  GUARANTEE_BUCKET,
  GUARANTEE_FILE_URL_TTL_SECONDS,
  GUARANTEE_TABLE,
  guaranteeApproved,
  guaranteeFileType,
} from "../lib/guarantee.js";
import {
  StripeError,
  createCheckoutSession,
  createOnboardingLink,
  createOwnerAccount,
  stripeEnabled,
  verifyWebhook,
} from "../lib/stripe.js";
import { ALLOWED_ORIGINS } from "../lib/origins.js";
import {
  AdminGuaranteeDecisionBody,
  AdminGuaranteesResponse,
  AdminListingsToVerifyResponse,
  BookVisitBody,
  CheckoutResponse,
  ChooseCoverageBody,
  ConversationVisitsResponse,
  CreateVisitSlotsBody,
  FLOW_ROUTE_PATHS,
  GUARANTEE_DOCUMENTS_MAX,
  GUARANTEE_DOCUMENT_MAX_BYTES,
  GUARANTEE_ENABLED,
  MyGuaranteeResponse,
  OWNER_NO_SHOW_SUSPEND_AFTER,
  OwnerVisitSlotsResponse,
  PayContractBody,
  SIGNED_CONTRACT_STATUSES,
  VISIT_NO_SHOW_REPORT_WINDOW_HOURS,
  VISIT_REMINDER_HOURS_BEFORE,
  VISIT_SLOT_MINUTES,
  VISIT_SLOTS_MAX_PER_ROOM,
  coverageOptionsFor,
  exceedsTerritorialAgreement,
  monthlyRentPayment,
  signingPayment,
  type GuaranteeStatus,
  type ListingDepositMode,
  type VisitStatus,
} from "@workspace/api-zod";

// The MVP rental flow (migration 024):
//   - room visits between student and owner, booked in the chat from the
//     owner's free slots, once the request is accepted (that is also when the
//     exact address is shown);
//   - deposit or guarantee, chosen by the student after the acceptance;
//   - guarantee pre-approval (parents' income documents) and its admin review;
//   - Roomly's "visita di verifica" that puts a listing online;
//   - payments with Stripe Connect (entry fee + first month at signing,
//     monthly rent after moving in) and the owner's payout account.

// ===================== CONFIGURATION =====================

/** Time zone and locale of the dates written in chat messages. */
const VISIT_TIME_ZONE = "Europe/Rome" as const;
const VISIT_LOCALE = "it-IT" as const;
/** How often reminders, "Ti è piaciuta?" and finished visits are processed (ms). */
const VISIT_JOB_INTERVAL_MS = 300_000 as const;
/** Visits handled per job run and step. */
const VISIT_JOB_BATCH = 100 as const;
/** Most rows on the admin queues. */
const ADMIN_QUEUE_LIMIT = 200 as const;
/** Frontend pages Stripe sends people back to (frontend/src/lib/constants.ts APP_ROUTES). */
const STUDENT_CONTRACT_PAGE = "/contracts" as const;
const OWNER_CONTRACTS_PAGE = "/owner/contracts" as const;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

const VISIT_MESSAGES = {
  booked: (when: string) => `Visita della stanza prenotata: ${when}`,
  cancelled: (when: string) => `Visita della stanza del ${when} annullata`,
  reminder: (when: string) => `Promemoria: visita della stanza ${when}`,
  afterVisit: "Ti è piaciuta? Prenota adesso dalla pagina «Il mio contratto»",
  noShow:
    "Avviso: lo studente segnala che il proprietario non si è presentato alla visita della stanza. Dopo due assenze l'annuncio viene sospeso.",
  suspended: "Annuncio sospeso: il proprietario non si è presentato a due visite della stanza. Contatta Roomly per riattivarlo.",
  coverage: (choice: "cauzione" | "garanzia") =>
    choice === "garanzia" ? "Lo studente ha scelto la garanzia Roomly (senza cauzione)" : "Lo studente ha scelto la cauzione",
} as const;

const router: IRouter = Router();

const IdParam = z.coerce.number().int().positive();

// ===================== HELPERS =====================

function serverError(res: Response, label: string, error: unknown) {
  logger.error({ error: errorForLog(error) }, label);
  return res.status(500).json({ error: "Internal server error" });
}

/** "lunedì 7 dicembre, 17:00" in Italian time. */
export const formatVisitTime = (iso: string) =>
  new Intl.DateTimeFormat(VISIT_LOCALE, {
    timeZone: VISIT_TIME_ZONE,
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));

/** Frontend origin for links sent to Stripe (first allowed origin of this environment). */
const appOrigin = () => ALLOWED_ORIGINS[0];

type ChatContext = {
  id: number;
  stanza_id: number;
  studente_id: string | null;
  stato_richiesta: string;
  copertura: "cauzione" | "garanzia" | null;
  stanza: {
    proprietario_id: string;
    indirizzo: string | null;
    cap: string | null;
    citta: string | null;
    garanzia_modalita: ListingDepositMode | null;
  } | null;
};

/** The chat with what visits and coverage need; null when the user is not one of its two people. */
async function loadChat(conversationId: number, userId: string) {
  const { data, error } = await supabaseAdmin
    .from("conversazioni")
    .select("id, stanza_id, studente_id, stato_richiesta, copertura, stanza:stanza_id(proprietario_id, indirizzo, cap, citta, garanzia_modalita)")
    .eq("id", conversationId)
    .maybeSingle();
  if (error) throw error;
  const chat = data as unknown as ChatContext | null;
  if (!chat?.stanza) return null;
  const isOwner = chat.stanza.proprietario_id === userId;
  const isStudent = chat.studente_id === userId;
  if (!isOwner && !isStudent) return null;
  return { chat, isOwner, isStudent };
}

const exactAddress = (room: NonNullable<ChatContext["stanza"]>) =>
  [room.indirizzo, [room.cap, room.citta].filter(Boolean).join(" ")].map((part) => part?.trim()).filter(Boolean).join(", ");

type VisitRow = { id: number; inizio: string; fine: string; stato: VisitStatus };

const toVisit = (row: VisitRow, now: number) => ({
  id: row.id,
  start: row.inizio,
  end: row.fine,
  status: row.stato,
  canReportNoShow:
    (row.stato === "confermata" || row.stato === "svolta") &&
    new Date(row.inizio).getTime() <= now &&
    now - new Date(row.fine).getTime() <= VISIT_NO_SHOW_REPORT_WINDOW_HOURS * HOUR_MS,
});

/** Free future slots of a room (not booked by a live visit). */
async function freeSlots(roomId: number) {
  const nowIso = new Date().toISOString();
  const [slotsResult, bookedResult] = await Promise.all([
    supabaseAdmin
      .from("visite_disponibilita")
      .select("id, inizio, fine")
      .eq("stanza_id", roomId)
      .gt("inizio", nowIso)
      .order("inizio", { ascending: true })
      .limit(VISIT_SLOTS_MAX_PER_ROOM),
    supabaseAdmin.from("visite").select("disponibilita_id").eq("stanza_id", roomId).eq("stato", "confermata"),
  ]);
  if (slotsResult.error) throw slotsResult.error;
  if (bookedResult.error) throw bookedResult.error;
  const booked = new Set((bookedResult.data ?? []).map((row) => row.disponibilita_id as number | null));
  return (slotsResult.data ?? []).map((slot) => ({
    id: slot.id as number,
    start: slot.inizio as string,
    end: slot.fine as string,
    booked: booked.has(slot.id as number),
  }));
}

async function ownsRoom(roomId: number, userId: string) {
  const { data, error } = await supabaseAdmin.from("stanze").select("id").eq("id", roomId).eq("proprietario_id", userId).maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

// ===================== OWNER: FREE VISIT SLOTS =====================

/** GET /api/owner/listings/:id/visit-slots - the owner's free slots for one room. */
router.get(FLOW_ROUTE_PATHS.ROOM_VISIT_SLOTS, requireAuth, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const roomId = IdParam.safeParse(req.params.id);
  if (!roomId.success) return res.status(400).json({ error: "Invalid listing id" });
  try {
    if (!(await ownsRoom(roomId.data, userId))) return res.status(404).json({ error: "Listing not found" });
    return res.json(OwnerVisitSlotsResponse.parse({ slots: await freeSlots(roomId.data) }));
  } catch (error) {
    return serverError(res, "Error listing visit slots:", error);
  }
});

/** POST /api/owner/listings/:id/visit-slots { starts: ISO[] } - adds free slots (VISIT_SLOT_MINUTES each). */
router.post(FLOW_ROUTE_PATHS.ROOM_VISIT_SLOTS, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const roomId = IdParam.safeParse(req.params.id);
  const body = CreateVisitSlotsBody.safeParse(req.body);
  if (!roomId.success || !body.success) return res.status(400).json({ error: "Invalid slots" });
  const now = Date.now();
  const starts = [...new Set(body.data.starts.map((value) => new Date(value).toISOString()))];
  if (starts.some((start) => new Date(start).getTime() <= now)) {
    return res.status(400).json({ error: "Slots must be in the future" });
  }
  try {
    if (!(await ownsRoom(roomId.data, userId))) return res.status(404).json({ error: "Listing not found" });
    const existing = await freeSlots(roomId.data);
    if (existing.length + starts.length > VISIT_SLOTS_MAX_PER_ROOM) {
      return res.status(409).json({ error: "Too many visit slots" });
    }
    const rows = starts.map((start) => ({
      stanza_id: roomId.data,
      inizio: start,
      fine: new Date(new Date(start).getTime() + VISIT_SLOT_MINUTES * MINUTE_MS).toISOString(),
    }));
    // Same start twice: the unique index keeps one, the rest is saved.
    const { error } = await supabaseAdmin
      .from("visite_disponibilita")
      .upsert(rows, { onConflict: "stanza_id,inizio", ignoreDuplicates: true });
    if (error) throw error;
    return res.status(201).json(OwnerVisitSlotsResponse.parse({ slots: await freeSlots(roomId.data) }));
  } catch (error) {
    return serverError(res, "Error adding visit slots:", error);
  }
});

/** DELETE /api/owner/listings/:id/visit-slots/:slotId - removes a free slot (not a booked one). */
router.delete(FLOW_ROUTE_PATHS.ROOM_VISIT_SLOT_BY_ID, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const roomId = IdParam.safeParse(req.params.id);
  const slotId = IdParam.safeParse(req.params.slotId);
  if (!roomId.success || !slotId.success) return res.status(400).json({ error: "Invalid slot" });
  try {
    if (!(await ownsRoom(roomId.data, userId))) return res.status(404).json({ error: "Listing not found" });
    const slots = await freeSlots(roomId.data);
    const slot = slots.find((item) => item.id === slotId.data);
    if (!slot) return res.status(404).json({ error: "Slot not found" });
    if (slot.booked) return res.status(409).json({ error: "This slot is booked: cancel the visit in the chat" });
    const { error } = await supabaseAdmin.from("visite_disponibilita").delete().eq("id", slotId.data).eq("stanza_id", roomId.data);
    if (error) throw error;
    return res.json(OwnerVisitSlotsResponse.parse({ slots: slots.filter((item) => item.id !== slotId.data) }));
  } catch (error) {
    return serverError(res, "Error removing visit slot:", error);
  }
});

// ===================== CHAT: ROOM VISITS =====================

async function visitsResponse(chat: ChatContext, isStudent: boolean) {
  const accepted = chat.stato_richiesta === "accettata";
  const { data, error } = await supabaseAdmin
    .from("visite")
    .select("id, inizio, fine, stato")
    .eq("conversazione_id", chat.id)
    .order("inizio", { ascending: false })
    .limit(20);
  if (error) throw error;
  const now = Date.now();
  const visits = ((data ?? []) as VisitRow[]).map((row) => {
    const visit = toVisit(row, now);
    // Only the student reports an owner no-show.
    return { ...visit, canReportNoShow: isStudent && visit.canReportNoShow };
  });
  const hasLiveVisit = visits.some((visit) => visit.status === "confermata" && new Date(visit.end).getTime() > now);
  return ConversationVisitsResponse.parse({
    canBook: accepted && isStudent && !hasLiveVisit,
    // The exact address is shared only once the request is accepted.
    address: accepted && chat.stanza ? exactAddress(chat.stanza) || null : null,
    slots: accepted ? (await freeSlots(chat.stanza_id)).filter((slot) => !slot.booked) : [],
    visits,
  });
}

/** GET /api/conversations/:id/visits - address, free slots and visits of this chat. */
router.get(FLOW_ROUTE_PATHS.CONVERSATION_VISITS, requireAuth, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid conversation id" });
  try {
    const found = await loadChat(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    return res.json(await visitsResponse(found.chat, found.isStudent));
  } catch (error) {
    return serverError(res, "Error loading visits:", error);
  }
});

/** POST /api/conversations/:id/visits { slotId } - the student books one of the owner's free slots. */
router.post(FLOW_ROUTE_PATHS.CONVERSATION_VISITS, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const body = BookVisitBody.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: "Invalid visit" });
  try {
    const found = await loadChat(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    if (!found.isStudent) return res.status(403).json({ error: "Only the student books a visit" });
    if (found.chat.stato_richiesta !== "accettata") return res.status(409).json({ error: "Request is not accepted" });

    const { data: slot, error: slotError } = await supabaseAdmin
      .from("visite_disponibilita")
      .select("id, inizio, fine")
      .eq("id", body.data.slotId)
      .eq("stanza_id", found.chat.stanza_id)
      .maybeSingle();
    if (slotError) throw slotError;
    if (!slot || new Date(slot.inizio).getTime() <= Date.now()) return res.status(404).json({ error: "Slot not available" });

    const { error } = await supabaseAdmin.from("visite").insert({
      disponibilita_id: slot.id,
      conversazione_id: found.chat.id,
      stanza_id: found.chat.stanza_id,
      inizio: slot.inizio,
      fine: slot.fine,
    });
    if (error) {
      // Unique indexes: the slot was just taken, or this chat already has a live visit.
      if ((error as { code?: string }).code === "23505") return res.status(409).json({ error: "Slot not available" });
      throw error;
    }
    // Sent by the student: the owner sees it as a new message.
    await postSystemMessage(found.chat.id, userId, VISIT_MESSAGES.booked(formatVisitTime(slot.inizio)));
    return res.status(201).json(await visitsResponse(found.chat, true));
  } catch (error) {
    return serverError(res, "Error booking visit:", error);
  }
});

/** POST /api/conversations/:id/visits/:visitId/cancel - either person cancels a future visit. */
router.post(FLOW_ROUTE_PATHS.CONVERSATION_VISIT_CANCEL, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const visitId = IdParam.safeParse(req.params.visitId);
  if (!id.success || !visitId.success) return res.status(400).json({ error: "Invalid visit" });
  try {
    const found = await loadChat(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    const { data, error } = await supabaseAdmin
      .from("visite")
      .update({ stato: "annullata", updated_at: new Date().toISOString() })
      .eq("id", visitId.data)
      .eq("conversazione_id", id.data)
      .eq("stato", "confermata")
      .gt("inizio", new Date().toISOString())
      .select("inizio");
    if (error) throw error;
    if (!data?.length) return res.status(409).json({ error: "Visit cannot be cancelled" });
    await postSystemMessage(id.data, userId, VISIT_MESSAGES.cancelled(formatVisitTime(data[0].inizio)));
    return res.json(await visitsResponse(found.chat, found.isStudent));
  } catch (error) {
    return serverError(res, "Error cancelling visit:", error);
  }
});

/**
 * POST /api/conversations/:id/visits/:visitId/no-show
 * The student reports that the owner did not come. The owner is warned in the
 * chat; after OWNER_NO_SHOW_SUSPEND_AFTER no-shows on the room it is suspended.
 */
router.post(FLOW_ROUTE_PATHS.CONVERSATION_VISIT_NO_SHOW, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const visitId = IdParam.safeParse(req.params.visitId);
  if (!id.success || !visitId.success) return res.status(400).json({ error: "Invalid visit" });
  try {
    const found = await loadChat(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    if (!found.isStudent) return res.status(403).json({ error: "Only the student reports a no-show" });

    const now = Date.now();
    const { data, error } = await supabaseAdmin
      .from("visite")
      .update({ stato: "proprietario_assente", updated_at: new Date(now).toISOString() })
      .eq("id", visitId.data)
      .eq("conversazione_id", id.data)
      .in("stato", ["confermata", "svolta"])
      .lte("inizio", new Date(now).toISOString())
      .gte("fine", new Date(now - VISIT_NO_SHOW_REPORT_WINDOW_HOURS * HOUR_MS).toISOString())
      .select("id");
    if (error) throw error;
    if (!data?.length) return res.status(409).json({ error: "This visit cannot be reported" });

    await postSystemMessage(id.data, userId, VISIT_MESSAGES.noShow);
    await suspendAfterNoShows(found.chat.stanza_id, id.data, userId);
    return res.json(await visitsResponse(found.chat, true));
  } catch (error) {
    return serverError(res, "Error reporting no-show:", error);
  }
});

/** Takes the listing offline once the owner missed OWNER_NO_SHOW_SUSPEND_AFTER visits. */
async function suspendAfterNoShows(roomId: number, conversationId: number, senderId: string) {
  const { count, error } = await supabaseAdmin
    .from("visite")
    .select("id", { count: "exact", head: true })
    .eq("stanza_id", roomId)
    .eq("stato", "proprietario_assente");
  if (error) throw error;
  if ((count ?? 0) < OWNER_NO_SHOW_SUSPEND_AFTER) return;
  const { data, error: updateError } = await supabaseAdmin
    .from("stanze")
    .update({ attiva: false, updated_at: new Date().toISOString() })
    .eq("id", roomId)
    .eq("attiva", true)
    .select("id");
  if (updateError) throw updateError;
  if (data?.length) {
    logger.warn({ roomId }, "Listing suspended after owner no-shows");
    await postSystemMessage(conversationId, senderId, VISIT_MESSAGES.suspended);
  }
}

// ===================== CHAT: DEPOSIT OR GUARANTEE =====================

/** POST /api/conversations/:id/coverage { choice } - the student picks deposit or guarantee after the acceptance. */
router.post(FLOW_ROUTE_PATHS.CONVERSATION_COVERAGE, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const body = ChooseCoverageBody.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: "Invalid choice" });
  try {
    const found = await loadChat(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    if (!found.isStudent) return res.status(403).json({ error: "Only the student chooses" });
    if (found.chat.stato_richiesta !== "accettata") return res.status(409).json({ error: "Request is not accepted" });
    const options = coverageOptionsFor(found.chat.stanza?.garanzia_modalita, await guaranteeApproved(userId));
    if (!options.includes(body.data.choice)) return res.status(409).json({ error: "This choice is not available for this room" });

    // Once Roomly prepared the contract the choice is fixed.
    const { data: contract, error: contractError } = await supabaseAdmin
      .from("contratti")
      .select("id")
      .eq("conversazione_id", id.data)
      .neq("stato", "annullato")
      .limit(1);
    if (contractError) throw contractError;
    if (contract?.length) return res.status(409).json({ error: "The contract is already prepared" });

    const { error } = await supabaseAdmin
      .from("conversazioni")
      .update({ copertura: body.data.choice, copertura_scelta_at: new Date().toISOString() })
      .eq("id", id.data);
    if (error) throw error;
    if (found.chat.copertura !== body.data.choice) {
      await postSystemMessage(id.data, userId, VISIT_MESSAGES.coverage(body.data.choice));
    }
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error saving coverage choice:", error);
  }
});

// ===================== STUDENT: GUARANTEE PRE-APPROVAL =====================

type GuaranteeRow = { id: number; studente_id: string; stato: Exclude<GuaranteeStatus, "none">; documenti: string[]; nota_admin: string | null; created_at: string };

async function readGuarantee(studentId: string) {
  const { data, error } = await supabaseAdmin
    .from(GUARANTEE_TABLE)
    .select("id, studente_id, stato, documenti, nota_admin, created_at")
    .eq("studente_id", studentId)
    .maybeSingle();
  if (error) throw error;
  return data as GuaranteeRow | null;
}

const myGuarantee = (row: GuaranteeRow | null) =>
  MyGuaranteeResponse.parse({
    enabled: GUARANTEE_ENABLED,
    status: row?.stato ?? "none",
    documents: row?.documenti.length ?? 0,
    note: row?.stato === "rifiutata" ? row.nota_admin : null,
  });

/** GET /api/me/guarantee - the student's pre-approval status. */
router.get(FLOW_ROUTE_PATHS.ME_GUARANTEE, requireAuth, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  try {
    return res.json(myGuarantee(await readGuarantee(userId)));
  } catch (error) {
    return serverError(res, "Error reading guarantee:", error);
  }
});

/**
 * POST /api/me/guarantee/document   (body: the PDF/JPG/PNG bytes)
 * Adds one income document of the parents and (re)opens the review.
 */
router.post(
  FLOW_ROUTE_PATHS.ME_GUARANTEE_DOCUMENT,
  requireAuth,
  photoUploadLimiter,
  raw({ type: () => true, limit: GUARANTEE_DOCUMENT_MAX_BYTES }),
  async (req: Request, res: Response) => {
    const { userId } = req as AuthenticatedRequest;
    if (!GUARANTEE_ENABLED) return res.status(409).json({ error: "The guarantee is not available yet" });
    const file = Buffer.isBuffer(req.body) ? req.body : null;
    const type = file && file.length > 0 ? guaranteeFileType(file) : null;
    if (!file || !type) return res.status(400).json({ error: "Upload a PDF, JPG or PNG file" });

    try {
      const current = await readGuarantee(userId);
      if (current?.stato === "approvata") return res.status(409).json({ error: "Already approved" });
      // After a rejection the student starts again with new documents.
      const kept = current?.stato === "rifiutata" ? [] : current?.documenti ?? [];
      if (kept.length >= GUARANTEE_DOCUMENTS_MAX) return res.status(409).json({ error: "Too many documents" });

      const extension = type === "application/pdf" ? "pdf" : type === "image/png" ? "png" : "jpg";
      const path = `${userId}/${randomUUID()}.${extension}`;
      const { error: uploadError } = await supabaseAdmin.storage.from(GUARANTEE_BUCKET).upload(path, file, { contentType: type });
      if (uploadError) throw uploadError;

      const row = {
        studente_id: userId,
        stato: "in_revisione",
        documenti: [...kept, path],
        nota_admin: null,
        deciso_at: null,
        updated_at: new Date().toISOString(),
      };
      const { error } = await supabaseAdmin.from(GUARANTEE_TABLE).upsert(row, { onConflict: "studente_id" });
      if (error) {
        // Do not leave an orphan file behind.
        await supabaseAdmin.storage.from(GUARANTEE_BUCKET).remove([path]);
        throw error;
      }
      // The rejected set is replaced: remove its files.
      if (current?.stato === "rifiutata" && current.documenti.length) {
        const { error: removeError } = await supabaseAdmin.storage.from(GUARANTEE_BUCKET).remove(current.documenti);
        if (removeError) logger.error({ error: errorForLog(removeError) }, "Could not remove rejected guarantee documents");
      }
      return res.status(201).json(myGuarantee(await readGuarantee(userId)));
    } catch (error) {
      return serverError(res, "Error uploading guarantee document:", error);
    }
  },
);

// ===================== ADMIN: GUARANTEES =====================

/** GET /api/admin/guarantees - pre-approvals, the ones to review first. */
router.get(FLOW_ROUTE_PATHS.ADMIN_GUARANTEES, requireAuth, requireAdmin, async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from(GUARANTEE_TABLE)
      .select("id, studente_id, stato, documenti, created_at, studente:studente_id(nome_utente, nome, cognome)")
      .order("stato", { ascending: true })
      .order("created_at", { ascending: true })
      .limit(ADMIN_QUEUE_LIMIT);
    if (error) throw error;
    type Row = GuaranteeRow & { studente: { nome_utente?: string | null; nome?: string | null; cognome?: string | null } | null };
    const rows = (data ?? []) as unknown as Row[];
    return res.json(
      AdminGuaranteesResponse.parse({
        items: rows.map((row) => ({
          id: row.id,
          studentId: row.studente_id,
          studentName: `${row.studente?.nome ?? ""} ${row.studente?.cognome ?? ""}`.trim() || row.studente?.nome_utente || "Studente",
          status: row.stato,
          documents: row.documenti.length,
          createdAt: row.created_at,
        })),
      }),
    );
  } catch (error) {
    return serverError(res, "Error listing guarantees:", error);
  }
});

/** GET /api/admin/guarantees/:id/documents/:index - a short-lived signed URL to one document. */
router.get(FLOW_ROUTE_PATHS.ADMIN_GUARANTEE_DOCUMENT, requireAuth, requireAdmin, async (req, res) => {
  const id = IdParam.safeParse(req.params.id);
  const index = z.coerce.number().int().min(0).safeParse(req.params.index);
  if (!id.success || !index.success) return res.status(400).json({ error: "Invalid document" });
  try {
    const { data, error } = await supabaseAdmin.from(GUARANTEE_TABLE).select("documenti").eq("id", id.data).maybeSingle();
    if (error) throw error;
    const path = (data?.documenti as string[] | undefined)?.[index.data];
    if (!path) return res.status(404).json({ error: "Document not found" });
    const { data: signed, error: signError } = await supabaseAdmin.storage
      .from(GUARANTEE_BUCKET)
      .createSignedUrl(path, GUARANTEE_FILE_URL_TTL_SECONDS);
    if (signError) throw signError;
    res.setHeader("Cache-Control", "no-store");
    return res.json({ url: signed.signedUrl });
  } catch (error) {
    return serverError(res, "Error signing guarantee document:", error);
  }
});

/** POST /api/admin/guarantees/:id/decision { decision, note } */
router.post(FLOW_ROUTE_PATHS.ADMIN_GUARANTEE_DECISION, requireAuth, requireAdmin, messageLimiter, async (req, res) => {
  const id = IdParam.safeParse(req.params.id);
  const body = AdminGuaranteeDecisionBody.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: "Invalid decision" });
  try {
    const now = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from(GUARANTEE_TABLE)
      .update({ stato: body.data.decision, nota_admin: body.data.note || null, deciso_at: now, updated_at: now })
      .eq("id", id.data)
      .eq("stato", "in_revisione")
      .select("id");
    if (error) throw error;
    if (!data?.length) return res.status(409).json({ error: "Not under review" });
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error deciding guarantee:", error);
  }
});

// ===================== ADMIN: ROOMLY CHECK VISIT =====================

/** GET /api/admin/listings/to-verify - listings waiting for the "visita di verifica". */
router.get(FLOW_ROUTE_PATHS.ADMIN_LISTINGS_TO_VERIFY, requireAuth, requireAdmin, async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("stanze")
      .select("id, titolo, indirizzo, cap, citta, prezzo, created_at, proprietario:proprietario_id(nome_utente, nome, cognome)")
      .eq("verifica_stato", "in_verifica")
      .eq("attiva", true)
      .order("created_at", { ascending: true })
      .limit(ADMIN_QUEUE_LIMIT);
    if (error) throw error;
    type Row = {
      id: number;
      titolo: string | null;
      indirizzo: string | null;
      cap: string | null;
      citta: string | null;
      prezzo: number | string | null;
      created_at: string;
      proprietario: { nome_utente?: string | null; nome?: string | null; cognome?: string | null } | null;
    };
    return res.json(
      AdminListingsToVerifyResponse.parse({
        items: ((data ?? []) as unknown as Row[]).map((row) => ({
          id: row.id,
          title: row.titolo ?? "",
          address: [row.indirizzo, [row.cap, row.citta].filter(Boolean).join(" ")].filter(Boolean).join(", "),
          price: Number(row.prezzo ?? 0),
          ownerName:
            `${row.proprietario?.nome ?? ""} ${row.proprietario?.cognome ?? ""}`.trim() || row.proprietario?.nome_utente || "Proprietario",
          createdAt: row.created_at,
          overAgreementCap: exceedsTerritorialAgreement(Number(row.prezzo ?? 0), row.citta),
        })),
      }),
    );
  } catch (error) {
    return serverError(res, "Error listing listings to verify:", error);
  }
});

/** POST /api/admin/listings/:id/verify - after the visit: the listing goes online. */
router.post(FLOW_ROUTE_PATHS.ADMIN_LISTING_VERIFY, requireAuth, requireAdmin, messageLimiter, async (req, res) => {
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid listing id" });
  try {
    const now = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from("stanze")
      .update({ verifica_stato: "verificato", verificato_at: now, updated_at: now })
      .eq("id", id.data)
      .eq("verifica_stato", "in_verifica")
      .select("id");
    if (error) throw error;
    if (!data?.length) return res.status(409).json({ error: "Listing is not waiting for verification" });
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error verifying listing:", error);
  }
});

// ===================== PAYMENTS =====================

/** The first day of the current month in Italy, as YYYY-MM-01. */
const currentMonthStart = () =>
  `${new Intl.DateTimeFormat("en-CA", { timeZone: VISIT_TIME_ZONE, year: "numeric", month: "2-digit" }).format(new Date())}-01`;

/**
 * POST /api/me/contract/:id/pay { kind }
 *   firma    entry fee + first month (contract ready to sign or signed, not paid yet)
 *   affitto  this month's rent (after Roomly confirmed the move-in)
 * Answers the Stripe Checkout URL the browser opens.
 */
router.post(FLOW_ROUTE_PATHS.ME_CONTRACT_PAY, requireAuth, messageLimiter, async (req, res) => {
  const { userId, userEmail } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const body = PayContractBody.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: "Invalid payment" });
  if (!stripeEnabled()) return res.status(503).json({ error: "Online payments are not available yet" });

  try {
    const { data, error } = await supabaseAdmin
      .from("contratti")
      .select("id, stato, canone_mensile, data_inizio, data_fine, ingresso_confermato_il, origine, gestione, proprietario:proprietario_id(stripe_account_id)")
      .eq("id", id.data)
      .eq("studente_id", userId)
      .maybeSingle();
    if (error) throw error;
    const contract = data as unknown as {
      id: number;
      stato: string;
      canone_mensile: number | string;
      data_inizio: string;
      data_fine: string;
      ingresso_confermato_il: string | null;
      origine: "roomly" | "importato";
      gestione: boolean;
      proprietario: { stripe_account_id: string | null } | null;
    } | null;
    if (!contract) return res.status(404).json({ error: "Contract not found" });
    // Imported contracts were signed outside Roomly: no signing payment, and the
    // rent goes through Roomly only with "Gestione Roomly".
    const imported = contract.origine === "importato";
    if (imported && (body.data.kind === "firma" || !contract.gestione)) {
      return res.status(409).json({ error: "This rent is not paid through Roomly" });
    }
    const rent = Number(contract.canone_mensile);
    const returnUrl = `${appOrigin()}${STUDENT_CONTRACT_PAGE}`;

    if (body.data.kind === "firma") {
      if (contract.stato !== "in_attesa_firma" && !(SIGNED_CONTRACT_STATUSES as readonly string[]).includes(contract.stato)) {
        return res.status(409).json({ error: "The contract is not ready to sign" });
      }
      const amounts = signingPayment(rent);
      // One open signing payment per contract (unique index): reuse it on a retry.
      const { data: existing, error: existingError } = await supabaseAdmin
        .from("pagamenti")
        .select("id, stato")
        .eq("contratto_id", contract.id)
        .eq("tipo", "firma")
        .neq("stato", "annullato")
        .maybeSingle();
      if (existingError) throw existingError;
      if (existing && existing.stato !== "in_attesa") return res.status(409).json({ error: "Already paid" });
      let paymentId = existing?.id as number | undefined;
      if (!paymentId) {
        const { data: created, error: createError } = await supabaseAdmin
          .from("pagamenti")
          .insert({
            contratto_id: contract.id,
            tipo: "firma",
            quota_ingresso: amounts.entryFee,
            canone: amounts.firstMonth,
            trattenuta_proprietario: amounts.ownerFee,
          })
          .select("id")
          .single();
        if (createError) throw createError;
        paymentId = created.id as number;
      }
      const session = await createCheckoutSession({
        lineItems: [
          { name: "Quota d'ingresso Roomly", amountEuro: amounts.entryFee },
          { name: "Primo mese di affitto (protetto da Roomly fino all'ingresso)", amountEuro: amounts.firstMonth },
        ],
        successUrl: `${returnUrl}?pagamento=ok`,
        cancelUrl: returnUrl,
        metadata: { pagamento_id: String(paymentId), contratto_id: String(contract.id) },
        customerEmail: userEmail,
        transferGroup: `contratto_${contract.id}`,
        idempotencyKey: `checkout-${paymentId}-${randomUUID()}`,
      });
      const { error: saveError } = await supabaseAdmin
        .from("pagamenti")
        .update({ stripe_checkout_session_id: session.id, updated_at: new Date().toISOString() })
        .eq("id", paymentId);
      if (saveError) throw saveError;
      return res.json(CheckoutResponse.parse({ url: session.url }));
    }

    // Monthly rent: only after the move-in (imported: from the start), straight to the owner minus the management fee.
    if (!imported && !contract.ingresso_confermato_il) {
      return res.status(409).json({ error: "Rent is paid through Roomly after the move-in" });
    }
    const ownerAccount = contract.proprietario?.stripe_account_id;
    if (!ownerAccount) return res.status(409).json({ error: "The owner has not set up payouts yet" });
    const month = currentMonthStart();
    // Roomly contracts: the first month was paid at signing.
    if (!imported && month.slice(0, 7) === contract.ingresso_confermato_il!.slice(0, 7)) {
      return res.status(409).json({ error: "This month was paid at signing" });
    }
    if (month > contract.data_fine) return res.status(409).json({ error: "The contract has ended" });
    if (imported && month < contract.data_inizio.slice(0, 7) + "-01") {
      return res.status(409).json({ error: "The contract has not started yet" });
    }
    const amounts = monthlyRentPayment(rent);
    const { data: existing, error: existingError } = await supabaseAdmin
      .from("pagamenti")
      .select("id, stato")
      .eq("contratto_id", contract.id)
      .eq("tipo", "affitto")
      .eq("mese", month)
      .neq("stato", "annullato")
      .maybeSingle();
    if (existingError) throw existingError;
    if (existing && existing.stato !== "in_attesa") return res.status(409).json({ error: "Already paid" });
    let paymentId = existing?.id as number | undefined;
    if (!paymentId) {
      const { data: created, error: createError } = await supabaseAdmin
        .from("pagamenti")
        .insert({ contratto_id: contract.id, tipo: "affitto", mese: month, canone: amounts.rent, trattenuta_proprietario: amounts.ownerFee })
        .select("id")
        .single();
      if (createError) throw createError;
      paymentId = created.id as number;
    }
    const session = await createCheckoutSession({
      lineItems: [{ name: `Affitto ${month.slice(0, 7)}`, amountEuro: amounts.rent }],
      successUrl: `${returnUrl}?pagamento=ok`,
      cancelUrl: returnUrl,
      metadata: { pagamento_id: String(paymentId), contratto_id: String(contract.id) },
      customerEmail: userEmail,
      destinationAccount: ownerAccount,
      applicationFeeEuro: amounts.ownerFee,
      idempotencyKey: `checkout-${paymentId}-${randomUUID()}`,
    });
    const { error: saveError } = await supabaseAdmin
      .from("pagamenti")
      .update({ stripe_checkout_session_id: session.id, updated_at: new Date().toISOString() })
      .eq("id", paymentId);
    if (saveError) throw saveError;
    return res.json(CheckoutResponse.parse({ url: session.url }));
  } catch (error) {
    if (error instanceof StripeError) {
      logger.error({ err: error.message }, "Stripe refused the checkout");
      return res.status(502).json({ error: "Payment provider error" });
    }
    return serverError(res, "Error starting payment:", error);
  }
});

/** POST /api/owner/payouts/onboarding - Stripe onboarding link for the owner's payout account. */
router.post(FLOW_ROUTE_PATHS.OWNER_PAYOUTS_ONBOARDING, requireAuth, messageLimiter, async (req, res) => {
  const { userId, userEmail } = req as AuthenticatedRequest;
  if (!stripeEnabled()) return res.status(503).json({ error: "Online payments are not available yet" });
  try {
    const { data, error } = await supabaseAdmin.from("utenti").select("owner, stripe_account_id").eq("id", userId).maybeSingle();
    if (error) throw error;
    if (data?.owner !== true) return res.status(403).json({ error: "Not authorized" });
    let accountId = data.stripe_account_id as string | null;
    if (!accountId) {
      accountId = (await createOwnerAccount(userEmail ?? null, userId)).id;
      const { error: saveError } = await supabaseAdmin.from("utenti").update({ stripe_account_id: accountId }).eq("id", userId);
      if (saveError) throw saveError;
    }
    const link = await createOnboardingLink(accountId, `${appOrigin()}${OWNER_CONTRACTS_PAGE}`);
    return res.json(CheckoutResponse.parse({ url: link.url }));
  } catch (error) {
    if (error instanceof StripeError) {
      logger.error({ err: error.message }, "Stripe refused the onboarding");
      return res.status(502).json({ error: "Payment provider error" });
    }
    return serverError(res, "Error starting payout onboarding:", error);
  }
});

/**
 * POST /api/stripe/webhook  (mounted in app.ts with the raw body, before the
 * JSON parser, the origin-secret and CSRF checks: Stripe signs it instead).
 * checkout.session.completed marks the payment paid.
 */
export async function stripeWebhook(req: Request, res: Response) {
  const event = Buffer.isBuffer(req.body) ? verifyWebhook(req.body, req.header("stripe-signature")) : null;
  if (!event) return res.status(400).json({ error: "Invalid signature" });
  try {
    if (event.type === "checkout.session.completed") {
      const session = event.data.object as { id?: string; payment_intent?: string; payment_status?: string; metadata?: Record<string, string> };
      if (session.payment_status === "paid" && session.id) {
        const now = new Date().toISOString();
        const { data, error } = await supabaseAdmin
          .from("pagamenti")
          .update({ stato: "pagato", stripe_payment_intent_id: session.payment_intent ?? null, pagato_at: now, updated_at: now })
          .eq("stripe_checkout_session_id", session.id)
          .eq("stato", "in_attesa")
          .select("tipo, contratto:contratto_id(conversazione_id, studente_id)");
        if (error) throw error;
        const paid = (data ?? [])[0] as unknown as { tipo: string; contratto: { conversazione_id: number | null; studente_id: string } | null } | undefined;
        if (paid?.tipo === "firma" && paid.contratto?.conversazione_id != null) {
          await postSystemMessage(paid.contratto.conversazione_id, paid.contratto.studente_id, CONTRACT_SYSTEM_MESSAGES.paid);
        }
      }
    }
    return res.json({ received: true });
  } catch (error) {
    // 500: Stripe retries the event later.
    return serverError(res, "Error handling Stripe webhook:", error);
  }
}

// ===================== VISIT JOB =====================

/**
 * Every VISIT_JOB_INTERVAL_MS:
 *   1. reminder to both people VISIT_REMINDER_HOURS_BEFORE the visit;
 *   2. right after the visit, "Ti è piaciuta? Prenota adesso" to the student
 *      (the visit is marked "svolta").
 * Each row is claimed with a conditional update, so two backend instances
 * never send the same message twice.
 */
export async function runVisitJob(now = Date.now()) {
  const nowIso = new Date(now).toISOString();
  const remindUntil = new Date(now + VISIT_REMINDER_HOURS_BEFORE * HOUR_MS).toISOString();

  const { data: dueReminders, error: reminderError } = await supabaseAdmin
    .from("visite")
    .select("id, conversazione_id, inizio, stanza:stanza_id(proprietario_id)")
    .eq("stato", "confermata")
    .is("promemoria_inviato_at", null)
    .gt("inizio", nowIso)
    .lte("inizio", remindUntil)
    .limit(VISIT_JOB_BATCH);
  if (reminderError) throw reminderError;
  for (const row of (dueReminders ?? []) as unknown as Array<{ id: number; conversazione_id: number; inizio: string; stanza: { proprietario_id: string } | null }>) {
    const { data: claimed, error } = await supabaseAdmin
      .from("visite")
      .update({ promemoria_inviato_at: nowIso })
      .eq("id", row.id)
      .is("promemoria_inviato_at", null)
      .select("id");
    if (error) throw error;
    // Written by Roomly (no sender): both people see it in the chat.
    if (claimed?.length) await postSystemMessage(row.conversazione_id, null, VISIT_MESSAGES.reminder(formatVisitTime(row.inizio)));
  }

  const { data: finished, error: finishedError } = await supabaseAdmin
    .from("visite")
    .select("id, conversazione_id, stanza:stanza_id(proprietario_id)")
    .eq("stato", "confermata")
    .is("dopo_visita_inviato_at", null)
    .lte("fine", nowIso)
    .limit(VISIT_JOB_BATCH);
  if (finishedError) throw finishedError;
  for (const row of (finished ?? []) as unknown as Array<{ id: number; conversazione_id: number; stanza: { proprietario_id: string } | null }>) {
    const { data: claimed, error } = await supabaseAdmin
      .from("visite")
      .update({ stato: "svolta", dopo_visita_inviato_at: nowIso, updated_at: nowIso })
      .eq("id", row.id)
      .eq("stato", "confermata")
      .select("id");
    if (error) throw error;
    // Sent as the owner, so it is a new (unread) message for the student.
    if (claimed?.length) {
      await postSystemMessage(row.conversazione_id, row.stanza?.proprietario_id ?? null, VISIT_MESSAGES.afterVisit);
    }
  }
}

export function scheduleVisitJob() {
  const run = () =>
    runVisitJob().catch((error: unknown) => logger.error({ error: errorForLog(error) }, "Visit job failed"));
  void run();
  setInterval(run, VISIT_JOB_INTERVAL_MS).unref();
}

export default router;
