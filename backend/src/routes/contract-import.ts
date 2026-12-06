import { createHash, randomUUID } from "node:crypto";
import { Router, raw, type IRouter, type Request, type Response } from "express";
import { z } from "zod";
import { requireAdmin, requireAuth, type AuthenticatedRequest } from "../middleware/auth.js";
import { chatReadLimiter, messageLimiter, photoUploadLimiter } from "../middleware/rateLimit.js";
import { supabaseAdmin } from "../lib/supabase-admin.js";
import { errorForLog, logger } from "../lib/logger.js";
import { stripeEnabled } from "../lib/stripe.js";
import { ALLOWED_ORIGINS } from "../lib/origins.js";
import { emailEnabled, importedContractEmail, sendEmail } from "../lib/email.js";
import { requireOwnerAccount } from "./contracts.js";
import {
  AddContractDocumentBody,
  AdminImportGuaranteeDecisionBody,
  AdminImportGuaranteesResponse,
  CONTRACT_CITY,
  CONTRACT_EVENT_KINDS,
  CONTRACT_FILE_MAX_BYTES,
  CONTRACT_FILE_MIME,
  CONTRACT_FILE_RETENTION_YEARS,
  CONTRACT_IMPORT_ROUTE_PATHS,
  ConcordatoListingData,
  GUARANTEE_ENABLED,
  IMPORT_FILE_KINDS,
  ImportContractBody,
  ImportContractResponse,
  ImportRoomsResponse,
  ListingConcordatoResponse,
  MONTHLY_MANAGEMENT_FEE_EUR,
  ORDINARY_TRANSITORY_MONTHS,
  OwnerContractDetailResponse,
  PENDING_CONTRACT_FILE_TTL_HOURS,
  REQUEST_DOCUMENT_RETENTION_MONTHS,
  SIGNED_CONTRACT_STATUSES,
  STUDENT_CONTRACT_MONTHS,
  SignedDocumentUrlResponse,
  UpdateListingConcordatoBody,
  UploadedContractFile,
  addMonthsIso,
  concordatoRentRange,
  contractMonths,
  deriveContractType,
  freeContractFirstTerm,
  italianCityName,
  type ContractDocumentKind,
  type ContractType,
  type ImportErrorCode,
  type RentRegime,
} from "@workspace/api-zod";

// Contracts the owner already signed and registered outside Roomly
// ("Importa contratto"), their documents and monthly payments, and the
// Napoli data of a listing. Team decisions of December 2026 (points 1–16,
// 19, 20b). Every route checks that the row belongs to the caller: owners
// only see their own rooms, contracts, files and payments.

// ===================== CONFIGURATION =====================

/** Private bucket of the contract PDFs (migration 025). */
const CONTRACTS_BUCKET = "contratti" as const;
const DOCUMENTS_TABLE = "contratti_documenti" as const;
/** A signed link to a contract PDF works this long (seconds). */
const DOCUMENT_URL_TTL_SECONDS = 60 as const;
/** Time zone that decides what "today" is. */
const TIME_ZONE = "Europe/Rome" as const;
/** How often the clean-up job runs (unused wizard files, files past retention). */
const FILE_JOB_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Most rows the clean-up job handles in one run. */
const FILE_JOB_BATCH = 200 as const;
/** Most rooms shown in step 2 of the wizard. */
const IMPORT_ROOMS_LIMIT = 200 as const;
/** Contract steps an owner may add documents to (an imported contract starts "registrato"). */
const LIVE_CONTRACT_STATUSES = SIGNED_CONTRACT_STATUSES;
/** Payment methods the owner marks as paid by hand. */
const MANUAL_PAYMENT_METHODS = ["bonifico", "contanti"] as const;
/** Every file kind that can be uploaded (wizard files + later documents). */
const UPLOAD_KINDS = [...new Set<string>([...IMPORT_FILE_KINDS, ...CONTRACT_EVENT_KINDS])] as ContractDocumentKind[];
/** Unique violation in Postgres. */
const PG_UNIQUE_VIOLATION = "23505" as const;

const router: IRouter = Router();
const IdParam = z.coerce.number().int().positive();

// ===================== HELPERS =====================

const todayIso = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

const appOrigin = () => ALLOWED_ORIGINS[0];

const addDays = (isoDate: string, days: number) => {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const monthStart = (isoDate: string) => `${isoDate.slice(0, 7)}-01`;

function serverError(res: Response, label: string, error: unknown) {
  logger.error({ error: errorForLog(error) }, label);
  return res.status(500).json({ error: "Internal server error" });
}

/** An error the page turns into a friendly message (code → text in i18n-contract-import). */
function importError(res: Response, status: number, code: ImportErrorCode, extra: Record<string, number> = {}) {
  return res.status(status).json({ error: code, code, ...extra });
}

type DocumentRow = {
  id: number;
  contratto_id: number | null;
  proprietario_id: string;
  tipo: ContractDocumentKind;
  percorso: string;
  efficacia_dal: string | null;
  created_at: string;
};

const toDocument = (row: DocumentRow) => ({
  id: row.id,
  kind: row.tipo,
  effectiveDate: row.efficacia_dal,
  createdAt: row.created_at,
});

/** Removes stored files; a failure is logged, the rows are handled by the caller. */
async function removeFiles(paths: string[]) {
  if (!paths.length) return;
  const { error } = await supabaseAdmin.storage.from(CONTRACTS_BUCKET).remove(paths);
  if (error) logger.error({ error: errorForLog(error) }, "Could not remove contract files");
}

/** Owner's display name for the tenant email. */
async function ownerDisplayName(ownerId: string) {
  const { data } = await supabaseAdmin.from("utenti").select("nome, cognome, nome_utente").eq("id", ownerId).maybeSingle();
  const full = `${data?.nome ?? ""} ${data?.cognome ?? ""}`.trim();
  return full || data?.nome_utente || "Il proprietario";
}

type RoomRow = {
  id: number;
  titolo: string;
  indirizzo: string | null;
  citta: string | null;
  attiva: boolean;
  stato: string;
  regime_canone: RentRegime;
  dati_concordato: unknown;
};

/** Saved Napoli data, or null when missing or not valid any more. */
const parseConcordato = (value: unknown) => {
  const parsed = ConcordatoListingData.safeParse(value);
  return parsed.success ? parsed.data : null;
};

/** The owner's room, or null. */
async function loadOwnerRoom(ownerId: string, roomId: number) {
  const { data, error } = await supabaseAdmin
    .from("stanze")
    .select("id, titolo, indirizzo, citta, attiva, stato, regime_canone, dati_concordato")
    .eq("id", roomId)
    .eq("proprietario_id", ownerId)
    .maybeSingle();
  if (error) throw error;
  return (data as RoomRow | null) ?? null;
}

/** The owner's contract (any status), or null. */
async function loadOwnerContract(ownerId: string, contractId: number) {
  const { data, error } = await supabaseAdmin
    .from("contratti")
    .select("id, stanza_id, tipo, regime_canone, origine, stato, data_inizio, data_fine, canone_mensile, metodo_pagamento, giorno_pagamento")
    .eq("id", contractId)
    .eq("proprietario_id", ownerId)
    .maybeSingle();
  if (error) throw error;
  return data as {
    id: number;
    stanza_id: number;
    tipo: ContractType;
    regime_canone: RentRegime;
    origine: "roomly" | "importato";
    stato: string;
    data_inizio: string;
    data_fine: string;
    canone_mensile: number | string;
    metodo_pagamento: string | null;
    giorno_pagamento: number | null;
  } | null;
}

/** Creates the monthly rows from `from` to the contract end (SQL function of migration 025). Also used by the 4+4 renewal job. */
export async function generatePayments(contractId: number, from: string) {
  const { error } = await supabaseAdmin.rpc("genera_rate_contratto", {
    p_contratto: contractId,
    p_dal: from,
    p_oggi: todayIso(),
    p_trattenuta: MONTHLY_MANAGEMENT_FEE_EUR,
  });
  if (error) throw error;
}

/**
 * Cancels the rent rows still waiting from `fromMonth` on. Rows with an open
 * Stripe checkout are left alone: the student may be paying right now.
 */
async function cancelWaitingPayments(contractId: number, fromMonth: string) {
  const { error } = await supabaseAdmin
    .from("pagamenti")
    .update({ stato: "annullato", updated_at: new Date().toISOString() })
    .eq("contratto_id", contractId)
    .eq("tipo", "affitto")
    .eq("stato", "in_attesa")
    .is("stripe_checkout_session_id", null)
    .gte("mese", fromMonth);
  if (error) throw error;
}

/** Wizard files of the owner not attached to a contract yet, by id. */
async function loadPendingFiles(ownerId: string, ids: number[]) {
  if (!ids.length) return new Map<number, DocumentRow>();
  const { data, error } = await supabaseAdmin
    .from(DOCUMENTS_TABLE)
    .select("id, contratto_id, proprietario_id, tipo, percorso, efficacia_dal, created_at")
    .eq("proprietario_id", ownerId)
    .is("contratto_id", null)
    .in("id", ids);
  if (error) throw error;
  return new Map(((data ?? []) as DocumentRow[]).map((row) => [row.id, row]));
}

// ===================== FILES =====================

/**
 * POST /api/owner/contracts/files?kind=contratto   (body: the PDF bytes)
 * Stores one PDF of the wizard (or of "Aggiungi documento"). The same file
 * already used in a contract of this owner is a duplicate (point 14); the
 * same file uploaded again before confirming returns the earlier upload.
 */
router.post(
  CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_FILES,
  requireAuth,
  requireOwnerAccount,
  photoUploadLimiter,
  raw({ type: () => true, limit: CONTRACT_FILE_MAX_BYTES }),
  async (req: Request, res: Response) => {
    const { userId } = req as AuthenticatedRequest;
    const kind = z.enum(UPLOAD_KINDS as [ContractDocumentKind, ...ContractDocumentKind[]]).safeParse(req.query.kind);
    const file = Buffer.isBuffer(req.body) ? req.body : null;
    // The signature, not the Content-Type, says it is a PDF.
    if (!kind.success || !file || file.length === 0 || file.subarray(0, 5).toString("latin1") !== "%PDF-") {
      return res.status(400).json({ error: "Upload a PDF file" });
    }

    try {
      const sha256 = createHash("sha256").update(file).digest("hex");
      const { data: existing, error: existingError } = await supabaseAdmin
        .from(DOCUMENTS_TABLE)
        .select("id, contratto_id, dimensione")
        .eq("proprietario_id", userId)
        .eq("sha256", sha256)
        .maybeSingle();
      if (existingError) throw existingError;
      if (existing?.contratto_id) {
        return importError(res, 409, "duplicate_file", { existingContractId: existing.contratto_id as number });
      }
      if (existing) {
        // Same file picked again in the wizard: reuse it with the new role.
        const { error } = await supabaseAdmin.from(DOCUMENTS_TABLE).update({ tipo: kind.data }).eq("id", existing.id);
        if (error) throw error;
        return res.status(201).json(UploadedContractFile.parse({ id: existing.id, kind: kind.data, size: existing.dimensione }));
      }

      const path = `${userId}/${randomUUID()}.pdf`;
      const { error: uploadError } = await supabaseAdmin.storage.from(CONTRACTS_BUCKET).upload(path, file, { contentType: CONTRACT_FILE_MIME });
      if (uploadError) throw uploadError;
      const { data: row, error } = await supabaseAdmin
        .from(DOCUMENTS_TABLE)
        .insert({ proprietario_id: userId, tipo: kind.data, percorso: path, sha256, dimensione: file.length })
        .select("id")
        .single();
      if (error) {
        await removeFiles([path]);
        if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION) return importError(res, 409, "duplicate_file");
        throw error;
      }
      return res.status(201).json(UploadedContractFile.parse({ id: row.id, kind: kind.data, size: file.length }));
    } catch (error) {
      return serverError(res, "Error uploading contract file:", error);
    }
  },
);

/** DELETE /api/owner/contracts/files/:fileId - removes a wizard file not used yet. */
router.delete(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_FILE_BY_ID, requireAuth, requireOwnerAccount, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const fileId = IdParam.safeParse(req.params.fileId);
  if (!fileId.success) return res.status(400).json({ error: "Invalid file" });
  try {
    const pending = (await loadPendingFiles(userId, [fileId.data])).get(fileId.data);
    if (!pending) return res.status(404).json({ error: "File not found" });
    const { error } = await supabaseAdmin.from(DOCUMENTS_TABLE).delete().eq("id", pending.id).is("contratto_id", null);
    if (error) throw error;
    await removeFiles([pending.percorso]);
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error removing contract file:", error);
  }
});

// ===================== LISTING DATA (regime + Napoli) =====================

/** GET /api/owner/listings/:id/concordato */
router.get(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_LISTING_CONCORDATO, requireAuth, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid listing" });
  try {
    const { data, error } = await supabaseAdmin
      .from("stanze")
      .select("citta, regime_canone, regime_libero_confermato_at, dati_concordato")
      .eq("id", id.data)
      .eq("proprietario_id", userId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: "Listing not found" });
    return res.json(
      ListingConcordatoResponse.parse({
        city: data.citta,
        regime: data.regime_canone,
        freeRegimeConfirmedAt: data.regime_libero_confermato_at,
        data: parseConcordato(data.dati_concordato),
      }),
    );
  } catch (error) {
    return serverError(res, "Error loading listing rent data:", error);
  }
});

/**
 * PUT /api/owner/listings/:id/concordato
 * Rent regime (concordato by default, libero after the explicit warning) and
 * the data the Napoli territorial agreement needs.
 */
router.put(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_LISTING_CONCORDATO, requireAuth, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const body = UpdateListingConcordatoBody.safeParse(req.body);
  if (!id.success || !body.success) return importError(res, 400, "invalid");
  try {
    const { data: current, error: currentError } = await supabaseAdmin
      .from("stanze")
      .select("regime_libero_confermato_at")
      .eq("id", id.data)
      .eq("proprietario_id", userId)
      .maybeSingle();
    if (currentError) throw currentError;
    if (!current) return res.status(404).json({ error: "Listing not found" });
    const { error } = await supabaseAdmin
      .from("stanze")
      .update({
        regime_canone: body.data.regime,
        // The first confirmation is kept as the record of when the owner accepted the warning.
        regime_libero_confermato_at:
          body.data.regime === "libero" ? current.regime_libero_confermato_at ?? new Date().toISOString() : null,
        dati_concordato: body.data.data,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id.data)
      .eq("proprietario_id", userId);
    if (error) throw error;
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error saving listing rent data:", error);
  }
});

// ===================== IMPORT =====================

/** GET /api/owner/contracts/import/rooms - step 2 of the wizard. */
router.get(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_IMPORT_ROOMS, requireAuth, requireOwnerAccount, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  try {
    const [roomsResult, ownerResult] = await Promise.all([
      supabaseAdmin
        .from("stanze")
        .select("id, titolo, indirizzo, citta, attiva, stato, regime_canone, dati_concordato")
        .eq("proprietario_id", userId)
        .order("created_at", { ascending: false })
        .limit(IMPORT_ROOMS_LIMIT),
      supabaseAdmin.from("utenti").select("stripe_account_id").eq("id", userId).maybeSingle(),
    ]);
    if (roomsResult.error) throw roomsResult.error;
    if (ownerResult.error) throw ownerResult.error;
    return res.json(
      ImportRoomsResponse.parse({
        rooms: ((roomsResult.data ?? []) as RoomRow[]).map((room) => {
          const data = parseConcordato(room.dati_concordato);
          return {
            id: room.id,
            title: room.titolo,
            address: room.indirizzo ?? "",
            city: room.citta,
            regime: room.regime_canone,
            hasConcordatoData: data !== null,
            data,
            available: room.attiva && room.stato === "disponibile",
          };
        }),
        payoutsReady: Boolean(ownerResult.data?.stripe_account_id),
        paymentsEnabled: stripeEnabled(),
        guaranteeEnabled: GUARANTEE_ENABLED,
      }),
    );
  } catch (error) {
    return serverError(res, "Error loading rooms for import:", error);
  }
});

/**
 * POST /api/owner/contracts/import
 * Checks every rule first (city, type, rent range, files, duplicates), then
 * saves: the room (new, unpublished) → the contract ("registrato") → its files
 * → its monthly payments → the room marked rented → the email to the tenant.
 * If a write fails half way, what was written is undone.
 */
router.post(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_IMPORT, requireAuth, requireOwnerAccount, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const parsed = ImportContractBody.safeParse(req.body);
  if (!parsed.success) return importError(res, 400, "invalid");
  const body = parsed.data;
  const today = todayIso();

  if (body.registeredOn > today) return importError(res, 400, "registration_in_future");
  if (body.guarantee && !GUARANTEE_ENABLED) return importError(res, 409, "guarantee_disabled");

  let createdRoomId: number | null = null;
  let createdContractId: number | null = null;
  try {
    // --- Payment method: "Gestione Roomly" needs Stripe and the owner's payout account.
    if (body.paymentMethod === "stripe") {
      if (!stripeEnabled()) return importError(res, 409, "payments_disabled");
      const { data: owner, error } = await supabaseAdmin.from("utenti").select("stripe_account_id").eq("id", userId).maybeSingle();
      if (error) throw error;
      if (!owner?.stripe_account_id) return importError(res, 409, "payouts_missing");
    }

    // --- Room: an existing room of the owner, or a new one that is never published.
    let room: RoomRow | null = null;
    let regime: RentRegime;
    let city: string | null;
    let concordato = body.room.data ?? null;
    if (body.room.kind === "existing") {
      room = await loadOwnerRoom(userId, body.room.roomId);
      if (!room) return importError(res, 404, "room_not_found");
      regime = room.regime_canone;
      // Older rooms may hold the English name the address picker returned ("Naples").
      city = room.citta ? italianCityName(room.citta) : null;
      concordato = concordato ?? parseConcordato(room.dati_concordato);
    } else {
      if (body.room.regime === "libero" && !body.room.freeRegimeConfirmed) return importError(res, 400, "invalid");
      regime = body.room.regime;
      city = italianCityName(body.room.city);
    }

    // --- Contract type, from the agreed rules (never chosen by hand).
    const studentOutside = body.student ? italianCityName(body.student.residenceCity) !== CONTRACT_CITY : false;
    if (body.student && !studentOutside) return importError(res, 409, "student_lives_in_napoli");
    let endDate: string;
    let firstTerm: string | null = null;
    if (regime === "libero") {
      // 4+4: first term 4 years after the start; after it the contract renews by law for 4 more.
      firstTerm = freeContractFirstTerm(body.startDate);
      endDate = today > firstTerm ? freeContractFirstTerm(addMonthsIso(body.startDate, 48)) : firstTerm;
    } else {
      if (!body.endDate) return importError(res, 400, "invalid");
      endDate = body.endDate;
    }
    const derived = deriveContractType({
      city,
      regime,
      startDate: body.startDate,
      endDate,
      studentOutsideNapoli: studentOutside && body.files.enrollment !== null,
      documentedNeed: body.need !== null && body.files.need !== null,
    });
    if (!derived.ok) return importError(res, 409, derived.error);
    const type = derived.type;

    // --- Canone concordato: the rent must sit inside the Napoli range (blocked otherwise).
    if (type !== "libero_4_4") {
      if (!concordato) return importError(res, 409, "concordato_data_missing");
      const range = concordatoRentRange(concordato, type);
      if (!range.ok) return importError(res, 409, range.error);
      if (body.monthlyRent < range.range.monthlyMin || body.monthlyRent > range.range.monthlyMax) {
        return importError(res, 409, "rent_out_of_range", {
          monthlyMin: range.range.monthlyMin,
          monthlyMax: range.range.monthlyMax,
        });
      }
    }

    // --- Files: the ones the type needs, uploaded by this owner and not used yet.
    const wanted: { id: number | null; kind: ContractDocumentKind; required: boolean }[] = [
      { id: body.files.contract, kind: "contratto", required: true },
      { id: body.files.registrationReceipt, kind: "ricevuta_registrazione", required: false },
      { id: type === "transitorio_ordinario" ? body.files.need : null, kind: "esigenza", required: type === "transitorio_ordinario" },
      { id: type === "transitorio_studenti" ? body.files.enrollment : null, kind: "iscrizione_universita", required: type === "transitorio_studenti" },
    ];
    const fileIds = wanted.flatMap((file) => (file.id ? [file.id] : []));
    if (new Set(fileIds).size !== fileIds.length) return importError(res, 400, "file_missing");
    const pending = await loadPendingFiles(userId, fileIds);
    if (wanted.some((file) => (file.required && !file.id) || (file.id && !pending.has(file.id)))) {
      return importError(res, 409, "file_missing");
    }

    // --- Duplicate: same tenant (codice fiscale) with overlapping dates (point 14).
    const { data: overlapping, error: overlapError } = await supabaseAdmin
      .from("contratti")
      .select("id")
      .eq("inquilino_codice_fiscale", body.tenant.taxCode)
      .neq("stato", "annullato")
      .lte("data_inizio", endDate)
      .gte("data_fine", body.startDate)
      .limit(1);
    if (overlapError) throw overlapError;
    if (overlapping?.length) {
      return importError(res, 409, "duplicate_tenant", { existingContractId: overlapping[0].id as number });
    }

    // ---------- Writes ----------
    if (body.room.kind === "new") {
      const { data: newRoom, error } = await supabaseAdmin
        .from("stanze")
        .insert({
          titolo: body.room.title,
          indirizzo: body.room.address,
          citta: city,
          prezzo: body.monthlyRent,
          proprietario_id: userId,
          // Only a home for the contract: never shown in search (point 6).
          attiva: false,
          stato: "affittata",
          verifica_stato: "in_verifica",
          regime_canone: regime,
          regime_libero_confermato_at: regime === "libero" ? new Date().toISOString() : null,
          dati_concordato: concordato,
        })
        .select("id")
        .single();
      if (error) throw error;
      createdRoomId = newRoom.id as number;
    } else if (room && body.room.data && !parseConcordato(room.dati_concordato)) {
      // The owner completed the Napoli data of an existing room in the wizard.
      const { error } = await supabaseAdmin.from("stanze").update({ dati_concordato: body.room.data }).eq("id", room.id).eq("proprietario_id", userId);
      if (error) throw error;
    }
    const roomId = createdRoomId ?? room!.id;

    const { data: contract, error: contractError } = await supabaseAdmin
      .from("contratti")
      .insert({
        stanza_id: roomId,
        proprietario_id: userId,
        studente_id: null,
        conversazione_id: null,
        tipo: type,
        regime_canone: regime,
        data_inizio: body.startDate,
        data_fine: endDate,
        prima_scadenza: firstTerm,
        canone_mensile: body.monthlyRent,
        deposito: body.deposit,
        spese_mensili: body.monthlyCharges,
        cedolare_secca: body.flatTax,
        // Already signed and registered outside Roomly: no signature, no entry fee (point 4).
        stato: "registrato",
        registrato_il: body.registeredOn,
        estremi_registrazione: body.registrationReference,
        origine: "importato",
        stato_import: body.guarantee ? "garanzia_in_revisione" : "confermato",
        gestione: body.paymentMethod === "stripe",
        metodo_pagamento: body.paymentMethod,
        giorno_pagamento: body.paymentDay,
        inquilino_nome: body.tenant.firstName,
        inquilino_cognome: body.tenant.lastName,
        inquilino_codice_fiscale: body.tenant.taxCode,
        inquilino_email: body.tenant.email,
        inquilino_comune_residenza: type === "transitorio_studenti" ? body.student?.residenceCity ?? null : null,
        inquilino_universita: type === "transitorio_studenti" ? body.student?.university ?? null : null,
        esigenza_parte: type === "transitorio_ordinario" ? body.need?.party ?? null : null,
        esigenza_motivo: type === "transitorio_ordinario" ? body.need?.reason ?? null : null,
        esigenza_dettaglio: type === "transitorio_ordinario" ? body.need?.detail ?? null : null,
      })
      .select("id")
      .single();
    if (contractError) throw contractError;
    createdContractId = contract.id as number;

    for (const file of wanted) {
      if (!file.id) continue;
      const { error } = await supabaseAdmin
        .from(DOCUMENTS_TABLE)
        .update({ contratto_id: createdContractId, tipo: file.kind })
        .eq("id", file.id)
        .eq("proprietario_id", userId)
        .is("contratto_id", null);
      if (error) throw error;
    }

    await generatePayments(createdContractId, body.startDate);

    // An existing published room is now rented, as when a request is accepted:
    // it leaves the search and the requests still waiting are declined.
    if (room && room.attiva && room.stato === "disponibile") {
      const { error: roomError } = await supabaseAdmin
        .from("stanze")
        .update({ stato: "affittata" })
        .eq("id", room.id)
        .eq("proprietario_id", userId)
        .eq("stato", "disponibile");
      if (roomError) logger.error({ error: errorForLog(roomError) }, "Imported contract: could not mark the room rented");
      const { error: requestsError } = await supabaseAdmin
        .from("conversazioni")
        .update({ stato_richiesta: "rifiutata", deciso_at: new Date().toISOString() })
        .eq("stanza_id", room.id)
        .eq("stato_richiesta", "in_attesa");
      if (requestsError) logger.error({ error: errorForLog(requestsError) }, "Imported contract: could not decline waiting requests");
    }

    // GDPR notice to the tenant, always (point 19). A failure never undoes the import.
    let tenantEmailSent = false;
    if (emailEnabled()) {
      const email = importedContractEmail({
        appOrigin: appOrigin(),
        tenantFirstName: body.tenant.firstName,
        ownerName: await ownerDisplayName(userId),
        roomAddress: [room?.indirizzo ?? (body.room.kind === "new" ? body.room.address : ""), city].filter(Boolean).join(", "),
        startDate: body.startDate,
        endDate,
        management: body.paymentMethod === "stripe",
      });
      tenantEmailSent = await sendEmail({ to: body.tenant.email, ...email });
    } else {
      logger.warn({ contractId: createdContractId }, "Imported contract: tenant email not sent (SES not configured)");
    }

    return res.status(201).json(ImportContractResponse.parse({ id: createdContractId, type, tenantEmailSent }));
  } catch (error) {
    // Undo the half-written import, newest first, so nothing is left behind.
    if (createdContractId) {
      await supabaseAdmin.from("pagamenti").delete().eq("contratto_id", createdContractId);
      await supabaseAdmin.from(DOCUMENTS_TABLE).update({ contratto_id: null }).eq("contratto_id", createdContractId);
      await supabaseAdmin.from("contratti").delete().eq("id", createdContractId);
    }
    if (createdRoomId) await supabaseAdmin.from("stanze").delete().eq("id", createdRoomId).eq("proprietario_id", userId);
    return serverError(res, "Error importing contract:", error);
  }
});

// ===================== CONTRACT DETAIL, DOCUMENTS, PAYMENTS =====================

/** GET /api/owner/contracts/:id/detail - documents and monthly payments. */
router.get(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_DETAIL, requireAuth, requireOwnerAccount, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid contract" });
  try {
    if (!(await loadOwnerContract(userId, id.data))) return res.status(404).json({ error: "Contract not found" });
    const [documents, payments] = await Promise.all([
      supabaseAdmin
        .from(DOCUMENTS_TABLE)
        .select("id, contratto_id, proprietario_id, tipo, percorso, efficacia_dal, created_at")
        .eq("contratto_id", id.data)
        .order("created_at", { ascending: true }),
      supabaseAdmin
        .from("pagamenti")
        .select("id, tipo, mese, scadenza, canone, quota_ingresso, stato, metodo, pagato_at")
        .eq("contratto_id", id.data)
        .neq("stato", "annullato")
        .order("mese", { ascending: true, nullsFirst: true }),
    ]);
    if (documents.error) throw documents.error;
    if (payments.error) throw payments.error;
    return res.json(
      OwnerContractDetailResponse.parse({
        documents: ((documents.data ?? []) as DocumentRow[]).map(toDocument),
        payments: (payments.data ?? []).map((row) => ({
          id: row.id,
          month: row.mese,
          dueDate: row.scadenza,
          amount: Number(row.canone) + Number(row.quota_ingresso ?? 0),
          status: row.stato,
          method: row.metodo,
          paidAt: row.pagato_at,
          canMarkPaid: row.stato === "in_attesa" && (MANUAL_PAYMENT_METHODS as readonly string[]).includes(row.metodo),
        })),
      }),
    );
  } catch (error) {
    return serverError(res, "Error loading contract detail:", error);
  }
});

/** GET /api/owner/contracts/:id/documents/:docId - short-lived link to the PDF. */
router.get(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_DOCUMENT_BY_ID, requireAuth, requireOwnerAccount, chatReadLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const docId = IdParam.safeParse(req.params.docId);
  if (!id.success || !docId.success) return res.status(400).json({ error: "Invalid document" });
  return sendDocumentUrl(res, { contractId: id.data, docId: docId.data, ownerId: userId });
});

async function sendDocumentUrl(res: Response, input: { contractId: number; docId: number; ownerId?: string }) {
  try {
    let query = supabaseAdmin.from(DOCUMENTS_TABLE).select("percorso").eq("id", input.docId).eq("contratto_id", input.contractId);
    if (input.ownerId) query = query.eq("proprietario_id", input.ownerId);
    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: "Document not found" });
    const { data: signed, error: signError } = await supabaseAdmin.storage
      .from(CONTRACTS_BUCKET)
      .createSignedUrl(data.percorso as string, DOCUMENT_URL_TTL_SECONDS);
    if (signError || !signed) throw signError ?? new Error("No signed URL");
    res.setHeader("Cache-Control", "no-store");
    return res.json(SignedDocumentUrlResponse.parse({ url: signed.signedUrl }));
  } catch (error) {
    return serverError(res, "Error signing contract document:", error);
  }
}

/**
 * POST /api/owner/contracts/:id/documents ("Aggiungi documento", point 16)
 *   rinnovo                 new end date: rows added for the extra months
 *   addendum                new rent from a date: waiting rows from then are redone
 *   chiusura                end date: waiting rows after it are cancelled
 *   ricevuta_registrazione  the file only
 * Rows already paid are never touched.
 */
router.post(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_DOCUMENTS, requireAuth, requireOwnerAccount, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  const parsed = AddContractDocumentBody.safeParse(req.body);
  if (!id.success || !parsed.success) return importError(res, 400, "invalid");
  const body = parsed.data;
  const today = todayIso();
  try {
    const contract = await loadOwnerContract(userId, id.data);
    if (!contract) return res.status(404).json({ error: "Contract not found" });
    if (contract.origine !== "importato" || !(LIVE_CONTRACT_STATUSES as readonly string[]).includes(contract.stato)) {
      return res.status(409).json({ error: "Documents can be added only to a running imported contract" });
    }
    const file = (await loadPendingFiles(userId, [body.fileId])).get(body.fileId);
    if (!file) return importError(res, 409, "file_missing");

    const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
    let regenerateFrom: string | null = null;
    let effectiveDate: string | null = null;

    if (body.kind === "rinnovo") {
      // The 4+4 renewal follows the law, not a document (handled with the contract steps).
      if (contract.tipo === "libero_4_4" || !body.newEndDate || body.newEndDate <= contract.data_fine) return importError(res, 400, "invalid");
      const limit = contract.tipo === "transitorio_studenti" ? STUDENT_CONTRACT_MONTHS.MAX : ORDINARY_TRANSITORY_MONTHS.MAX;
      if (contractMonths(contract.data_inizio, body.newEndDate).started > limit) return importError(res, 409, "concordato_not_allowed");
      update.data_fine = body.newEndDate;
      regenerateFrom = addDays(contract.data_fine, 1);
      effectiveDate = addDays(contract.data_fine, 1);
    } else if (body.kind === "addendum") {
      const rent = body.newMonthlyRent;
      const from = body.effectiveDate;
      if (rent === null || rent <= 0 || !from || from < contract.data_inizio || from > contract.data_fine) return importError(res, 400, "invalid");
      if (contract.tipo !== "libero_4_4") {
        const room = await loadOwnerRoom(userId, contract.stanza_id);
        const data = room ? parseConcordato(room.dati_concordato) : null;
        if (!data) return importError(res, 409, "concordato_data_missing");
        const range = concordatoRentRange(data, contract.tipo);
        if (!range.ok) return importError(res, 409, range.error);
        if (rent < range.range.monthlyMin || rent > range.range.monthlyMax) {
          return importError(res, 409, "rent_out_of_range", { monthlyMin: range.range.monthlyMin, monthlyMax: range.range.monthlyMax });
        }
      }
      update.canone_mensile = rent;
      regenerateFrom = from;
      effectiveDate = from;
      await cancelWaitingPayments(contract.id, monthStart(from));
    } else if (body.kind === "chiusura") {
      const end = body.effectiveDate;
      if (!end || end < contract.data_inizio || end > contract.data_fine) return importError(res, 400, "invalid");
      update.data_fine = end;
      effectiveDate = end;
      if (end <= today) {
        update.stato = "concluso";
        update.concluso_il = end;
      }
      // Months after the closing month are not owed any more.
      await cancelWaitingPayments(contract.id, monthStart(addMonthsIso(monthStart(end), 1)));
    }

    const { error: contractError } = await supabaseAdmin.from("contratti").update(update).eq("id", contract.id).eq("proprietario_id", userId);
    if (contractError) throw contractError;
    const { error: fileError } = await supabaseAdmin
      .from(DOCUMENTS_TABLE)
      .update({ contratto_id: contract.id, tipo: body.kind, efficacia_dal: effectiveDate })
      .eq("id", file.id)
      .is("contratto_id", null);
    if (fileError) throw fileError;
    if (regenerateFrom) await generatePayments(contract.id, regenerateFrom);

    // Ended today or earlier: the room is free again unless another contract is running on it.
    if (update.stato === "concluso") {
      const { data: others, error: othersError } = await supabaseAdmin
        .from("contratti")
        .select("id")
        .eq("stanza_id", contract.stanza_id)
        .neq("id", contract.id)
        .in("stato", [...LIVE_CONTRACT_STATUSES])
        .gte("data_fine", today)
        .limit(1);
      if (othersError) throw othersError;
      if (!others?.length) {
        const { error: roomError } = await supabaseAdmin
          .from("stanze")
          .update({ stato: "disponibile" })
          .eq("id", contract.stanza_id)
          .eq("proprietario_id", userId)
          .eq("stato", "affittata");
        if (roomError) logger.error({ error: errorForLog(roomError) }, "Closed contract: could not free the room");
      }
    }
    return res.status(201).json({ success: true });
  } catch (error) {
    return serverError(res, "Error adding contract document:", error);
  }
});

/** POST /api/owner/payments/:id/mark-paid - bank transfer or cash received (no "Gestione Roomly"). */
router.post(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_PAYMENT_MARK_PAID, requireAuth, requireOwnerAccount, messageLimiter, async (req, res) => {
  const { userId } = req as AuthenticatedRequest;
  const id = IdParam.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: "Invalid payment" });
  try {
    const { data: payment, error } = await supabaseAdmin
      .from("pagamenti")
      .select("id, stato, metodo, contratto:contratto_id!inner(proprietario_id)")
      .eq("id", id.data)
      .eq("contratto.proprietario_id", userId)
      .maybeSingle();
    if (error) throw error;
    if (!payment) return res.status(404).json({ error: "Payment not found" });
    if (!(MANUAL_PAYMENT_METHODS as readonly string[]).includes(payment.metodo as string)) {
      return res.status(409).json({ error: "This payment is handled by Roomly" });
    }
    const now = new Date().toISOString();
    const { data: updated, error: updateError } = await supabaseAdmin
      .from("pagamenti")
      .update({ stato: "pagato", pagato_at: now, updated_at: now })
      .eq("id", id.data)
      .eq("stato", "in_attesa")
      .select("id");
    if (updateError) throw updateError;
    if (!updated?.length) return res.status(409).json({ error: "Already paid" });
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error marking payment paid:", error);
  }
});

// ===================== ADMIN: ROOMLY GUARANTEE ON IMPORTED CONTRACTS =====================

/** GET /api/admin/contracts/import-guarantees - imported contracts waiting for the guarantee review. */
router.get(CONTRACT_IMPORT_ROUTE_PATHS.ADMIN_IMPORT_GUARANTEES, requireAuth, requireAdmin, async (_req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from("contratti")
      .select(`
        id, tipo, data_inizio, data_fine, canone_mensile, inquilino_nome, inquilino_cognome,
        stanza:stanza_id(titolo, indirizzo, citta),
        proprietario:proprietario_id(nome_utente, nome, cognome)
      `)
      .eq("origine", "importato")
      .eq("stato_import", "garanzia_in_revisione")
      .order("created_at", { ascending: true });
    if (error) throw error;
    type Row = {
      id: number;
      tipo: ContractType;
      data_inizio: string;
      data_fine: string;
      canone_mensile: number | string;
      inquilino_nome: string | null;
      inquilino_cognome: string | null;
      stanza: { titolo?: string | null; indirizzo?: string | null; citta?: string | null } | null;
      proprietario: { nome_utente?: string | null; nome?: string | null; cognome?: string | null } | null;
    };
    const rows = (data ?? []) as unknown as Row[];
    const { data: docs, error: docsError } = rows.length
      ? await supabaseAdmin
          .from(DOCUMENTS_TABLE)
          .select("id, contratto_id, proprietario_id, tipo, percorso, efficacia_dal, created_at")
          .in("contratto_id", rows.map((row) => row.id))
      : { data: [], error: null };
    if (docsError) throw docsError;
    const docsByContract = new Map<number, DocumentRow[]>();
    for (const doc of (docs ?? []) as DocumentRow[]) {
      docsByContract.set(doc.contratto_id!, [...(docsByContract.get(doc.contratto_id!) ?? []), doc]);
    }
    return res.json(
      AdminImportGuaranteesResponse.parse({
        contracts: rows.map((row) => ({
          id: row.id,
          roomTitle: row.stanza?.titolo ?? "",
          roomAddress: [row.stanza?.indirizzo, row.stanza?.citta].filter(Boolean).join(", "),
          ownerName: `${row.proprietario?.nome ?? ""} ${row.proprietario?.cognome ?? ""}`.trim() || row.proprietario?.nome_utente || "Proprietario",
          tenantName: `${row.inquilino_nome ?? ""} ${row.inquilino_cognome ?? ""}`.trim(),
          type: row.tipo,
          startDate: row.data_inizio,
          endDate: row.data_fine,
          monthlyRent: Number(row.canone_mensile),
          documents: (docsByContract.get(row.id) ?? []).map(toDocument),
        })),
      }),
    );
  } catch (error) {
    return serverError(res, "Error listing import guarantees:", error);
  }
});

/** POST /api/admin/contracts/:id/import-guarantee { approve, note } - refused = the contract stays, without guarantee. */
router.post(CONTRACT_IMPORT_ROUTE_PATHS.ADMIN_IMPORT_GUARANTEE_DECISION, requireAuth, requireAdmin, messageLimiter, async (req, res) => {
  const id = IdParam.safeParse(req.params.id);
  const body = AdminImportGuaranteeDecisionBody.safeParse(req.body);
  if (!id.success || !body.success) return res.status(400).json({ error: "Invalid request" });
  try {
    const now = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from("contratti")
      .update({
        stato_import: body.data.approve ? "garanzia_approvata" : "garanzia_rifiutata",
        nota_admin_import: body.data.note || null,
        import_deciso_at: now,
        updated_at: now,
      })
      .eq("id", id.data)
      .eq("stato_import", "garanzia_in_revisione")
      .select("id");
    if (error) throw error;
    if (!data?.length) return res.status(409).json({ error: "Already decided" });
    return res.json({ success: true });
  } catch (error) {
    return serverError(res, "Error deciding import guarantee:", error);
  }
});

/** GET /api/admin/contracts/:id/documents/:docId - short-lived link to the PDF for the review. */
router.get(CONTRACT_IMPORT_ROUTE_PATHS.ADMIN_CONTRACT_DOCUMENT_BY_ID, requireAuth, requireAdmin, async (req, res) => {
  const id = IdParam.safeParse(req.params.id);
  const docId = IdParam.safeParse(req.params.docId);
  if (!id.success || !docId.success) return res.status(400).json({ error: "Invalid document" });
  return sendDocumentUrl(res, { contractId: id.data, docId: docId.data });
});

// ===================== FILE JOB =====================

/**
 * Deletes contract files Roomly may no longer keep:
 *   1. wizard files never attached to a contract, after PENDING_CONTRACT_FILE_TTL_HOURS;
 *      files of a chat request with no contract, after REQUEST_DOCUMENT_RETENTION_MONTHS;
 *   2. files of contracts that ended more than CONTRACT_FILE_RETENTION_YEARS ago (point 20b).
 * Returns how many files were deleted.
 */
export async function purgeContractFiles(now = new Date()) {
  let deleted = 0;
  const pendingBefore = new Date(now.getTime() - PENDING_CONTRACT_FILE_TTL_HOURS * 60 * 60 * 1000).toISOString();
  // Wizard files only: files of a chat request (conversazione_id) wait for the contract longer.
  const { data: pending, error: pendingError } = await supabaseAdmin
    .from(DOCUMENTS_TABLE)
    .select("id, percorso")
    .is("contratto_id", null)
    .is("conversazione_id", null)
    .lt("created_at", pendingBefore)
    .limit(FILE_JOB_BATCH);
  if (pendingError) throw pendingError;
  // Files of a request that never became a contract (need, enrolment certificate).
  const requestBefore = new Date(now);
  requestBefore.setUTCMonth(requestBefore.getUTCMonth() - REQUEST_DOCUMENT_RETENTION_MONTHS);
  const { data: unusedRequestFiles, error: unusedError } = await supabaseAdmin
    .from(DOCUMENTS_TABLE)
    .select("id, percorso")
    .is("contratto_id", null)
    .not("conversazione_id", "is", null)
    .lt("created_at", requestBefore.toISOString())
    .limit(FILE_JOB_BATCH);
  if (unusedError) throw unusedError;

  const retentionLimit = `${now.getUTCFullYear() - CONTRACT_FILE_RETENTION_YEARS}${now.toISOString().slice(4, 10)}`;
  // Ended = closed (concluso_il) or past the end date; cancelled contracts count from their end date.
  const { data: expired, error: expiredError } = await supabaseAdmin
    .from("contratti")
    .select("id")
    .lt("data_fine", retentionLimit)
    .or(`concluso_il.is.null,concluso_il.lt.${retentionLimit}`)
    .limit(FILE_JOB_BATCH);
  if (expiredError) throw expiredError;
  const { data: old, error: oldError } = expired?.length
    ? await supabaseAdmin.from(DOCUMENTS_TABLE).select("id, percorso").in("contratto_id", expired.map((row) => row.id)).limit(FILE_JOB_BATCH)
    : { data: [], error: null };
  if (oldError) throw oldError;

  const rows = [...(pending ?? []), ...(unusedRequestFiles ?? []), ...(old ?? [])] as { id: number; percorso: string }[];
  if (!rows.length) return 0;
  const { error: storageError } = await supabaseAdmin.storage.from(CONTRACTS_BUCKET).remove(rows.map((row) => row.percorso));
  if (storageError) throw storageError;
  const { error: deleteError } = await supabaseAdmin.from(DOCUMENTS_TABLE).delete().in("id", rows.map((row) => row.id));
  if (deleteError) throw deleteError;
  deleted += rows.length;
  return deleted;
}

/** Runs purgeContractFiles now and every FILE_JOB_INTERVAL_MS. */
export function scheduleContractFilesJob() {
  const run = async () => {
    try {
      const count = await purgeContractFiles();
      if (count > 0) logger.info({ count }, "Deleted contract files past their keeping time");
    } catch (error) {
      logger.warn({ error: errorForLog(error) }, "Contract files clean-up failed");
    }
  };
  void run();
  setInterval(() => void run(), FILE_JOB_INTERVAL_MS).unref();
}

export default router;
