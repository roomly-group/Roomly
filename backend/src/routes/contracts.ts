import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { requireAdmin, requireAuth, type AuthenticatedRequest } from "../middleware/auth.js";
import { chatReadLimiter, messageLimiter } from "../middleware/rateLimit.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { releaseRoom } from "../lib/rooms.js";
import { isUserVerified } from "../lib/verification.js";
import { signedProfilePhotoUrls } from "../lib/profile-photo.js";
import { ACTIVE_CONTRACT_ERROR, studentHasActiveContract } from "../lib/active-contract.js";
import {
  API_ROUTE_PATHS,
  CONTRACT_EXPIRING_WINDOW_DAYS,
  CONTRACT_REGISTRATION_DEADLINE_DAYS,
  CreateOwnerContractBody,
  ListOwnerContractsResponse,
  SIGNED_CONTRACT_STATUSES,
  STUDENT_OPEN_REQUEST_STATUSES,
  StudentContractOverviewResponse,
  UpdateOwnerContractStatusBody,
  type ContractGroup,
  type ContractStatus,
  type OwnerContractItem,
  type StudentContractStage,
  type StudentJourneyItem,
  type ContractType,
  type ImportStatus,
  type RentRegime,
  type Art3Reason,
  ownerNoticeDeadline,
} from "@workspace/api-zod";
import {
  AdminContractsResponse,
  FLOW_ROUTE_PATHS,
  coverageOptionsFor,
  type CoverageChoice,
  type ListingDepositMode,
} from "@workspace/api-zod";
import { errorForLog, logger } from "../lib/logger.js";
import { CONTRACT_SYSTEM_MESSAGES, postSystemMessage } from "../lib/chat-system.js";
import { guaranteeApproved } from "../lib/guarantee.js";
import { stripeEnabled, transferToOwner } from "../lib/stripe.js";
import {
  DOCUMENTS_TABLE,
  contractBlockedReason,
  loadRequestFlowState,
  loadRequestFlowStates,
  toDeclarationStatus,
  toProposal,
} from "../lib/contract-flow.js";

// ===================== CONFIGURATION =====================

/** Time zone used to decide what "today" is for deadlines and expiries. */
const CONTRACTS_TIME_ZONE = "Europe/Rome" as const;
/** File name offered when the owner exports contracts for the accountant. */
const EXPORT_FILE_NAME = "roomly-contratti.csv" as const;
/** Most open rentals (requests + live contracts) returned to a student's contract page. */
const STUDENT_JOURNEYS_LIMIT = 20 as const;
/** Most ended contracts listed under "Contratti precedenti". */
const STUDENT_PAST_CONTRACTS_LIMIT = 20 as const;
/** Name shown when the owner's profile has no name (e.g. the account was deleted). */
const OWNER_FALLBACK_NAME = "Proprietario" as const;
/** Signed steps (shared list in api-zod), typed for `.includes` on a ContractStatus. */
const SIGNED_STATUSES: readonly ContractStatus[] = SIGNED_CONTRACT_STATUSES;
/** Signed, still waiting for the registration (with the 30-day deadline). */
const TO_REGISTER_STATUSES: readonly ContractStatus[] = ["firmato", "in_attesa_attestazione"];
/** Every step of a contract that is not over: shown on Roomly's desk. */
const ADMIN_LIVE_STATUSES: readonly ContractStatus[] = ["bozza", "in_attesa_firma", ...SIGNED_CONTRACT_STATUSES];
/** Order of the student's open rentals: the most advanced one is shown first. */
const STAGE_PRIORITY: Record<StudentContractStage, number> = { stay: 0, move_in: 1, sign: 2, request: 3 };
/** Most rows on each list of Roomly's contract desk. */
const ADMIN_LIST_LIMIT = 500 as const;

const router: IRouter = Router();

const IdParam = z.coerce.number().int().positive();

type PersonRow = {
  nome_utente?: string | null;
  nome?: string | null;
  cognome?: string | null;
  foto_profilo?: string | null;
  corso_di_studio?: string | null;
  universita?: { nome?: string | null } | null;
} | null;

type RoomRow = { titolo?: string | null; indirizzo?: string | null; citta?: string | null } | null;

type ContractRow = {
  id: number;
  stanza_id: number;
  conversazione_id: number | null;
  data_inizio: string;
  data_fine: string;
  canone_mensile: number | string;
  deposito: number | string | null;
  stato: ContractStatus;
  firma_richiesta_at: string | null;
  firmato_il: string | null;
  registrato_il: string | null;
  estremi_registrazione: string | null;
  concluso_il: string | null;
  created_at: string;
  tipo: ContractType;
  regime_canone: RentRegime;
  origine: "roomly" | "importato";
  stato_import: ImportStatus | null;
  nota_admin_import: string | null;
  gestione: boolean;
  metodo_pagamento: "stripe" | "bonifico" | "contanti" | null;
  inquilino_nome: string | null;
  inquilino_cognome: string | null;
  prima_scadenza: string | null;
  data_fine_effettiva: string | null;
  recesso_comunicato_il: string | null;
  disdetta_il: string | null;
  disdetta_motivo: Art3Reason | null;
  stanza?: RoomRow;
  studente?: PersonRow;
};

const CONTRACT_SELECT = `
  id,
  stanza_id,
  conversazione_id,
  data_inizio,
  data_fine,
  canone_mensile,
  deposito,
  stato,
  firma_richiesta_at,
  firmato_il,
  registrato_il,
  estremi_registrazione,
  concluso_il,
  created_at,
  tipo,
  regime_canone,
  origine,
  stato_import,
  nota_admin_import,
  gestione,
  metodo_pagamento,
  inquilino_nome,
  inquilino_cognome,
  prima_scadenza,
  data_fine_effettiva,
  recesso_comunicato_il,
  disdetta_il,
  disdetta_motivo,
  stanza:stanza_id(titolo, indirizzo, citta),
  studente:studente_id(nome_utente, nome, cognome, foto_profilo, corso_di_studio, universita:universita_id(nome))
`;

// ===================== HELPERS =====================

/** Today as YYYY-MM-DD in the Italian time zone. */
const todayIso = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: CONTRACTS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/** Adds whole days to a YYYY-MM-DD date (calendar maths in UTC, no DST drift). */
const addDays = (isoDate: string, days: number) => {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

/** Length of a contract in months, counting a period that ends the day before the start day as full (1 Nov – 30 Jun = 8). */
const monthsBetween = (start: string, end: string) => {
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ey, em, ed] = end.split("-").map(Number);
  const whole = (ey - sy) * 12 + (em - sm);
  return Math.max(1, whole + (ed >= sd - 1 ? 1 : 0));
};

const displayName = (person: PersonRow | undefined, fallback = "Studente"): string => {
  if (!person) return fallback;
  const full = `${person.nome ?? ""} ${person.cognome ?? ""}`.trim();
  return full || person.nome_utente || fallback;
};

/** Name of the tenant: the Roomly student, or the external tenant written in an imported contract. */
const tenantName = (row: Pick<ContractRow, "studente" | "inquilino_nome" | "inquilino_cognome">) =>
  row.inquilino_nome || row.inquilino_cognome
    ? `${row.inquilino_nome ?? ""} ${row.inquilino_cognome ?? ""}`.trim()
    : displayName(row.studente);

const roomAddress = (room: RoomRow | undefined) =>
  [room?.indirizzo, room?.citta].map((part) => part?.trim()).filter(Boolean).join(", ");

/** Registration is due 30 days after signing or the start date, whichever comes first. */
const registrationDeadlineOf = (row: Pick<ContractRow, "stato" | "firmato_il" | "data_inizio">) => {
  if (!TO_REGISTER_STATUSES.includes(row.stato) || !row.firmato_il) return null;
  const from = row.firmato_il < row.data_inizio ? row.firmato_il : row.data_inizio;
  return addDays(from, CONTRACT_REGISTRATION_DEADLINE_DAYS);
};

/** Last day of the tenancy: the real end after a withdrawal or notice (4+4), otherwise the current term. */
const endOf = (row: { data_fine: string; data_fine_effettiva?: string | null }) => row.data_fine_effettiva ?? row.data_fine;

const groupOf = (row: Pick<ContractRow, "stato" | "data_fine" | "data_fine_effettiva">, today: string): ContractGroup => {
  if (row.stato === "bozza" || row.stato === "in_attesa_firma") return "to_sign";
  if (row.stato === "concluso" || row.stato === "annullato") return "ended";
  const end = endOf(row);
  if (end < today) return "ended";
  if (end <= addDays(today, CONTRACT_EXPIRING_WINDOW_DAYS)) return "expiring";
  return "active";
};

/** 4+4 before the renewal, no notice or withdrawal yet: last day the owner may still send the notice. */
const noticeDeadlineOf = (row: ContractRow, today: string) => {
  if (row.tipo !== "libero_4_4" || !row.prima_scadenza || row.disdetta_il || row.recesso_comunicato_il) return null;
  if (row.stato !== "firmato" && row.stato !== "registrato") return null;
  const deadline = ownerNoticeDeadline(row.prima_scadenza);
  return deadline >= today ? deadline : null;
};

/**
 * `studentPhotoUrls`: storage path -> signed URL, made in one batch by the
 * caller (RMY-17). Without it (CSV export) no photo is returned. The stored
 * value is a private path ("<user uuid>/<file>.jpg"), never a usable URL, so
 * it must not be sent as is: the image was broken and the student's id leaked.
 */
const toContract = (row: ContractRow, today: string, studentPhotoUrls?: Map<string, string>): OwnerContractItem => ({
  id: row.id,
  status: row.stato,
  group: groupOf(row, today),
  roomId: row.stanza_id,
  roomTitle: row.stanza?.titolo ?? "",
  roomAddress: roomAddress(row.stanza),
  studentName: tenantName(row),
  studentPhotoUrl: (row.studente?.foto_profilo && studentPhotoUrls?.get(row.studente.foto_profilo)) || null,
  studentUniversity: row.studente?.universita?.nome ?? null,
  studentCourse: row.studente?.corso_di_studio ?? null,
  conversationId: row.conversazione_id,
  startDate: row.data_inizio,
  endDate: row.data_fine,
  months: monthsBetween(row.data_inizio, row.data_fine),
  monthlyRent: Number(row.canone_mensile),
  deposit: row.deposito == null ? null : Number(row.deposito),
  signatureRequestedAt: row.firma_richiesta_at,
  signedOn: row.firmato_il,
  registeredOn: row.registrato_il,
  registrationReference: row.estremi_registrazione,
  registrationDeadline: registrationDeadlineOf(row),
  endedOn: row.concluso_il,
  createdAt: row.created_at,
  firstTerm: row.prima_scadenza,
  effectiveEnd: row.data_fine_effettiva,
  withdrawalOn: row.recesso_comunicato_il,
  noticeOn: row.disdetta_il,
  noticeReason: row.disdetta_motivo,
  noticeDeadline: noticeDeadlineOf(row, today),
  type: row.tipo,
  regime: row.regime_canone,
  origin: row.origine,
  importStatus: row.stato_import,
  importNote: row.nota_admin_import,
  management: row.gestione,
  paymentMethod: row.metodo_pagamento,
});

function serverError(res: Response, label: string, error: unknown) {
  logger.error({ error: errorForLog(error) }, label);
  return res.status(500).json({ error: "Internal server error" });
}

/** Contracts are owner-only: checks `utenti.owner` (mount after requireAuth). */
export async function requireOwnerAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  const { userId } = req as AuthenticatedRequest;
  const { data, error } = await supabaseAdmin.from("utenti").select("owner").eq("id", userId).maybeSingle();
  if (error) {
    serverError(res, "Error checking owner account:", error);
    return;
  }
  if (data?.owner !== true) {
    res.status(403).json({ error: "Not authorized" });
    return;
  }
  next();
}

async function loadOwnerContracts(ownerId: string) {
  const { data, error } = await supabaseAdmin
    .from("contratti")
    .select(CONTRACT_SELECT)
    .eq("proprietario_id", ownerId)
    .order("data_inizio", { ascending: false });
  if (error) throw error;
  return (data ?? []) as unknown as ContractRow[];
}

// ===================== ROUTES =====================

/**
 * GET /api/owner/contracts
 * The owner's contracts, the accepted requests that still have no contract
 * ("Nuovo contratto" candidates) and how many rooms are published.
 */
router.get(API_ROUTE_PATHS.OWNER_CONTRACTS, requireAuth, requireOwnerAccount, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const today = todayIso();
  try {
    const [rows, accepted, rooms] = await Promise.all([
      loadOwnerContracts(userId),
      supabaseAdmin
        .from("conversazioni")
        .select(`
          id,
          stanza_id,
          stanza:stanza_id!inner(titolo, indirizzo, citta, prezzo, disponibile_da, disponibile_a, proprietario_id),
          studente:studente_id(nome_utente, nome, cognome)
        `)
        .eq("stato_richiesta", "accettata")
        .eq("stanza.proprietario_id", userId),
      supabaseAdmin
        .from("stanze")
        .select("id", { count: "exact", head: true })
        .eq("proprietario_id", userId)
        .eq("attiva", true),
    ]);
    if (accepted.error) throw accepted.error;
    if (rooms.error) throw rooms.error;

    const withContract = new Set(
      rows.filter((row) => row.stato !== "annullato" && row.conversazione_id != null).map((row) => row.conversazione_id),
    );
    type AcceptedRow = {
      id: number;
      stanza_id: number;
      stanza: (RoomRow & { prezzo?: number | string | null; disponibile_da?: string | null; disponibile_a?: string | null }) | null;
      studente: PersonRow;
    };
    const candidates = ((accepted.data ?? []) as unknown as AcceptedRow[])
      .filter((row) => !withContract.has(row.id))
      .map((row) => ({
        conversationId: row.id,
        roomId: row.stanza_id,
        roomTitle: row.stanza?.titolo ?? "",
        roomAddress: roomAddress(row.stanza),
        studentName: displayName(row.studente),
        suggestedMonthlyRent: Number(row.stanza?.prezzo ?? 0),
        suggestedStartDate: row.stanza?.disponibile_da ?? null,
        suggestedEndDate: row.stanza?.disponibile_a ?? null,
      }));

    // Every student photo signed in one storage request (RMY-17).
    const studentPhotoUrls = await signedProfilePhotoUrls(rows.map((row) => row.studente?.foto_profilo));

    return res.json(
      ListOwnerContractsResponse.parse({
        contracts: rows.map((row) => toContract(row, today, studentPhotoUrls)),
        candidates,
        publishedRooms: rooms.count ?? 0,
        today,
      }),
    );
  } catch (error) {
    return serverError(res, "Error listing contracts:", error);
  }
});

/**
 * GET /api/owner/contracts/export
 * CSV for the accountant (semicolon separated, UTF-8 with BOM so Excel in
 * Italian opens it correctly). Cancelled contracts are left out.
 */
router.get(API_ROUTE_PATHS.OWNER_CONTRACTS_EXPORT, requireAuth, requireOwnerAccount, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const today = todayIso();
  try {
    const rows = (await loadOwnerContracts(userId)).filter((row) => row.stato !== "annullato");
    const statusLabel: Record<ContractStatus, string> = {
      bozza: "Bozza",
      in_attesa_firma: "In attesa di firma",
      firmato: "Firmato, da registrare",
      in_attesa_attestazione: "Firmato, in attesa di attestazione",
      registrato: "Registrato",
      rinnovato: "Rinnovato",
      concluso: "Concluso",
      annullato: "Annullato",
    };
    const cell = (value: string | number | null | undefined) => {
      const text = value == null ? "" : String(value);
      // Quote every cell; neutralise spreadsheet formulas (=, +, -, @).
      const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const money = (value: number | null) => (value == null ? "" : value.toFixed(2).replace(".", ","));
    const header = [
      "Stanza",
      "Indirizzo",
      "Studente",
      "Inizio",
      "Fine",
      "Mesi",
      "Canone mensile (EUR)",
      "Deposito (EUR)",
      "Stato",
      "Firmato il",
      "Registrato il",
      "Estremi registrazione",
      "Concluso il",
    ];
    const lines = rows.map((row) => {
      const contract = toContract(row, today);
      return [
        contract.roomTitle,
        contract.roomAddress,
        contract.studentName,
        contract.startDate,
        contract.effectiveEnd ?? contract.endDate,
        contract.months,
        money(contract.monthlyRent),
        money(contract.deposit),
        statusLabel[contract.status],
        contract.signedOn,
        contract.registeredOn,
        contract.registrationReference,
        contract.endedOn,
      ]
        .map(cell)
        .join(";");
    });
    const csv = `﻿${[header.map(cell).join(";"), ...lines].join("\r\n")}\r\n`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${EXPORT_FILE_NAME}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.send(csv);
  } catch (error) {
    return serverError(res, "Error exporting contracts:", error);
  }
});

/**
 * POST /api/admin/contracts { conversationId, deposit }
 * Roomly prepares the contract from an accepted request ("Contratto preparato
 * da Roomly"). Dates, rent and type come from the proposal both people
 * accepted in the chat, never typed here. It is refused until the student
 * chose deposit or guarantee and the documents the type needs are in:
 * the approved declaration (transitorio studenti) or the need PDF
 * (transitorio ordinario).
 */
router.post(FLOW_ROUTE_PATHS.ADMIN_CONTRACT_CREATE, requireAuth, requireAdmin, messageLimiter, async (req, res) => {
  const body = CreateOwnerContractBody.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "Invalid contract data" });

  try {
    const { data: conversation, error: conversationError } = await supabaseAdmin
      .from("conversazioni")
      .select("id, stanza_id, studente_id, stato_richiesta, copertura, stanza:stanza_id(proprietario_id, regime_canone)")
      .eq("id", body.data.conversationId)
      .maybeSingle();
    if (conversationError) throw conversationError;
    const request = conversation as unknown as {
      id: number;
      stanza_id: number;
      studente_id: string | null;
      stato_richiesta: string;
      copertura: CoverageChoice | null;
      stanza: { proprietario_id: string; regime_canone: RentRegime } | null;
    } | null;
    if (!request?.stanza || !request.studente_id) return res.status(404).json({ error: "Request not found" });
    if (request.stato_richiesta !== "accettata") return res.status(409).json({ error: "Request is not accepted" });

    const state = await loadRequestFlowState(request.id);
    const blocked = contractBlockedReason(state, request.copertura != null);
    if (blocked) return res.status(409).json({ error: "The contract cannot be prepared yet", code: blocked });
    const proposal = state.accepted!;
    // One running rental per student: no new contract while another is active.
    if (await studentHasActiveContract(request.studente_id)) {
      return res.status(409).json({ error: ACTIVE_CONTRACT_ERROR });
    }

    const type = proposal.tipo_derivato;
    const { data, error } = await supabaseAdmin
      .from("contratti")
      .insert({
        stanza_id: request.stanza_id,
        proprietario_id: request.stanza.proprietario_id,
        studente_id: request.studente_id,
        conversazione_id: request.id,
        proposta_id: proposal.id,
        tipo: type,
        regime_canone: type === "libero_4_4" ? "libero" : "concordato",
        data_inizio: proposal.data_inizio,
        data_fine: proposal.data_fine,
        // 4+4: the accepted end date is the first term.
        prima_scadenza: type === "libero_4_4" ? proposal.data_fine : null,
        canone_mensile: Number(proposal.canone_mensile),
        esigenza_parte: proposal.esigenza_parte,
        esigenza_motivo: proposal.esigenza_motivo,
        esigenza_dettaglio: proposal.esigenza_dettaglio,
        // Student contract: residence and university come from the approved declaration.
        inquilino_comune_residenza: type === "transitorio_studenti" ? state.declaration?.comune_residenza ?? null : null,
        inquilino_universita: type === "transitorio_studenti" ? state.declaration?.universita ?? null : null,
        // With the guarantee there is no deposit.
        deposito: request.copertura === "garanzia" ? null : body.data.deposit ?? null,
      })
      .select("id")
      .single();
    if (error) {
      // Unique index: this request already has a live contract.
      if ((error as { code?: string }).code === "23505") {
        return res.status(409).json({ error: "This request already has a contract" });
      }
      throw error;
    }
    // The request's PDFs (need, enrolment certificate) now belong to the contract (kept with it).
    const { error: documentsError } = await supabaseAdmin
      .from(DOCUMENTS_TABLE)
      .update({ contratto_id: data.id })
      .eq("conversazione_id", request.id)
      .is("contratto_id", null);
    if (documentsError) logger.error({ error: errorForLog(documentsError) }, "Contract created but its request documents were not linked");
    await postSystemMessage(request.id, null, CONTRACT_SYSTEM_MESSAGES.prepared);
    return res.status(201).json({ id: data.id });
  } catch (error) {
    return serverError(res, "Error creating contract:", error);
  }
});

/**
 * POST /api/admin/contracts/:id/status
 * Roomly moves a contract to its next step (sent for signature, signed,
 * registered with the Agenzia delle Entrate, ended, cancelled). Each action
 * only applies from the statuses listed in TRANSITIONS; anything else is a 409.
 */
const TRANSITIONS: Record<z.infer<typeof UpdateOwnerContractStatusBody>["action"], { from: ContractStatus[]; to: ContractStatus }> = {
  send_for_signature: { from: ["bozza"], to: "in_attesa_firma" },
  // A canone concordato contract of the new flow waits for the attestazione first (see signedStepOf).
  mark_signed: { from: ["bozza", "in_attesa_firma"], to: "firmato" },
  mark_registered: { from: ["firmato"], to: "registrato" },
  mark_ended: { from: [...SIGNED_CONTRACT_STATUSES], to: "concluso" },
  cancel: { from: ["bozza", "in_attesa_firma"], to: "annullato" },
};

/**
 * Step after the signature: canone concordato contracts prepared from an
 * accepted proposal wait for the attestazione di rispondenza (uploaded by
 * Roomly, routes/native-flow.ts). Contracts made before this flow and 4+4
 * contracts go straight to "firmato".
 */
const signedStepOf = (contract: { tipo: ContractType; proposta_id: number | null }): ContractStatus =>
  contract.proposta_id != null && contract.tipo !== "libero_4_4" ? "in_attesa_attestazione" : "firmato";

/** System message posted in the chat for each step, so both people see it. */
const TRANSITION_MESSAGES: Partial<Record<keyof typeof TRANSITIONS, string>> = {
  send_for_signature: CONTRACT_SYSTEM_MESSAGES.toSign,
  mark_signed: CONTRACT_SYSTEM_MESSAGES.signed,
  mark_registered: CONTRACT_SYSTEM_MESSAGES.registered,
};

router.post(FLOW_ROUTE_PATHS.ADMIN_CONTRACT_STATUS, requireAuth, requireAdmin, messageLimiter, async (req, res) => {
  const id = IdParam.safeParse(req.params.id);
  const body = UpdateOwnerContractStatusBody.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: "Invalid request" });

  const { action, date, registrationReference } = body.data;
  const today = todayIso();
  const transition = TRANSITIONS[action];

  const update: Record<string, string | null> = { stato: transition.to, updated_at: new Date().toISOString() };
  if (action === "send_for_signature") update.firma_richiesta_at = new Date().toISOString();
  if (action === "mark_signed" || action === "mark_registered" || action === "mark_ended") {
    if (!date) return res.status(400).json({ error: "Date is required" });
    // Signing, registration and the keys being handed back are recorded once
    // they happened: today or earlier, never in the future.
    if (date > today) return res.status(400).json({ error: "Date cannot be in the future" });
  }
  if (action === "mark_signed") update.firmato_il = date!;
  if (action === "mark_registered") {
    update.registrato_il = date!;
    update.estremi_registrazione = registrationReference?.trim() || null;
  }
  if (action === "mark_ended") update.concluso_il = date!;

  try {
    const { data: contract, error: contractError } = await supabaseAdmin
      .from("contratti")
      .select("studente_id, proprietario_id, conversazione_id, tipo, proposta_id")
      .eq("id", id.data)
      .maybeSingle();
    if (contractError) throw contractError;
    if (!contract) return res.status(404).json({ error: "Contract not found" });
    if (action === "mark_signed") update.stato = signedStepOf(contract as { tipo: ContractType; proposta_id: number | null });
    // Signing makes the contract active: the student must not have another one running.
    if (action === "mark_signed" && contract.studente_id && (await studentHasActiveContract(contract.studente_id, id.data))) {
      return res.status(409).json({ error: ACTIVE_CONTRACT_ERROR });
    }

    const { data, error } = await supabaseAdmin
      .from("contratti")
      .update(update)
      .eq("id", id.data)
      .in("stato", transition.from)
      .select("id, stanza_id");
    if (error) throw error;
    if (!data?.length) return res.status(409).json({ error: "Contract cannot change to this step" });

    // An ended contract frees the room, so it can be rented again and the
    // student can accept another room. RM006 = the room was already freed.
    if (action === "mark_ended") {
      const releaseError = await releaseRoom(data[0].stanza_id, contract.proprietario_id);
      if (releaseError && releaseError.code !== "RM006") {
        logger.error({ error: errorForLog(releaseError) }, "Contract ended but the room could not be freed");
      }
    }
    const message =
      action === "mark_signed" && update.stato === "in_attesa_attestazione" ? CONTRACT_SYSTEM_MESSAGES.signedAwaitingAttestation : TRANSITION_MESSAGES[action];
    if (message && contract.conversazione_id != null) await postSystemMessage(contract.conversazione_id, null, message);
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error updating contract:", error);
  }
});

/**
 * POST /api/admin/contracts/:id/move-in
 * Roomly confirms the student moved in: the first month, held since the
 * signature, goes to the owner minus €60/€99.
 */
router.post(FLOW_ROUTE_PATHS.ADMIN_CONTRACT_MOVE_IN, requireAuth, requireAdmin, messageLimiter, async (req, res) => {
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid request" });
  try {
    const { data: contract, error } = await supabaseAdmin
      .from("contratti")
      .select("id, stato, conversazione_id, ingresso_confermato_il, proprietario:proprietario_id(stripe_account_id)")
      .eq("id", id.data)
      .maybeSingle();
    if (error) throw error;
    const row = contract as unknown as {
      id: number;
      stato: ContractStatus;
      conversazione_id: number | null;
      ingresso_confermato_il: string | null;
      proprietario: { stripe_account_id: string | null } | null;
    } | null;
    if (!row) return res.status(404).json({ error: "Contract not found" });
    if (!SIGNED_STATUSES.includes(row.stato)) return res.status(409).json({ error: "Contract is not signed" });
    if (row.ingresso_confermato_il) return res.status(409).json({ error: "Move-in already confirmed" });

    const { data: payment, error: paymentError } = await supabaseAdmin
      .from("pagamenti")
      .select("id, canone, trattenuta_proprietario, stato, stripe_payment_intent_id")
      .eq("contratto_id", row.id)
      .eq("tipo", "firma")
      .neq("stato", "annullato")
      .maybeSingle();
    if (paymentError) throw paymentError;
    if (!payment || payment.stato !== "pagato") return res.status(409).json({ error: "The signing payment is not paid" });
    const ownerAccount = row.proprietario?.stripe_account_id;
    if (!ownerAccount) return res.status(409).json({ error: "The owner has not set up payouts yet" });
    if (!payment.stripe_payment_intent_id) return res.status(409).json({ error: "Payment has no Stripe reference" });

    const transfer = await transferToOwner({
      amountEuro: Number(payment.canone) - Number(payment.trattenuta_proprietario),
      destinationAccount: ownerAccount,
      paymentIntentId: payment.stripe_payment_intent_id,
      transferGroup: `contratto_${row.id}`,
      idempotencyKey: `first-month-${payment.id}`,
    });
    const now = new Date().toISOString();
    const [paymentUpdate, contractUpdate] = await Promise.all([
      supabaseAdmin
        .from("pagamenti")
        .update({ stato: "trasferito", stripe_transfer_id: transfer.id, trasferito_at: now, updated_at: now })
        .eq("id", payment.id),
      supabaseAdmin.from("contratti").update({ ingresso_confermato_il: todayIso(), updated_at: now }).eq("id", row.id),
    ]);
    if (paymentUpdate.error) throw paymentUpdate.error;
    if (contractUpdate.error) throw contractUpdate.error;
    if (row.conversazione_id != null) await postSystemMessage(row.conversazione_id, null, CONTRACT_SYSTEM_MESSAGES.movedIn);
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error confirming move-in:", error);
  }
});

/**
 * GET /api/admin/contracts
 * Roomly's desk: accepted requests waiting for a contract and every live contract.
 */
router.get(FLOW_ROUTE_PATHS.ADMIN_CONTRACTS, requireAuth, requireAdmin, async (_req, res) => {
  try {
    const [requestsResult, contractsResult, paymentsResult] = await Promise.all([
      supabaseAdmin
        .from("conversazioni")
        .select(`
          id, copertura,
          stanza:stanza_id(titolo, indirizzo, citta, proprietario:proprietario_id(nome_utente, nome, cognome)),
          studente:studente_id(nome_utente, nome, cognome)
        `)
        .eq("stato_richiesta", "accettata")
        .order("deciso_at", { ascending: false })
        .limit(ADMIN_LIST_LIMIT),
      supabaseAdmin
        .from("contratti")
        .select(`
          id, conversazione_id, stato, data_inizio, data_fine, canone_mensile, ingresso_confermato_il,
          tipo, regime_canone, data_fine_effettiva, recesso_comunicato_il, disdetta_il, disdetta_motivo,
          stanza:stanza_id(titolo),
          studente:studente_id(nome_utente, nome, cognome),
          proprietario:proprietario_id(nome_utente, nome, cognome)
        `)
        .in("stato", [...ADMIN_LIVE_STATUSES])
        // Imported contracts skip signing and move-in: they are reviewed in their own list.
        .eq("origine", "roomly")
        .order("data_inizio", { ascending: true })
        .limit(ADMIN_LIST_LIMIT),
      supabaseAdmin.from("pagamenti").select("contratto_id").eq("tipo", "firma").in("stato", ["pagato", "trasferito"]),
    ]);
    if (requestsResult.error) throw requestsResult.error;
    if (contractsResult.error) throw contractsResult.error;
    if (paymentsResult.error) throw paymentsResult.error;

    type AdminContractRow = {
      id: number;
      conversazione_id: number | null;
      stato: ContractStatus;
      data_inizio: string;
      data_fine: string;
      canone_mensile: number | string;
      ingresso_confermato_il: string | null;
      tipo: ContractType;
      regime_canone: RentRegime;
      data_fine_effettiva: string | null;
      recesso_comunicato_il: string | null;
      disdetta_il: string | null;
      disdetta_motivo: string | null;
      stanza: RoomRow;
      studente: PersonRow;
      proprietario: PersonRow;
    };
    type AdminRequestRow = {
      id: number;
      copertura: CoverageChoice | null;
      stanza: (RoomRow & { proprietario?: PersonRow }) | null;
      studente: PersonRow;
    };
    const contracts = (contractsResult.data ?? []) as unknown as AdminContractRow[];
    const withContract = new Set(contracts.map((row) => row.conversazione_id));
    const paid = new Set((paymentsResult.data ?? []).map((row) => row.contratto_id as number));
    const waiting = ((requestsResult.data ?? []) as unknown as AdminRequestRow[]).filter((row) => !withContract.has(row.id));
    // Proposals, declarations and PDFs of every waiting request in three queries.
    const flowStates = await loadRequestFlowStates(waiting.map((row) => row.id));

    return res.json(
      AdminContractsResponse.parse({
        requests: waiting.map((row) => {
          const state = flowStates.get(row.id);
          return {
            conversationId: row.id,
            roomTitle: row.stanza?.titolo ?? "",
            roomAddress: roomAddress(row.stanza),
            studentName: displayName(row.studente),
            ownerName: displayName(row.stanza?.proprietario, OWNER_FALLBACK_NAME),
            coverage: row.copertura,
            proposal: state?.accepted ? toProposal(state.accepted, null) : null,
            declaration: state?.declaration ? toDeclarationStatus(state.declaration) : null,
            documents: (state?.documents ?? []).map((doc) => ({ id: doc.id, kind: doc.tipo, createdAt: doc.created_at })),
            blockedReason: state
              ? contractBlockedReason(state, row.copertura != null)
              : row.copertura ? "proposal_missing" : "coverage_missing",
          };
        }),
        contracts: contracts.map((row) => ({
          id: row.id,
          status: row.stato,
          roomTitle: row.stanza?.titolo ?? "",
          studentName: displayName(row.studente),
          ownerName: displayName(row.proprietario, OWNER_FALLBACK_NAME),
          startDate: row.data_inizio,
          endDate: row.data_fine,
          monthlyRent: Number(row.canone_mensile),
          signingPaid: paid.has(row.id),
          movedInOn: row.ingresso_confermato_il,
          type: row.tipo,
          regime: row.regime_canone,
          effectiveEnd: row.data_fine_effettiva,
          withdrawalOn: row.recesso_comunicato_il,
          noticeOn: row.disdetta_il,
          noticeReason: row.disdetta_motivo,
        })),
        paymentsEnabled: stripeEnabled(),
      }),
    );
  } catch (error) {
    return serverError(res, "Error listing admin contracts:", error);
  }
});

// ===================== STUDENT SIDE ("Il mio contratto") =====================

type StudentContractRow = {
  id: number;
  conversazione_id: number | null;
  proprietario_id: string;
  data_inizio: string;
  data_fine: string;
  canone_mensile: number | string;
  deposito: number | string | null;
  stato: ContractStatus;
  firma_richiesta_at: string | null;
  firmato_il: string | null;
  registrato_il: string | null;
  concluso_il: string | null;
  ingresso_confermato_il: string | null;
  origine: "roomly" | "importato";
  gestione: boolean;
  tipo: ContractType;
  prima_scadenza: string | null;
  data_fine_effettiva: string | null;
  recesso_comunicato_il: string | null;
  stanza?: RoomRow & { garanzia_modalita?: ListingDepositMode | null };
  proprietario?: PersonRow;
};

type StudentRequestRow = {
  id: number;
  stato_richiesta: (typeof STUDENT_OPEN_REQUEST_STATUSES)[number];
  created_at: string;
  deciso_at: string | null;
  copertura: CoverageChoice | null;
  stanza?: (RoomRow & { proprietario_id?: string | null; proprietario?: PersonRow; garanzia_modalita?: ListingDepositMode | null }) | null;
};

// Only what the student needs: no registration details (owner bookkeeping),
// no other student's data. Owner name and photo are the ones the chat already shows.
const STUDENT_CONTRACT_SELECT = `
  id,
  conversazione_id,
  proprietario_id,
  data_inizio,
  data_fine,
  canone_mensile,
  deposito,
  stato,
  firma_richiesta_at,
  firmato_il,
  registrato_il,
  concluso_il,
  ingresso_confermato_il,
  origine,
  gestione,
  tipo,
  prima_scadenza,
  data_fine_effettiva,
  recesso_comunicato_il,
  stanza:stanza_id(titolo, indirizzo, citta, garanzia_modalita),
  proprietario:proprietario_id(nome_utente, nome, cognome, foto_profilo)
`;

const STUDENT_REQUEST_SELECT = `
  id,
  stato_richiesta,
  created_at,
  deciso_at,
  copertura,
  stanza:stanza_id(titolo, indirizzo, citta, garanzia_modalita, proprietario_id, proprietario:proprietario_id(nome_utente, nome, cognome, foto_profilo))
`;

/**
 * A contract imported by an owner names its tenant by email. When that person
 * signs in to Roomly with the same, confirmed email (a student account), the
 * contract is linked to them, so they see it and, with "Gestione Roomly", pay
 * the rent here. Only contracts with no account yet are linked, never moved.
 */
async function linkImportedContracts(userId: string, email: string | undefined) {
  if (!email) return;
  const { data: waiting, error } = await supabaseAdmin
    .from("contratti")
    .select("id")
    .is("studente_id", null)
    .eq("origine", "importato")
    .eq("inquilino_email", email.trim().toLowerCase())
    .neq("stato", "annullato");
  if (error) throw error;
  if (!waiting?.length) return;
  // Only a confirmed email proves the person owns the address the owner wrote.
  const [{ data: authUser, error: authError }, { data: account, error: accountError }] = await Promise.all([
    supabaseAdmin.auth.admin.getUserById(userId),
    supabaseAdmin.from("utenti").select("owner").eq("id", userId).maybeSingle(),
  ]);
  if (authError) throw authError;
  if (accountError) throw accountError;
  if (!authUser.user?.email_confirmed_at || account?.owner === true) return;
  const { error: linkError } = await supabaseAdmin
    .from("contratti")
    .update({ studente_id: userId, updated_at: new Date().toISOString() })
    .in("id", waiting.map((row) => row.id))
    .is("studente_id", null);
  if (linkError) throw linkError;
}

/** Signed and over: ended by the owner, or past its end date. */
const isPastContract = (row: StudentContractRow, today: string) =>
  row.stato === "concluso" || (SIGNED_STATUSES.includes(row.stato) && endOf(row) < today);

/** Stage of a live contract: to sign, waiting for the move-in day, or running. */
const contractStage = (row: StudentContractRow, today: string): StudentContractStage => {
  if (!SIGNED_STATUSES.includes(row.stato)) return "sign";
  return today <= row.data_inizio ? "move_in" : "stay";
};

/** 1-based month of the stay on `today`, kept between 1 and the contract length. */
const currentMonthOf = (start: string, today: string, months: number) => {
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ty, tm, td] = today.split("-").map(Number);
  const elapsed = (ty - sy) * 12 + (tm - sm) - (td < sd ? 1 : 0);
  return Math.min(months, Math.max(1, elapsed + 1));
};

/**
 * GET /api/me/contract
 * The signed-in student's open rentals (requests still in play and live
 * contracts, the most advanced first) and their past contracts. Read-only:
 * every row is filtered on the caller's own id, so nobody can read another
 * student's contract.
 */
router.get(API_ROUTE_PATHS.ME_CONTRACT, requireAuth, chatReadLimiter, async (req, res) => {
  const { userId, userEmail } = req as AuthenticatedRequest;
  const today = todayIso();
  try {
    await linkImportedContracts(userId, userEmail);
    const [contractsResult, requestsResult] = await Promise.all([
      supabaseAdmin
        .from("contratti")
        .select(STUDENT_CONTRACT_SELECT)
        .eq("studente_id", userId)
        .neq("stato", "annullato")
        .order("data_inizio", { ascending: true }),
      supabaseAdmin
        .from("conversazioni")
        .select(STUDENT_REQUEST_SELECT)
        .eq("studente_id", userId)
        .in("stato_richiesta", [...STUDENT_OPEN_REQUEST_STATUSES])
        .order("updated_at", { ascending: false }),
    ]);
    if (contractsResult.error) throw contractsResult.error;
    if (requestsResult.error) throw requestsResult.error;

    const contracts = (contractsResult.data ?? []) as unknown as StudentContractRow[];
    const requests = (requestsResult.data ?? []) as unknown as StudentRequestRow[];
    const requestById = new Map(requests.map((row) => [row.id, row]));
    // A request that already has a (not cancelled) contract is followed through the contract.
    const withContract = new Set(contracts.map((row) => row.conversazione_id).filter((id): id is number => id != null));

    // Verified badge per owner, looked up once each.
    const ownerIds = new Set<string>();
    for (const row of contracts) ownerIds.add(row.proprietario_id);
    for (const row of requests) if (row.stanza?.proprietario_id) ownerIds.add(row.stanza.proprietario_id);
    const [verifiedEntries, preApproved, paymentsResult] = await Promise.all([
      Promise.all([...ownerIds].map(async (id) => [id, await isUserVerified(id)] as const)),
      guaranteeApproved(userId),
      contracts.length
        ? supabaseAdmin
            .from("pagamenti")
            .select("contratto_id")
            .eq("tipo", "firma")
            .in("stato", ["pagato", "trasferito"])
            .in("contratto_id", contracts.map((row) => row.id))
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (paymentsResult.error) throw paymentsResult.error;
    const verified = new Map(verifiedEntries);
    // Proposals, declaration and PDFs of every open request in three queries.
    const flowStates = await loadRequestFlowStates([
      ...requests.map((row) => row.id),
      ...contracts.map((row) => row.conversazione_id).filter((id): id is number => id != null),
    ]);
    /** Fase B fields of a journey: agreed (or proposed) terms and what the student still has to send. */
    const flowOf = (conversationId: number | null, hasContract: boolean) => {
      const state = conversationId != null ? flowStates.get(conversationId) : undefined;
      const accepted = state?.accepted ?? null;
      const declaration = state?.declaration ?? null;
      const shown = (hasContract ? null : state?.pending) ?? accepted;
      return {
        proposal: shown ? toProposal(shown, "studente") : null,
        declaration: declaration ? toDeclarationStatus(declaration) : null,
        declarationNeeded:
          !hasContract && accepted?.tipo_derivato === "transitorio_studenti" && (!declaration || declaration.stato === "rifiutata"),
        needDocumentMissing:
          !hasContract &&
          accepted?.tipo_derivato === "transitorio_ordinario" &&
          accepted.esigenza_parte === "conduttore" &&
          !(state?.documents ?? []).some((doc) => doc.tipo === "esigenza"),
      };
    };
    const signingPaid = new Set((paymentsResult.data ?? []).map((row) => row.contratto_id as number));

    // Owner photos: foto_profilo is a path in the private bucket, so it is
    // turned into a short-lived signed URL (ONE storage request for all of
    // them). The raw path is never sent: it was a broken image and leaked the
    // owner's user id (RMY-17). Unsigned photos fall back to initials.
    const ownerPhotoUrls = await signedProfilePhotoUrls([
      ...contracts.map((row) => row.proprietario?.foto_profilo),
      ...requests.map((row) => row.stanza?.proprietario?.foto_profilo),
    ]);
    const ownerPhotoUrl = (path: string | null | undefined) => (path && ownerPhotoUrls.get(path)) || null;

    const liveJourneys: StudentJourneyItem[] = contracts
      .filter((row) => !isPastContract(row, today))
      .map((row) => {
        const stage = contractStage(row, today);
        const months = monthsBetween(row.data_inizio, row.data_fine);
        const request = row.conversazione_id != null ? requestById.get(row.conversazione_id) : undefined;
        return {
          stage,
          conversationId: row.conversazione_id,
          requestStatus: request?.stato_richiesta ?? null,
          requestedAt: request?.created_at ?? null,
          acceptedAt: request?.deciso_at ?? null,
          roomTitle: row.stanza?.titolo ?? "",
          roomAddress: roomAddress(row.stanza),
          ownerName: displayName(row.proprietario, OWNER_FALLBACK_NAME),
          ownerPhotoUrl: ownerPhotoUrl(row.proprietario?.foto_profilo),
          ownerVerified: verified.get(row.proprietario_id) ?? false,
          coverage: request?.copertura ?? null,
          coverageOptions: coverageOptionsFor(row.stanza?.garanzia_modalita, preApproved),
          ...flowOf(row.conversazione_id, true),
          contract: {
            id: row.id,
            status: row.stato,
            startDate: row.data_inizio,
            endDate: row.data_fine,
            months,
            currentMonth: stage === "stay" ? currentMonthOf(row.data_inizio, today, months) : null,
            monthlyRent: Number(row.canone_mensile),
            deposit: row.deposito == null ? null : Number(row.deposito),
            signatureRequestedAt: row.firma_richiesta_at,
            signedOn: row.firmato_il,
            registeredOn: row.registrato_il,
            signingPaid: signingPaid.has(row.id),
            movedInOn: row.ingresso_confermato_il,
            origin: row.origine,
            // Imported: only with "Gestione Roomly". Roomly contracts: after the move-in.
            rentOnRoomly: row.origine === "importato" ? row.gestione : row.ingresso_confermato_il != null,
            type: row.tipo,
            firstTerm: row.prima_scadenza,
            effectiveEnd: row.data_fine_effettiva,
            withdrawalOn: row.recesso_comunicato_il,
            canWithdraw: row.tipo === "libero_4_4" && SIGNED_STATUSES.includes(row.stato) && !row.recesso_comunicato_il,
          },
        };
      });

    const requestJourneys: StudentJourneyItem[] = requests
      .filter((row) => !withContract.has(row.id))
      .map((row) => ({
        // Accepted with no contract yet: the owner is preparing it.
        stage: row.stato_richiesta === "accettata" ? "sign" : "request",
        conversationId: row.id,
        requestStatus: row.stato_richiesta,
        requestedAt: row.created_at,
        acceptedAt: row.deciso_at,
        roomTitle: row.stanza?.titolo ?? "",
        roomAddress: roomAddress(row.stanza),
        ownerName: displayName(row.stanza?.proprietario, OWNER_FALLBACK_NAME),
        ownerPhotoUrl: ownerPhotoUrl(row.stanza?.proprietario?.foto_profilo),
        ownerVerified: row.stanza?.proprietario_id ? verified.get(row.stanza.proprietario_id) ?? false : false,
        coverage: row.copertura,
        coverageOptions: coverageOptionsFor(row.stanza?.garanzia_modalita, preApproved),
        ...flowOf(row.id, false),
        contract: null,
      }));

    // Stable sort: inside one stage, contracts (by start date) come before plain requests (newest first).
    const journeys = [...liveJourneys, ...requestJourneys]
      .sort((a, b) => STAGE_PRIORITY[a.stage] - STAGE_PRIORITY[b.stage])
      .slice(0, STUDENT_JOURNEYS_LIMIT);

    const pastContracts = contracts
      .filter((row) => isPastContract(row, today))
      .sort((a, b) => b.data_fine.localeCompare(a.data_fine))
      .slice(0, STUDENT_PAST_CONTRACTS_LIMIT)
      .map((row) => ({
        id: row.id,
        roomTitle: row.stanza?.titolo ?? "",
        roomAddress: roomAddress(row.stanza),
        startDate: row.data_inizio,
        endDate: endOf(row),
        endedOn: row.concluso_il,
      }));

    return res.json(StudentContractOverviewResponse.parse({ journeys, pastContracts, paymentsEnabled: stripeEnabled(), today }));
  } catch (error) {
    return serverError(res, "Error loading the student's contract:", error);
  }
});

export default router;
