import { Router, type IRouter, type Response } from "express";
import { z } from "zod";
import { requireAppAccess, requireAuth, type AuthenticatedRequest } from "../middleware/auth.js";
import { chatReadLimiter, messageLimiter } from "../middleware/rateLimit.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { ACTIVE_CONTRACT_ERROR, studentHasActiveContract } from "../lib/active-contract.js";
import { isBlockedBetween, loadUserBlocks, type UserBlocks } from "../lib/blocks.js";
import {
  ListConversationsResponse,
  ListMessagesResponse,
  SendMessageBody,
  SendMessageResponse,
  API_ROUTE_PATHS,
  DELETED_MESSAGE_TYPE,
  MESSAGE_MAX_LENGTH_CHARS,
  MESSAGES_PAGE_SIZE,
  OWNER_REQUEST_CODE,
  REQUEST_COOLDOWN_CODE,
  REQUEST_REJECTION_COOLDOWN_DAYS,
  SAFETY_ERROR_CODES,
  SIGNED_CONTRACT_STATUSES,
} from "@workspace/api-zod";
import { errorForLog, logger } from "../lib/logger.js";
import { insertMessage, postSystemMessage, type MessageRow } from "../lib/chat-system.js";
import { hidePhoneNumbers } from "../lib/contact-masking.js";

// ===================== CONFIGURATION =====================

/** Maximum characters shown in a conversation preview (characters). */
const MESSAGE_PREVIEW_LENGTH_CHARS = 120 as const;
/**
 * Maximum pending requests allowed for one room (requests). Also enforced by
 * the DB trigger limita_richieste_in_attesa (migration 023): keep both equal.
 */
const MAX_PENDING_REQUESTS_PER_ROOM = 10 as const;
/** SQLSTATE raised by that trigger when the room already has the maximum (RMY-21). */
const PENDING_LIMIT_DB_ERROR_CODE = "RM009" as const;
/** Answer when the room has too many pending requests (backend check or DB trigger). */
const TOO_MANY_PENDING_MESSAGE = "Too many pending requests for this room" as const;
/** Request states after which the student may ask the same room again (RMY-18). */
const CLOSED_REQUEST_STATES: readonly string[] = ["annullata", "rifiutata"];
/** System message shown in the chat when a closed request is sent again (same style as the others). */
const NEW_REQUEST_SYSTEM_MESSAGE = "Nuova richiesta inviata" as const;
const MS_PER_DAY = 86_400_000 as const;

/**
 * When a student whose request was rejected may ask the same room again.
 * Counted from the decision (deciso_at). Chats rejected before deciso_at was
 * recorded fall back to updated_at: the "Richiesta rifiutata" message is the
 * last one in a closed chat, so it marks the rejection time.
 */
function rejectionRetryAfter(chat: { deciso_at: string | null; updated_at: string }): Date {
  const decidedAt = new Date(chat.deciso_at ?? chat.updated_at).getTime();
  return new Date(decidedAt + REQUEST_REJECTION_COOLDOWN_DAYS * MS_PER_DAY);
}

const router: IRouter = Router();

const IdParam = z.coerce.number().int().positive();
const AfterParam = z.coerce.number().int().nonnegative().optional();
const BeforeParam = z.coerce.number().int().positive().optional();
const StartConversationBody = z.object({
  listingId: z.number().int().positive(),
  body: z.string().trim().min(1).max(MESSAGE_MAX_LENGTH_CHARS),
});

type PersonRow = { nome_utente?: string | null; nome?: string | null; cognome?: string | null } | null;

// studente_id / mittente_id are null once that user deleted their account
// (migrations/016_elimina_account.sql): the chat stays for the owner.
type ConversationRow = {
  id: number;
  stanza_id: number;
  studente_id: string | null;
  updated_at: string;
  stato_richiesta: string;
  stanza?: { titolo?: string | null; proprietario_id: string; stato: string } | null;
  partecipanti?: Array<{ utente_id: string; utente?: PersonRow }> | null;
  messaggi?: Array<{ testo: string; mittente_id: string | null; created_at: string; tipo: string }> | null;
};


// Tabelle: conversazioni (1 per stanza+studente), conversazioni_utenti
// (i due partecipanti), messaggi. Il proprietario è quello della stanza;
// l'altro partecipante è lo studente.
const CONVERSATION_SELECT = `
  id,
  stanza_id,
  studente_id,
  updated_at,
  stato_richiesta,
  stanza:stanza_id(titolo, proprietario_id, stato),
  partecipanti:conversazioni_utenti(utente_id, utente:utente_id(nome_utente, nome, cognome)),
  messaggi(testo, mittente_id, created_at, tipo)
`;

const displayName = (person: PersonRow | undefined): string => {
  if (!person) return "Utente";
  const full = `${person.nome ?? ""} ${person.cognome ?? ""}`.trim();
  return person.nome_utente || full || "Utente";
};

async function ensureConversationParticipants(
  conversationId: number,
  studentId: string,
  ownerId: string,
) {
  const { error } = await supabaseAdmin.from("conversazioni_utenti").upsert(
    [
      { conversazione_id: conversationId, utente_id: studentId },
      { conversazione_id: conversationId, utente_id: ownerId },
    ],
    { onConflict: "conversazione_id,utente_id", ignoreDuplicates: true },
  );
  if (error) throw error;
}

const ownerIdOf = (conversation: ConversationRow): string | undefined =>
  conversation.stanza?.proprietario_id;

const roleOf = (conversation: ConversationRow, userId: string): "student" | "owner" =>
  ownerIdOf(conversation) === userId ? "owner" : "student";

/** No blocks at all: used where a chat was just created or reopened. */
const NO_BLOCKS: UserBlocks = { blockedByMe: new Set(), blockedMe: new Set() };

const toConversation = (row: ConversationRow, userId: string, unreadCount: number, blocks: UserBlocks = NO_BLOCKS) => {
  const other = (row.partecipanti ?? []).find((p) => p.utente_id !== userId);
  const last = row.messaggi?.[0];
  // A deleted user's text was wiped: no preview for it.
  // Phone numbers never appear in the inbox preview (the chat itself shows them after signing).
  const preview = last && last.tipo !== DELETED_MESSAGE_TYPE ? (last.tipo === "testo" ? hidePhoneNumbers(last.testo) : last.testo) : "";
  const role = roleOf(row, userId);
  // The other person of the chat, from the chat itself (their membership row may be gone).
  const otherId = role === "owner" ? row.studente_id : ownerIdOf(row);
  const blockedByMe = Boolean(otherId && blocks.blockedByMe.has(otherId));
  return {
    // RMY-12: the blocker's inbox hides the chat; either block closes it for new messages.
    blockedByMe,
    messagingBlocked: blockedByMe || Boolean(otherId && blocks.blockedMe.has(otherId)),
    id: row.id,
    role,
    // The student deleted their account: the UI shows "Deleted user".
    participantDeleted: role === "owner" && row.studente_id === null,
    participant: displayName(other?.utente),
    listingTitle: row.stanza?.titolo ?? "",
    preview: preview.length > MESSAGE_PREVIEW_LENGTH_CHARS ? `${preview.slice(0, MESSAGE_PREVIEW_LENGTH_CHARS - 1)}…` : preview,
    unread: unreadCount > 0,
    updatedAt: last?.created_at ?? row.updated_at,
    requestStatus: row.stato_richiesta,
    roomId: row.stanza_id,
    roomStatus: row.stanza?.stato,
  };
};

// Una singola chat nel formato di GET /conversations, con l'ULTIMO messaggio
// come anteprima (senza order/limit PostgREST restituiva il primo).
async function conversationResponseFor(conversationId: number, userId: string) {
  const [{ data, error }, blocks] = await Promise.all([
    supabaseAdmin
      .from("conversazioni")
      .select(CONVERSATION_SELECT)
      .eq("id", conversationId)
      .order("created_at", { referencedTable: "messaggi", ascending: false })
      .limit(1, { referencedTable: "messaggi" })
      .single(),
    loadUserBlocks(userId),
  ]);
  if (error) throw error;
  return toConversation(data as unknown as ConversationRow, userId, 0, blocks);
}

/** 409 answer when one of the two people blocked the other (RMY-12). */
const sendBlocked = (res: Response) =>
  res.status(409).json({ error: "Chat is blocked", code: SAFETY_ERROR_CODES.BLOCKED });

const toMessage = (row: MessageRow, ownerId: string | undefined, contactsVisible = true) => ({
  id: row.id,
  conversationId: row.conversazione_id,
  // tipo "eliminato": its author deleted their account, the UI shows "Message deleted".
  // Phone numbers stay hidden until the contract is signed: chat only in the app.
  body: row.tipo === DELETED_MESSAGE_TYPE ? "" : contactsVisible || row.tipo !== "testo" ? row.testo : hidePhoneNumbers(row.testo),
  // Ruolo di chi ha scritto nella conversazione: la UI lo confronta col ruolo
  // con cui l'utente sta guardando la chat (studente / proprietario).
  sender: row.mittente_id === ownerId ? "owner" : "student",
  sentAt: row.created_at,
  tipo: row.tipo,
});

// Verifica che l'utente sia partecipante e restituisce l'id del proprietario
// della stanza (serve solo a etichettare "owner"/"student" nei messaggi).
// Le due query sono indipendenti, quindi partono in parallelo; la select è
// minima (niente join su partecipanti e messaggi, che qui non servono).
async function loadConversationFor(id: number, userId: string) {
  const [membershipResult, conversationResult] = await Promise.all([
    supabaseAdmin
      .from("conversazioni_utenti")
      .select("conversazione_id")
      .eq("conversazione_id", id)
      .eq("utente_id", userId)
      .maybeSingle(),
    supabaseAdmin
      .from("conversazioni")
      .select("id, studente_id, stanza:stanza_id(proprietario_id)")
      .eq("id", id)
      .maybeSingle(),
  ]);
  if (membershipResult.error) throw membershipResult.error;
  if (conversationResult.error) throw conversationResult.error;
  // Stessa risposta di "non esiste": non riveliamo l'esistenza di chat altrui.
  if (!membershipResult.data || !conversationResult.data) return { status: 404 as const };

  const conversation = conversationResult.data as unknown as {
    studente_id: string | null;
    stanza?: { proprietario_id?: string } | null;
  };
  const ownerId = conversation.stanza?.proprietario_id;
  // L'altra persona della chat (null se ha eliminato l'account): serve al controllo dei blocchi.
  const otherId = ownerId === userId ? conversation.studente_id : ownerId ?? null;
  return { status: 200 as const, ownerId, otherId };
}

/** True once the request has a signed (or registered/ended) contract: contacts may be shared. */
async function conversationHasSignedContract(conversationId: number): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("contratti")
    .select("id")
    .eq("conversazione_id", conversationId)
    .in("stato", [...SIGNED_CONTRACT_STATUSES, "concluso"])
    .limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
}

function serverError(res: Response, label: string, error: unknown) {
  logger.error({ error: errorForLog(error) }, label);
  return res.status(500).json({ error: "Internal server error" });
}

/**
 * GET /api/conversations
 * Tutte le chat in cui l'utente è studente o proprietario, più recenti prima.
 */
router.get(API_ROUTE_PATHS.CONVERSATIONS, requireAuth, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  try {
    const { data: memberships, error: memberError } = await supabaseAdmin
      .from("conversazioni_utenti")
      .select("conversazione_id")
      .eq("utente_id", userId);
    if (memberError) throw memberError;
    const ids = (memberships ?? []).map((m) => m.conversazione_id as number);
    if (!ids.length) return res.json(ListConversationsResponse.parse([]));

    const [conversationsResult, unreadResult, blocks] = await Promise.all([
      supabaseAdmin
        .from("conversazioni")
        .select(CONVERSATION_SELECT)
        .in("id", ids)
        .order("updated_at", { ascending: false })
        .order("created_at", { referencedTable: "messaggi", ascending: false })
        .limit(1, { referencedTable: "messaggi" }),
      supabaseAdmin
        .from("messaggi")
        .select("conversazione_id")
        .in("conversazione_id", ids)
        .eq("letto", false)
        .neq("mittente_id", userId),
      loadUserBlocks(userId),
    ]);
    if (conversationsResult.error) throw conversationsResult.error;
    if (unreadResult.error) throw unreadResult.error;

    const unread = new Map<number, number>();
    for (const row of unreadResult.data ?? []) {
      const key = row.conversazione_id as number;
      unread.set(key, (unread.get(key) ?? 0) + 1);
    }

    const rows = (conversationsResult.data ?? []) as unknown as ConversationRow[];
    return res.json(
      ListConversationsResponse.parse(rows.map((row) => toConversation(row, userId, unread.get(row.id) ?? 0, blocks))),
    );
  } catch (error) {
    return serverError(res, "Error listing conversations:", error);
  }
});

/**
 * POST /api/conversations
 * Avvia (o riapre) la chat con il proprietario di un annuncio e invia il
 * primo messaggio. Usato dal pulsante "Scrivi a…" nel dettaglio annuncio.
 * Prima del lancio solo admin e owner (requireAppAccess, come per gli annunci):
 * uno studente non può aprire chat chiamando l'API a mano.
 */
router.post(API_ROUTE_PATHS.CONVERSATIONS, requireAuth, requireAppAccess, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const parsed = StartConversationBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Dati non validi", details: parsed.error.issues });
  }
  const { listingId, body } = parsed.data;

  try {
    const { data: room, error: roomError } = await supabaseAdmin
      .from("stanze")
      .select("id, proprietario_id, attiva, stato, verifica_stato")
      .eq("id", listingId)
      .maybeSingle();
    if (roomError) throw roomError;
    if (!room || !room.attiva || room.verifica_stato !== "verificato" || !room.proprietario_id) {
      return res.status(404).json({ error: "Listing not found" });
    }
    if (room.proprietario_id === userId) {
      return res.status(400).json({ error: "Non puoi scrivere a te stesso" });
    }
    // Chat già esistente tra questo studente e questa stanza: la si restituisce
    // (senza nuovo messaggio) PRIMA dei controlli sulle nuove richieste,
    // altrimenti chi ha già una chat aperta su una stanza "piena" o già
    // accettata riceveva un 409 invece della propria chat.
    // There is one chat per (room, student) (unique index), so a CLOSED one
    // (cancelled or rejected) is reopened below instead (RMY-18).
    const { data: existingChat, error: existingError } = await supabaseAdmin
      .from("conversazioni")
      .select("id, stato_richiesta, deciso_at, updated_at")
      .eq("stanza_id", listingId)
      .eq("studente_id", userId)
      .maybeSingle();
    if (existingError) throw existingError;
    const closedChat = existingChat && CLOSED_REQUEST_STATES.includes(existingChat.stato_richiesta) ? existingChat : null;
    if (existingChat && !closedChat) {
      await ensureConversationParticipants(existingChat.id, userId, room.proprietario_id);
      return res
        .status(200)
        .json(ListConversationsResponse.parse([await conversationResponseFor(existingChat.id, userId)]));
    }

    // Owner accounts publish rooms, they cannot request them: no new request
    // and no reopened one. Checked here, after the "chat already open" answer
    // above, so an owner can still reach a chat that existed before this rule.
    // `owner` is a trusted flag set only server-side (migration 003).
    const { data: requester, error: requesterError } = await supabaseAdmin
      .from("utenti")
      .select("owner")
      .eq("id", userId)
      .maybeSingle();
    if (requesterError) throw requesterError;
    if (requester?.owner === true) {
      return res.status(403).json({ error: "Owners cannot request rooms", code: OWNER_REQUEST_CODE });
    }

    // Rejected by the owner: the student may ask again only after the wait (RMY-18).
    if (closedChat?.stato_richiesta === "rifiutata") {
      const retryAfter = rejectionRetryAfter(closedChat);
      if (retryAfter > new Date()) {
        return res.status(409).json({
          error: "Request rejected recently",
          code: REQUEST_COOLDOWN_CODE,
          retryAfter: retryAfter.toISOString(),
        });
      }
    }

    // RMY-12: no new requests between two people when one blocked the other.
    if (await isBlockedBetween(userId, room.proprietario_id)) return sendBlocked(res);

    // Check if room is not disponibile
    if (room.stato !== "disponibile") {
      return res.status(409).json({ error: "Room not available" });
    }

    // The only limit: a running rental contract. Accepted requests do not block new ones.
    if (await studentHasActiveContract(userId)) {
      return res.status(409).json({ error: ACTIVE_CONTRACT_ERROR });
    }

    // Check if room has more than MAX_PENDING_REQUESTS_PER_ROOM chats with stato_richiesta = 'in_attesa'
    const { count, error: countError } = await supabaseAdmin
      .from("conversazioni")
      .select("id", { count: "exact", head: true })
      .eq("stanza_id", listingId)
      .eq("stato_richiesta", "in_attesa");
    if (countError) throw countError;
    // Quick answer for the common case. Two requests at the same moment can
    // both pass this count: the DB trigger then refuses the extra one (below).
    if (count && count >= MAX_PENDING_REQUESTS_PER_ROOM) {
      return res.status(409).json({ error: TOO_MANY_PENDING_MESSAGE });
    }

    // A closed chat for this room: reopen it as a new pending request (RMY-18),
    // with the same checks as a brand-new request (above).
    if (closedChat) {
      // Conditional on the state we read: a parallel click cannot reopen it twice.
      const { data: reopened, error: reopenError } = await supabaseAdmin
        .from("conversazioni")
        .update({ stato_richiesta: "in_attesa", deciso_at: null })
        .eq("id", closedChat.id)
        .eq("stato_richiesta", closedChat.stato_richiesta)
        .select("id");
      // The DB trigger (migration 023) refused it: the room filled up meanwhile.
      if ((reopenError as { code?: string } | null)?.code === PENDING_LIMIT_DB_ERROR_CODE) {
        return res.status(409).json({ error: TOO_MANY_PENDING_MESSAGE });
      }
      if (reopenError) throw reopenError;
      // The student may have removed the chat from their inbox: put it back.
      await ensureConversationParticipants(closedChat.id, userId, room.proprietario_id);
      if ((reopened ?? []).length === 0) {
        // Another request reopened it a moment ago: just return the chat.
        return res
          .status(200)
          .json(ListConversationsResponse.parse([await conversationResponseFor(closedChat.id, userId)]));
      }
      await postSystemMessage(closedChat.id, userId, NEW_REQUEST_SYSTEM_MESSAGE);
      await insertMessage(closedChat.id, userId, body);
      return res
        .status(201)
        .json(ListConversationsResponse.parse([await conversationResponseFor(closedChat.id, userId)]));
    }

    // No existing chat, create a new one
    const { data: created, error: createError } = await supabaseAdmin
      .from("conversazioni")
      .insert({ stanza_id: listingId, studente_id: userId, stato_richiesta: "in_attesa" })
      .select("id")
      .single();

    // The DB trigger (migration 023) refused it: other requests filled the
    // room in the meantime. Same answer as the count check above (RMY-21).
    if ((createError as { code?: string } | null)?.code === PENDING_LIMIT_DB_ERROR_CODE) {
      return res.status(409).json({ error: TOO_MANY_PENDING_MESSAGE });
    }

    if (createError) {
      // 23505 = violazione di unicità: due richieste hanno provato a creare la
      // stessa chat insieme (doppio click). Usiamo quella creata dall'altra.
      if ((createError as { code?: string }).code !== "23505") throw createError;
      const { data: existing, error: existingError2 } = await supabaseAdmin
        .from("conversazioni")
        .select("id")
        .eq("stanza_id", listingId)
        .eq("studente_id", userId)
        .single();
      if (existingError2) throw existingError2;
      if (!existing) throw createError;
      await ensureConversationParticipants(existing.id, userId, room.proprietario_id);
      return res
        .status(200)
        .json(ListConversationsResponse.parse([await conversationResponseFor(existing.id, userId)]));
    }

    const conversationId = created.id as number;
    await ensureConversationParticipants(conversationId, userId, room.proprietario_id);
    await insertMessage(conversationId, userId, body);

    return res
      .status(201)
      .json(ListConversationsResponse.parse([await conversationResponseFor(conversationId, userId)]));
  } catch (error) {
    return serverError(res, "Error starting conversation:", error);
  }
});

/**
 * GET /api/conversations/:id/messages
 * Messaggi della chat (i più vecchi prima).
 * - Senza parametri: ultimi MESSAGES_PAGE (100) messaggi.
 * - ?before=<id>: i 100 messaggi precedenti a quell'id (scroll verso l'alto).
 * - ?after=<id>: solo i messaggi con id maggiore (polling incrementale; il
 *   client usa una piccola sovrapposizione e deduplica, perché con invii
 *   simultanei un id più basso può diventare visibile dopo uno più alto).
 * Segna come letti i messaggi dell'altra persona, ma solo se ce ne sono di nuovi.
 */
router.get(API_ROUTE_PATHS.CONVERSATION_MESSAGES, requireAuth, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid conversation id" });
  const after = AfterParam.safeParse(req.query.after);
  if (!after.success) return res.status(400).json({ error: "Invalid after id" });
  const before = BeforeParam.safeParse(req.query.before);
  if (!before.success) return res.status(400).json({ error: "Invalid before id" });
  if (after.data !== undefined && before.data !== undefined) {
    return res.status(400).json({ error: "Use either after or before, not both" });
  }

  try {
    const found = await loadConversationFor(id.data, userId);
    if (found.status !== 200) return res.status(404).json({ error: "Conversation not found" });

    const base = supabaseAdmin
      .from("messaggi")
      .select("id, conversazione_id, mittente_id, testo, created_at, letto, tipo")
      .eq("conversazione_id", id.data);

    let rows: MessageRow[];
    if (after.data !== undefined) {
      const { data, error } = await base
        .gt("id", after.data)
        .order("id", { ascending: true })
        .limit(MESSAGES_PAGE_SIZE);
      if (error) throw error;
      rows = (data ?? []) as MessageRow[];
    } else {
      // Ultimi N messaggi (o i N prima di ?before), rimessi in ordine cronologico.
      const { data, error } = await (before.data !== undefined ? base.lt("id", before.data) : base)
        .order("id", { ascending: false })
        .limit(MESSAGES_PAGE_SIZE);
      if (error) throw error;
      rows = ((data ?? []) as MessageRow[]).reverse();
    }

    // UPDATE solo se c'è qualcosa da segnare: nel polling a vuoto non si scrive niente.
    // Il client rilegge anche gli ultimi messaggi già visti (finestra di
    // sovrapposizione): conta solo quelli dell'altro ancora non letti.
    const hasIncoming = rows.some((row) => row.mittente_id !== userId && row.letto === false);
    // Pagine più vecchie (?before): sono già state lette, non si scrive niente.
    if (before.data === undefined && (after.data === undefined || hasIncoming)) {
      const { error: readError } = await supabaseAdmin
        .from("messaggi")
        .update({ letto: true })
        .eq("conversazione_id", id.data)
        .neq("mittente_id", userId)
        .eq("letto", false);
      if (readError) logger.error({ error: errorForLog(readError) }, "Failed to mark messages as read");
    }

    const contactsVisible = await conversationHasSignedContract(id.data);
    return res.json(ListMessagesResponse.parse(rows.map((row) => toMessage(row, found.ownerId, contactsVisible))));
  } catch (error) {
    return serverError(res, "Error listing messages:", error);
  }
});

/**
 * POST /api/conversations/:id/messages
 * Invia un messaggio in una chat di cui si è partecipanti (studente o proprietario).
 */
router.post(API_ROUTE_PATHS.CONVERSATION_MESSAGES, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid conversation id" });

  const input = SendMessageBody.safeParse(req.body);
  const body = input.success ? input.data.body.trim() : "";
  if (!body || body.length > MESSAGE_MAX_LENGTH_CHARS) {
    return res.status(400).json({ error: "Messaggio non valido (1–2000 caratteri)" });
  }

  try {
    const found = await loadConversationFor(id.data, userId);
    if (found.status !== 200) return res.status(404).json({ error: "Conversation not found" });

    // Check if chat is rejected or cancelled
    const { data: convData, error: convError } = await supabaseAdmin
      .from("conversazioni")
      .select("stato_richiesta")
      .eq("id", id.data)
      .single();
    if (convError) throw convError;
    if (convData.stato_richiesta === "rifiutata" || convData.stato_richiesta === "annullata") {
      return res.status(409).json({ error: "Chat is closed" });
    }
    // RMY-12: one of the two blocked the other, so nobody can write here any more.
    if (found.otherId && (await isBlockedBetween(userId, found.otherId))) return sendBlocked(res);

    const message = await insertMessage(id.data, userId, body);
    const contactsVisible = await conversationHasSignedContract(id.data);
    return res.status(201).json(SendMessageResponse.parse(toMessage(message, found.ownerId, contactsVisible)));
  } catch (error) {
    return serverError(res, "Error sending message:", error);
  }
});

// ---------------------------------------------------------------------------
// Azioni sulla richiesta: accetta / rifiuta (proprietario), annulla (studente)
// ---------------------------------------------------------------------------

type RequestContext = {
  id: number;
  stanza_id: number;
  studente_id: string | null;
  stato_richiesta: string;
  stanza: { proprietario_id: string; stato: string } | null;
};

// Carica la conversazione con i dati necessari a decidere chi può fare cosa.
// Chi non è né studente né proprietario riceve 404 (non riveliamo chat altrui).
async function loadRequestContext(id: number, userId: string) {
  const { data, error } = await supabaseAdmin
    .from("conversazioni")
    .select("id, stanza_id, studente_id, stato_richiesta, stanza:stanza_id(proprietario_id, stato)")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const ctx = data as unknown as RequestContext;
  const isOwner = ctx.stanza?.proprietario_id === userId;
  const isStudent = ctx.studente_id === userId;
  if (!isOwner && !isStudent) return null;
  return { ctx, isOwner, isStudent };
}

// Passa la richiesta da "in_attesa" a `next` in modo atomico: l'UPDATE è
// condizionato allo stato attuale, quindi due click/utenti insieme non si
// sovrappongono. Ritorna false se la richiesta non era più in attesa.
async function transitionPending(conversationId: number, next: "accettata" | "rifiutata" | "annullata") {
  const { data, error } = await supabaseAdmin
    .from("conversazioni")
    // deciso_at: when it was decided. The 30-day wait after a rejection counts from it (RMY-18).
    .update({ stato_richiesta: next, deciso_at: new Date().toISOString() })
    .eq("id", conversationId)
    .eq("stato_richiesta", "in_attesa")
    .select("id");
  if (error) throw error;
  return (data ?? []).length > 0;
}

/**
 * POST /api/conversations/:id/accept
 * Il proprietario accetta la richiesta: la chat diventa "accettata", la stanza
 * "affittata" e le altre richieste in attesa per quella stanza vengono rifiutate.
 */
router.post(API_ROUTE_PATHS.CONVERSATION_ACCEPT, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid conversation id" });

  try {
    const found = await loadRequestContext(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    const { ctx, isOwner } = found;
    if (!isOwner) return res.status(403).json({ error: "Not authorized" });
    // No student: they deleted their account (their requests were cancelled too).
    if (ctx.stato_richiesta !== "in_attesa" || !ctx.studente_id) {
      return res.status(409).json({ error: "Request is not pending" });
    }
    if (ctx.stanza?.stato !== "disponibile") {
      return res.status(409).json({ error: "Room not available" });
    }
    // RMY-12: a blocked student cannot be accepted (nor can an owner who blocked them accept).
    if (await isBlockedBetween(userId, ctx.studente_id)) return sendBlocked(res);

    // Lo studente con un contratto d'affitto attivo non può prendere un'altra stanza.
    // Le richieste già accettate su altre stanze non contano.
    if (await studentHasActiveContract(ctx.studente_id)) {
      return res.status(409).json({ error: ACTIVE_CONTRACT_ERROR });
    }

    if (!(await transitionPending(id.data, "accettata"))) {
      return res.status(409).json({ error: "Request is not pending" });
    }

    // Occupa la stanza (solo se è ancora disponibile). Se non riesce, annulla
    // l'accettazione così chat e stanza restano coerenti.
    let roomTaken = false;
    try {
      const { data: roomRows, error: roomError } = await supabaseAdmin
        .from("stanze")
        .update({ stato: "affittata" })
        .eq("id", ctx.stanza_id)
        .eq("proprietario_id", userId)
        .eq("stato", "disponibile")
        .select("id");
      if (roomError) throw roomError;
      roomTaken = (roomRows ?? []).length > 0;
    } catch (roomError) {
      logger.error({ error: errorForLog(roomError) }, "Failed to mark room as rented");
    }
    if (!roomTaken) {
      const { error: rollbackError } = await supabaseAdmin
        .from("conversazioni")
        .update({ stato_richiesta: "in_attesa", deciso_at: null })
        .eq("id", id.data)
        .eq("stato_richiesta", "accettata");
      if (rollbackError) logger.error({ error: errorForLog(rollbackError) }, "Failed to roll back accepted request");
      return res.status(409).json({ error: "Room not available" });
    }

    // Pulizia (non bloccante): le altre richieste sulla stanza vengono rifiutate.
    // Le altre richieste dello studente restano aperte: il limite scatta solo
    // con un contratto attivo, non con una richiesta accettata.
    const othersOnRoom = await supabaseAdmin
      .from("conversazioni")
      .update({ stato_richiesta: "rifiutata", deciso_at: new Date().toISOString() })
      .eq("stanza_id", ctx.stanza_id)
      .neq("id", id.data)
      .eq("stato_richiesta", "in_attesa");
    if (othersOnRoom.error) logger.error({ error: errorForLog(othersOnRoom.error) }, "Failed to reject other requests");

    await postSystemMessage(id.data, userId, "Richiesta accettata");
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error accepting conversation:", error);
  }
});

/**
 * POST /api/conversations/:id/reject
 * Il proprietario rifiuta la richiesta: la chat si chiude, la stanza resta disponibile.
 */
router.post(API_ROUTE_PATHS.CONVERSATION_REJECT, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid conversation id" });

  try {
    const found = await loadRequestContext(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    if (!found.isOwner) return res.status(403).json({ error: "Not authorized" });
    if (found.ctx.stato_richiesta !== "in_attesa" || !(await transitionPending(id.data, "rifiutata"))) {
      return res.status(409).json({ error: "Request is not pending" });
    }

    await postSystemMessage(id.data, userId, "Richiesta rifiutata");
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error rejecting conversation:", error);
  }
});

/**
 * POST /api/conversations/:id/cancel
 * Lo studente annulla la propria richiesta ancora in attesa.
 */
router.post(API_ROUTE_PATHS.CONVERSATION_CANCEL, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid conversation id" });

  try {
    const found = await loadRequestContext(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    if (!found.isStudent) return res.status(403).json({ error: "Not authorized" });
    if (found.ctx.stato_richiesta !== "in_attesa" || !(await transitionPending(id.data, "annullata"))) {
      return res.status(409).json({ error: "Request is not pending" });
    }

    await postSystemMessage(id.data, userId, "Richiesta annullata");
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error cancelling conversation:", error);
  }
});

/**
 * DELETE /api/conversations/:id
 * Toglie dalla propria casella una chat già annullata. Per l'altro
 * partecipante la chat resta: si rimuove solo l'appartenenza di chi elimina.
 */
router.delete(API_ROUTE_PATHS.CONVERSATION_DELETE, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid conversation id" });

  try {
    const found = await loadRequestContext(id.data, userId);
    if (!found) return res.status(404).json({ error: "Conversation not found" });
    if (found.ctx.stato_richiesta !== "annullata") {
      return res.status(409).json({ error: "Only cancelled conversations can be deleted" });
    }
    const { error } = await supabaseAdmin
      .from("conversazioni_utenti")
      .delete()
      .eq("conversazione_id", id.data)
      .eq("utente_id", userId);
    if (error) throw error;
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error deleting conversation:", error);
  }
});

export default router;
