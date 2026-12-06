import * as zod from "zod";
import {
  ART3_REASONS,
  ContractTypeSchema,
  ORDINARY_NEED_PARTIES,
  OrdinaryNeedSchema,
  RentRegimeSchema,
} from "./concordato-napoli";

// Contracts prepared by Roomly under the Napoli rules ("Fase B", migration 026):
//   1. after the acceptance, dates and rent are proposed in the chat (owner or
//      student) and confirmed by the other person; the accepted proposal fixes
//      them and the contract type is derived from regime + dates + need;
//   2. transitorio studenti: the student sends a declaration (university,
//      course, residence outside Napoli, enrolment PDF) that an admin reviews;
//   3. transitorio ordinario: whoever has the need uploads the PDF proving it;
//   4. canone concordato: after signing the contract waits for the
//      attestazione, uploaded by an admin;
//   5. 4+4: the student's withdrawal and the owner's notice (art. 3).
// Shared by the backend routes and the frontend pages.

// ===================== CONFIGURATION =====================

export const NATIVE_FLOW_ROUTE_PATHS = {
  /** GET the proposals of a request; POST a new proposal (owner or student). */
  CONVERSATION_PROPOSALS: "/conversations/:id/proposals",
  /** POST: the other person accepts or refuses a proposal waiting for an answer. */
  CONVERSATION_PROPOSAL_ACCEPT: "/conversations/:id/proposals/:proposalId/accept",
  CONVERSATION_PROPOSAL_REJECT: "/conversations/:id/proposals/:proposalId/reject",
  /** POST raw PDF bytes: the document proving the need of a transitorio ordinario. */
  CONVERSATION_NEED_DOCUMENT: "/conversations/:id/need-document",
  /** POST raw PDF bytes: the student's enrolment certificate; then POST the declaration. */
  CONVERSATION_DECLARATION_FILE: "/conversations/:id/declaration/file",
  CONVERSATION_DECLARATION: "/conversations/:id/declaration",
  /** POST: the student communicates the withdrawal from a 4+4 contract. */
  ME_CONTRACT_WITHDRAWAL: "/me/contracts/:id/withdrawal",
  /** POST: the owner sends the notice of non-renewal of a 4+4 contract (art. 3). */
  OWNER_CONTRACT_NOTICE: "/owner/contracts/:id/notice",
  ADMIN_DECLARATIONS: "/admin/declarations",
  ADMIN_DECLARATION_DECISION: "/admin/declarations/:id/decision",
  /** GET a short-lived link to a document of a request (declaration, need). */
  ADMIN_REQUEST_DOCUMENT: "/admin/requests/:id/documents/:docId",
  /** POST raw PDF bytes: the attestazione of a signed canone concordato contract. */
  ADMIN_CONTRACT_ATTESTATION: "/admin/contracts/:id/attestation",
} as const;

/** The first day of a proposed contract can be at most this far ahead (days). */
export const PROPOSAL_MAX_START_AHEAD_DAYS = 365 as const;

/** Lengths of the student's declaration (same limits as the profile). */
export const DECLARATION_LIMITS = {
  UNIVERSITY_MAX_CHARS: 200,
  COURSE_MAX_CHARS: 100,
  CITY_MAX_CHARS: 80,
  NOTE_MAX_CHARS: 500,
} as const;

/** Unused documents of a request (no contract made from it) are deleted after this long (months). */
export const REQUEST_DOCUMENT_RETENTION_MONTHS = 12 as const;

/**
 * Error codes the pages turn into friendly messages (i18n-native-flow):
 *   not_accepted            the request is not accepted (or was closed)
 *   contract_exists         Roomly already prepared the contract: dates are fixed
 *   city_not_supported      contracts are only available in Napoli
 *   listing_data_missing    concordato listing without the Napoli data: edit the listing
 *   sheet_unknown / surface_missing  Napoli data not usable: edit the listing
 *   rent_out_of_range       rent outside the accordo range (monthlyMin / monthlyMax)
 *   concordato_not_allowed  the dates fit no contract type (6–36 months, or 1–18 with a need)
 *   start_in_past / start_too_far    first day before today or too far ahead
 *   proposal_not_found      the proposal is not waiting for an answer any more
 *   own_proposal            a person cannot accept their own proposal
 *   need_not_declared       no proposal declares a need of this person
 *   declaration_not_needed  the agreed contract is not a transitorio studenti
 *   declaration_exists      a declaration is already under review or approved
 *   lives_in_napoli         the student's residence is in Napoli (no transitorio studenti)
 *   file_missing            the PDF was not uploaded (or belongs to someone else)
 *   not_4_4 / notice_too_late / already_communicated / date_in_future  4+4 events
 */
export const NATIVE_FLOW_ERROR_CODES = [
  "invalid",
  "not_accepted",
  "contract_exists",
  "city_not_supported",
  "listing_data_missing",
  "sheet_unknown",
  "surface_missing",
  "rent_out_of_range",
  "concordato_not_allowed",
  "start_in_past",
  "start_too_far",
  "proposal_not_found",
  "own_proposal",
  "need_not_declared",
  "declaration_not_needed",
  "declaration_exists",
  "lives_in_napoli",
  "file_missing",
  "not_4_4",
  "notice_too_late",
  "already_communicated",
  "date_in_future",
] as const;
export type NativeFlowErrorCode = (typeof NATIVE_FLOW_ERROR_CODES)[number];

/** Why Roomly cannot prepare the contract of an accepted request yet (admin desk). */
export const CONTRACT_BLOCKED_REASONS = [
  "coverage_missing",
  "proposal_missing",
  "declaration_missing",
  "declaration_review",
  "need_document_missing",
] as const;
export type ContractBlockedReason = (typeof CONTRACT_BLOCKED_REASONS)[number];

// ===================== SCHEMAS =====================

const IsoDate = zod.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a YYYY-MM-DD date");

export const PROPOSAL_STATUSES = ["in_attesa", "accettata", "rifiutata", "superata", "ritirata"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/** POST /conversations/:id/proposals. The end date is ignored for a 4+4 (computed from the start). */
export const ProposeTermsBody = zod.object({
  startDate: IsoDate,
  endDate: IsoDate.nullable(),
  monthlyRent: zod.number().finite().positive().max(20_000),
  /** Transitorio ordinario: the need (art. 15 of the accordo) of the owner or of the tenant. */
  need: OrdinaryNeedSchema.nullable(),
});
export type ProposeTermsBody = zod.infer<typeof ProposeTermsBody>;

export const ContractProposal = zod.object({
  id: zod.number(),
  by: zod.enum(["proprietario", "studente"]),
  /** Made by the person asking. */
  mine: zod.boolean(),
  startDate: IsoDate,
  endDate: IsoDate,
  monthlyRent: zod.number(),
  type: ContractTypeSchema,
  need: zod
    .object({ party: zod.enum(ORDINARY_NEED_PARTIES), reason: zod.string(), detail: zod.string().nullable() })
    .nullable(),
  status: zod.enum(PROPOSAL_STATUSES),
  createdAt: zod.string(),
});
export type ContractProposal = zod.infer<typeof ContractProposal>;

/** Allowed monthly rent per concordato type, for the hint under the rent field. */
const RentRange = zod.object({ monthlyMin: zod.number(), monthlyMax: zod.number() });

export const ConversationProposalsResponse = zod.object({
  role: zod.enum(["proprietario", "studente"]),
  /** The person asking may make a proposal now (false = blockedReason says why). */
  canPropose: zod.boolean(),
  blockedReason: zod.enum(NATIVE_FLOW_ERROR_CODES).nullable(),
  /** Listing to edit when its Napoli data are missing (owner only). */
  listingId: zod.number(),
  regime: RentRegimeSchema,
  /** The listing price: the rent field starts from it. */
  suggestedRent: zod.number(),
  ranges: zod.object({
    transitorio_studenti: RentRange.nullable(),
    transitorio_ordinario: RentRange.nullable(),
  }),
  /** Proposal waiting for an answer, and the accepted one (both may exist: a new date change in progress). */
  pending: ContractProposal.nullable(),
  accepted: ContractProposal.nullable(),
  /** The accepted proposal has a need and its PDF was uploaded. */
  needDocumentUploaded: zod.boolean(),
  /** The person asking is the one who must upload the need PDF. */
  needDocumentMine: zod.boolean(),
  contractExists: zod.boolean(),
});
export type ConversationProposalsResponse = zod.infer<typeof ConversationProposalsResponse>;

export const DECLARATION_STATUSES = ["in_revisione", "approvata", "rifiutata"] as const;
export type DeclarationStatus = (typeof DECLARATION_STATUSES)[number];

/** POST /conversations/:id/declaration (the PDF is uploaded first, its id goes in fileId). */
export const StudentDeclarationBody = zod.object({
  university: zod.string().trim().min(2).max(DECLARATION_LIMITS.UNIVERSITY_MAX_CHARS),
  course: zod.string().trim().min(2).max(DECLARATION_LIMITS.COURSE_MAX_CHARS),
  residenceCity: zod.string().trim().min(2).max(DECLARATION_LIMITS.CITY_MAX_CHARS),
  fileId: zod.number().int().positive(),
  /** "Dichiaro che i dati sono veri": must be ticked. */
  truthful: zod.literal(true),
});
export type StudentDeclarationBody = zod.infer<typeof StudentDeclarationBody>;

/** What the student sees of the latest declaration. */
export const StudentDeclarationStatus = zod.object({
  status: zod.enum(DECLARATION_STATUSES),
  /** Reason of a refusal, written by Roomly. */
  note: zod.string().nullable(),
  university: zod.string(),
  course: zod.string(),
  residenceCity: zod.string(),
});
export type StudentDeclarationStatus = zod.infer<typeof StudentDeclarationStatus>;

export const UploadedRequestFile = zod.object({ id: zod.number() });

export const AdminDeclarationItem = zod.object({
  id: zod.number(),
  conversationId: zod.number(),
  studentName: zod.string(),
  roomTitle: zod.string(),
  university: zod.string(),
  course: zod.string(),
  residenceCity: zod.string(),
  documentId: zod.number(),
  createdAt: zod.string(),
});
export const AdminDeclarationsResponse = zod.object({ items: zod.array(AdminDeclarationItem) });
export type AdminDeclarationItem = zod.infer<typeof AdminDeclarationItem>;

export const AdminDeclarationDecisionBody = zod
  .object({ approve: zod.boolean(), note: zod.string().trim().max(DECLARATION_LIMITS.NOTE_MAX_CHARS).optional() })
  .refine((body) => body.approve || Boolean(body.note), { message: "note", path: ["note"] });

/** POST /me/contracts/:id/withdrawal: the day the student communicated it (today or earlier). */
export const WithdrawalBody = zod.object({ date: IsoDate });

/** POST /owner/contracts/:id/notice: the day the notice was sent and the art. 3 reason. */
export const OwnerNoticeBody = zod.object({ date: IsoDate, reason: zod.enum(ART3_REASONS) });

export const NativeFlowErrorResponse = zod.object({
  error: zod.string(),
  code: zod.enum(NATIVE_FLOW_ERROR_CODES),
  monthlyMin: zod.number().optional(),
  monthlyMax: zod.number().optional(),
});
export type NativeFlowErrorResponse = zod.infer<typeof NativeFlowErrorResponse>;
