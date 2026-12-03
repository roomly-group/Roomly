import * as zod from "zod";
import {
  ConcordatoListingData,
  ContractTypeSchema,
  OrdinaryNeedSchema,
  RentRegimeSchema,
} from "./concordato-napoli";
import { CONTRACT_REGISTRATION_REFERENCE_MAX_LENGTH, PAYMENT_METHODS } from "./contracts";

// Contracts the owner already signed and registered outside Roomly ("Importa
// contratto"), the listing data the Napoli rules need, and the documents and
// payments of an imported contract. Shared by backend and frontend.

// ===================== CONFIGURATION =====================

export const CONTRACT_IMPORT_ROUTE_PATHS = {
  /** POST raw PDF bytes (?kind=...): one file of the import wizard. DELETE: drop a file not used yet. */
  OWNER_CONTRACT_FILES: "/owner/contracts/files",
  OWNER_CONTRACT_FILE_BY_ID: "/owner/contracts/files/:fileId",
  /** GET the owner's rooms for step 2, POST the import. */
  OWNER_CONTRACT_IMPORT_ROOMS: "/owner/contracts/import/rooms",
  OWNER_CONTRACT_IMPORT: "/owner/contracts/import",
  /** GET documents + monthly payments of one contract. */
  OWNER_CONTRACT_DETAIL: "/owner/contracts/:id/detail",
  /** POST renewal / addendum / closure / registration receipt ("Aggiungi documento"). */
  OWNER_CONTRACT_DOCUMENTS: "/owner/contracts/:id/documents",
  OWNER_CONTRACT_DOCUMENT_BY_ID: "/owner/contracts/:id/documents/:docId",
  OWNER_PAYMENT_MARK_PAID: "/owner/payments/:id/mark-paid",
  /** GET / PUT the rent regime and Napoli data of a listing. */
  OWNER_LISTING_CONCORDATO: "/owner/listings/:id/concordato",
  ADMIN_IMPORT_GUARANTEES: "/admin/contracts/import-guarantees",
  ADMIN_IMPORT_GUARANTEE_DECISION: "/admin/contracts/:id/import-guarantee",
  ADMIN_CONTRACT_DOCUMENT_BY_ID: "/admin/contracts/:id/documents/:docId",
} as const;

/** Contract files: PDF only, at most 10 MB (team decision, point 11). */
export const CONTRACT_FILE_MAX_BYTES = 10_485_760 as const;
export const CONTRACT_FILE_MIME = "application/pdf" as const;

/** Files of the import wizard (contratti_documenti.tipo). */
export const IMPORT_FILE_KINDS = ["contratto", "ricevuta_registrazione", "esigenza", "iscrizione_universita"] as const;
export type ImportFileKind = (typeof IMPORT_FILE_KINDS)[number];

/** Documents the owner adds later to an imported contract (point 16). */
export const CONTRACT_EVENT_KINDS = ["rinnovo", "addendum", "chiusura", "ricevuta_registrazione"] as const;
export type ContractEventKind = (typeof CONTRACT_EVENT_KINDS)[number];

/** Every kind of stored contract document. */
export const CONTRACT_DOCUMENT_KINDS = [
  "contratto",
  "ricevuta_registrazione",
  "esigenza",
  "iscrizione_universita",
  "rinnovo",
  "addendum",
  "chiusura",
  "attestazione",
] as const;
export type ContractDocumentKind = (typeof CONTRACT_DOCUMENT_KINDS)[number];

/** How the rent of an imported contract is paid. Stripe = "Gestione Roomly". */
export const IMPORT_PAYMENT_METHODS = ["stripe", "bonifico", "contanti"] as const;
export type ImportPaymentMethod = (typeof IMPORT_PAYMENT_METHODS)[number];

/** Files uploaded in the wizard but never used are removed after this long (hours). */
export const PENDING_CONTRACT_FILE_TTL_HOURS = 24 as const;
/** Contract files are deleted this long after the contract ended (years, point 20b). */
export const CONTRACT_FILE_RETENTION_YEARS = 10 as const;

/** Italian codice fiscale: 16 letters/digits (omocodia replaces digits with letters). */
export const TAX_CODE_PATTERN = /^[A-Z0-9]{16}$/;

export const IMPORT_LIMITS = {
  NAME_MAX_CHARS: 80,
  EMAIL_MAX_CHARS: 254,
  CITY_MAX_CHARS: 80,
  UNIVERSITY_MAX_CHARS: 200,
  ROOM_TITLE_MAX_CHARS: 200,
  ROOM_ADDRESS_MAX_CHARS: 255,
  RENT_MAX_EUR: 20_000,
  NOTE_MAX_CHARS: 500,
} as const;

// ===================== SCHEMAS =====================

const IsoDate = zod.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a YYYY-MM-DD date");
const Euro = zod.number().finite().min(0).max(IMPORT_LIMITS.RENT_MAX_EUR);
const FileId = zod.number().int().positive();

export const UploadedContractFile = zod.object({
  id: zod.number(),
  /** Wizard files and "Aggiungi documento" files (renewal, addendum, closure, receipt). */
  kind: zod.enum(CONTRACT_DOCUMENT_KINDS),
  size: zod.number(),
});
export type UploadedContractFile = zod.infer<typeof UploadedContractFile>;

/** Rent regime and Napoli data of a listing (GET/PUT /owner/listings/:id/concordato). */
export const ListingConcordatoResponse = zod.object({
  city: zod.string().nullable(),
  regime: RentRegimeSchema,
  freeRegimeConfirmedAt: zod.string().nullable(),
  data: ConcordatoListingData.nullable(),
});
export type ListingConcordatoResponse = zod.infer<typeof ListingConcordatoResponse>;

export const UpdateListingConcordatoBody = zod
  .object({
    regime: RentRegimeSchema,
    /** The owner read and accepted the free-regime warning (required for "libero"). */
    freeRegimeConfirmed: zod.boolean(),
    data: ConcordatoListingData.nullable(),
  })
  .refine((body) => body.regime !== "libero" || body.freeRegimeConfirmed, { message: "confirm", path: ["freeRegimeConfirmed"] });
export type UpdateListingConcordatoBody = zod.infer<typeof UpdateListingConcordatoBody>;

/** A room of the owner for step 2 of the wizard. */
export const ImportRoom = zod.object({
  id: zod.number(),
  title: zod.string(),
  address: zod.string(),
  city: zod.string().nullable(),
  regime: RentRegimeSchema,
  hasConcordatoData: zod.boolean(),
  data: ConcordatoListingData.nullable(),
  /** Published and still free: importing a contract marks it "affittata". */
  available: zod.boolean(),
});
export const ImportRoomsResponse = zod.object({
  rooms: zod.array(ImportRoom),
  /** The owner connected a Stripe payout account (needed for "Gestione Roomly"). */
  payoutsReady: zod.boolean(),
  /** Online payments are configured on the server. */
  paymentsEnabled: zod.boolean(),
  /** The Roomly guarantee can be requested. */
  guaranteeEnabled: zod.boolean(),
});
export type ImportRoomItem = zod.infer<typeof ImportRoom>;
export type ImportRoomsResponse = zod.infer<typeof ImportRoomsResponse>;

const ImportRoomChoice = zod.discriminatedUnion("kind", [
  zod.object({
    kind: zod.literal("existing"),
    roomId: zod.number().int().positive(),
    /** Napoli data to save on the room when it has none yet (concordato only). */
    data: ConcordatoListingData.nullable().optional(),
  }),
  zod.object({
    kind: zod.literal("new"),
    title: zod.string().trim().min(1).max(IMPORT_LIMITS.ROOM_TITLE_MAX_CHARS),
    address: zod.string().trim().min(1).max(IMPORT_LIMITS.ROOM_ADDRESS_MAX_CHARS),
    city: zod.string().trim().min(1).max(IMPORT_LIMITS.CITY_MAX_CHARS),
    regime: RentRegimeSchema,
    freeRegimeConfirmed: zod.boolean(),
    data: ConcordatoListingData.nullable(),
  }),
]);

/** POST /owner/contracts/import (team decisions 1–16). */
export const ImportContractBody = zod
  .object({
    room: ImportRoomChoice,
    tenant: zod.object({
      firstName: zod.string().trim().min(1).max(IMPORT_LIMITS.NAME_MAX_CHARS),
      lastName: zod.string().trim().min(1).max(IMPORT_LIMITS.NAME_MAX_CHARS),
      taxCode: zod
        .string()
        .trim()
        .transform((value) => value.toUpperCase())
        .refine((value) => TAX_CODE_PATTERN.test(value), { message: "taxCode" }),
      email: zod.string().trim().toLowerCase().max(IMPORT_LIMITS.EMAIL_MAX_CHARS).pipe(zod.email()),
    }),
    /** Student contract: tenant enrolled at university and living outside Napoli. */
    student: zod
      .object({
        residenceCity: zod.string().trim().min(1).max(IMPORT_LIMITS.CITY_MAX_CHARS),
        university: zod.string().trim().min(1).max(IMPORT_LIMITS.UNIVERSITY_MAX_CHARS),
      })
      .nullable(),
    /** Transitorio ordinario: the documented need (art. 15 of the accordo). */
    need: OrdinaryNeedSchema.nullable(),
    startDate: IsoDate,
    /** Ignored for the free regime (4+4: computed from the start date). */
    endDate: IsoDate.nullable(),
    monthlyRent: Euro.refine((value) => value > 0),
    deposit: Euro.nullable(),
    monthlyCharges: Euro.nullable(),
    flatTax: zod.boolean().nullable(),
    paymentDay: zod.number().int().min(1).max(31),
    paymentMethod: zod.enum(IMPORT_PAYMENT_METHODS),
    /** Roomly guarantee requested (reviewed by an admin). */
    guarantee: zod.boolean(),
    registeredOn: IsoDate,
    registrationReference: zod.string().trim().min(1).max(CONTRACT_REGISTRATION_REFERENCE_MAX_LENGTH),
    files: zod.object({
      contract: FileId,
      registrationReceipt: FileId.nullable(),
      need: FileId.nullable(),
      enrollment: FileId.nullable(),
    }),
  })
  .refine((body) => !body.endDate || body.endDate > body.startDate, { message: "endDate", path: ["endDate"] });
export type ImportContractBody = zod.infer<typeof ImportContractBody>;

/**
 * Error codes of the import, so the page shows a clear message (never the raw error).
 *   rent_out_of_range comes with { monthlyMin, monthlyMax }.
 */
export const IMPORT_ERROR_CODES = [
  "invalid",
  "city_not_supported",
  "concordato_not_allowed",
  "student_lives_in_napoli",
  "sheet_unknown",
  "surface_missing",
  "concordato_data_missing",
  "rent_out_of_range",
  "duplicate_file",
  "duplicate_tenant",
  "file_missing",
  "room_not_found",
  "room_rented",
  "payouts_missing",
  "payments_disabled",
  "guarantee_disabled",
  "registration_in_future",
] as const;
export type ImportErrorCode = (typeof IMPORT_ERROR_CODES)[number];
export const ImportErrorResponse = zod.object({
  error: zod.string(),
  code: zod.enum(IMPORT_ERROR_CODES),
  monthlyMin: zod.number().optional(),
  monthlyMax: zod.number().optional(),
  existingContractId: zod.number().optional(),
});
export type ImportErrorResponse = zod.infer<typeof ImportErrorResponse>;

export const ImportContractResponse = zod.object({
  id: zod.number(),
  type: ContractTypeSchema,
  /** The informative email to the tenant was sent (false = not configured or failed, logged). */
  tenantEmailSent: zod.boolean(),
});

/** POST /owner/contracts/:id/documents ("Aggiungi documento"). */
export const AddContractDocumentBody = zod.object({
  kind: zod.enum(CONTRACT_EVENT_KINDS),
  fileId: FileId,
  /** Renewal: new end date. */
  newEndDate: IsoDate.nullable(),
  /** Addendum: new monthly rent and the day it starts. */
  newMonthlyRent: Euro.nullable(),
  effectiveDate: IsoDate.nullable(),
});
export type AddContractDocumentBody = zod.infer<typeof AddContractDocumentBody>;

export const ContractDocument = zod.object({
  id: zod.number(),
  kind: zod.enum(CONTRACT_DOCUMENT_KINDS),
  effectiveDate: IsoDate.nullable(),
  createdAt: zod.string(),
});
export const ContractPayment = zod.object({
  id: zod.number(),
  month: IsoDate.nullable(),
  dueDate: IsoDate.nullable(),
  amount: zod.number(),
  status: zod.enum(["in_attesa", "pagato", "trasferito", "rimborsato", "annullato"]),
  method: zod.enum(PAYMENT_METHODS),
  paidAt: zod.string().nullable(),
  /** The owner may mark it paid (bank transfer or cash, still waiting). */
  canMarkPaid: zod.boolean(),
});
export const OwnerContractDetailResponse = zod.object({
  documents: zod.array(ContractDocument),
  payments: zod.array(ContractPayment),
});
export type ContractDocumentItem = zod.infer<typeof ContractDocument>;
export type ContractPaymentItem = zod.infer<typeof ContractPayment>;
export type OwnerContractDetail = zod.infer<typeof OwnerContractDetailResponse>;

export const SignedDocumentUrlResponse = zod.object({ url: zod.string() });

/** Admin desk: imported contracts waiting for the Roomly guarantee review. */
export const AdminImportGuarantee = zod.object({
  id: zod.number(),
  roomTitle: zod.string(),
  roomAddress: zod.string(),
  ownerName: zod.string(),
  tenantName: zod.string(),
  type: ContractTypeSchema,
  startDate: IsoDate,
  endDate: IsoDate,
  monthlyRent: zod.number(),
  documents: zod.array(ContractDocument),
});
export const AdminImportGuaranteesResponse = zod.object({ contracts: zod.array(AdminImportGuarantee) });
export const AdminImportGuaranteeDecisionBody = zod.object({
  approve: zod.boolean(),
  note: zod.string().trim().max(IMPORT_LIMITS.NOTE_MAX_CHARS).optional(),
});
export type AdminImportGuaranteeItem = zod.infer<typeof AdminImportGuarantee>;
