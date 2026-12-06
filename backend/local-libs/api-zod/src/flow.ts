import * as zod from "zod";
import { ContractTypeSchema, RentRegimeSchema } from "./concordato-napoli";
import { CONTRACT_BLOCKED_REASONS, ContractProposal, StudentDeclarationStatus } from "./native-flow";

// The MVP rental flow (migration 024): deposit/guarantee, Roomly check visit,
// guarantee pre-approval, room visits, entry fee and payments. Shared by the
// backend routes and the frontend pages so amounts and rules live in one place.

// ===================== CONFIGURATION =====================

/**
 * The rent guarantee (instead of the deposit) is live. While false, owners
 * only see "cauzione" on the listing form, students see no pre-approval and
 * no "senza cauzione" filter, and every request goes with a deposit.
 */
export const GUARANTEE_ENABLED = false as const;

/**
 * Highest monthly rent per room that still fits the Napoli territorial
 * agreement for student contracts (L. 431/1998 art. 5, accordo territoriale).
 * shortcut: one flat cap per room, upgrade to the agreement's zone/m² bands
 * when listings store the area (m²) and the zone.
 */
export const NAPLES_STUDENT_RENT_MAX_EUR = 500 as const;

/** Cities the territorial-agreement check applies to (stanze.citta, Italian name). */
export const TERRITORIAL_AGREEMENT_CITIES: readonly string[] = ["Napoli"];

/** English city names some address pickers return, saved in Italian. */
export const CITY_ITALIAN_NAMES: Readonly<Record<string, string>> = {
  Naples: "Napoli",
  Rome: "Roma",
  Milan: "Milano",
  Turin: "Torino",
  Florence: "Firenze",
  Venice: "Venezia",
  Genoa: "Genova",
};

/** Entry fee the student pays at signing ("quota d'ingresso", never "commissione"), euro. */
export const STUDENT_ENTRY_FEE_EUR = 149 as const;

/**
 * What Roomly keeps from the FIRST month before it reaches the owner.
 * The lower fee applies up to OWNER_FIRST_MONTH_FEE_THRESHOLD_EUR of rent.
 */
export const OWNER_FIRST_MONTH_FEE_LOW_EUR = 60 as const;
export const OWNER_FIRST_MONTH_FEE_HIGH_EUR = 99 as const;
export const OWNER_FIRST_MONTH_FEE_THRESHOLD_EUR = 400 as const;

/** Monthly management fee ("Gestione Roomly") kept from each rent after moving in, euro. */
export const MONTHLY_MANAGEMENT_FEE_EUR = 25 as const;

/** An owner who misses this many room visits of one listing gets the listing suspended. */
export const OWNER_NO_SHOW_SUSPEND_AFTER = 2 as const;

/** Visit reminder sent this long before the visit (hours). */
export const VISIT_REMINDER_HOURS_BEFORE = 24 as const;

/** The student may report an owner no-show up to this long after the visit (hours). */
export const VISIT_NO_SHOW_REPORT_WINDOW_HOURS = 48 as const;

/** Length of one visit slot (minutes) and the most future slots an owner may keep per room. */
export const VISIT_SLOT_MINUTES = 30 as const;
export const VISIT_SLOTS_MAX_PER_ROOM = 40 as const;

/** Guarantee pre-approval: income documents (files) per student and size of each. */
export const GUARANTEE_DOCUMENTS_MAX = 6 as const;
export const GUARANTEE_DOCUMENT_MAX_BYTES = 10_485_760 as const;
export const GUARANTEE_DOCUMENT_TYPES = ["application/pdf", "image/jpeg", "image/png"] as const;

export const FLOW_ROUTE_PATHS = {
  ROOM_VISIT_SLOTS: "/owner/listings/:id/visit-slots",
  ROOM_VISIT_SLOT_BY_ID: "/owner/listings/:id/visit-slots/:slotId",
  CONVERSATION_VISITS: "/conversations/:id/visits",
  CONVERSATION_VISIT_CANCEL: "/conversations/:id/visits/:visitId/cancel",
  CONVERSATION_VISIT_NO_SHOW: "/conversations/:id/visits/:visitId/no-show",
  CONVERSATION_COVERAGE: "/conversations/:id/coverage",
  ME_GUARANTEE: "/me/guarantee",
  ME_GUARANTEE_DOCUMENT: "/me/guarantee/document",
  ADMIN_GUARANTEES: "/admin/guarantees",
  ADMIN_GUARANTEE_DOCUMENT: "/admin/guarantees/:id/documents/:index",
  ADMIN_GUARANTEE_DECISION: "/admin/guarantees/:id/decision",
  ADMIN_LISTINGS_TO_VERIFY: "/admin/listings/to-verify",
  ADMIN_LISTING_VERIFY: "/admin/listings/:id/verify",
  ADMIN_CONTRACTS: "/admin/contracts",
  ADMIN_CONTRACT_CREATE: "/admin/contracts",
  ADMIN_CONTRACT_STATUS: "/admin/contracts/:id/status",
  ADMIN_CONTRACT_MOVE_IN: "/admin/contracts/:id/move-in",
  ME_CONTRACT_PAY: "/me/contract/:id/pay",
  OWNER_PAYOUTS_ONBOARDING: "/owner/payouts/onboarding",
  STRIPE_WEBHOOK: "/stripe/webhook",
} as const;

// ===================== LISTINGS =====================

export const LISTING_DEPOSIT_MODES = ["solo_cauzione", "cauzione_o_garanzia", "solo_garanzia"] as const;
export type ListingDepositMode = (typeof LISTING_DEPOSIT_MODES)[number];
export const ListingDepositModeSchema = zod.enum(LISTING_DEPOSIT_MODES);

export const LISTING_VERIFICATION_STATUSES = ["in_verifica", "verificato"] as const;
export type ListingVerificationStatus = (typeof LISTING_VERIFICATION_STATUSES)[number];

/** The deposit modes an owner may pick today (only "cauzione" until the guarantee is live). */
export const availableDepositModes = (): readonly ListingDepositMode[] =>
  GUARANTEE_ENABLED ? LISTING_DEPOSIT_MODES : ["solo_cauzione"];

/** Saved deposit mode, forced to "solo_cauzione" while the guarantee is not live. */
export const effectiveDepositMode = (mode: ListingDepositMode | null | undefined): ListingDepositMode =>
  GUARANTEE_ENABLED && mode ? mode : "solo_cauzione";

/** A room offers "senza cauzione" (the guarantee instead of a deposit). */
export const offersNoDeposit = (mode: ListingDepositMode | null | undefined) =>
  effectiveDepositMode(mode) !== "solo_cauzione";

/** Italian name of a city ("Naples" -> "Napoli"); unknown names are kept. */
export const italianCityName = (city: string) => CITY_ITALIAN_NAMES[city.trim()] ?? city.trim();

/**
 * True when the rent is above the Napoli territorial agreement, so the student
 * contract (contratto transitorio per studenti) cannot be used.
 */
export const exceedsTerritorialAgreement = (price: number, city: string | null | undefined) =>
  Boolean(city && TERRITORIAL_AGREEMENT_CITIES.includes(italianCityName(city))) && price > NAPLES_STUDENT_RENT_MAX_EUR;

// ===================== MONEY =====================

/** Roomly's cut of the first month (€60 or €99, by rent). */
export const ownerFirstMonthFee = (monthlyRent: number) =>
  monthlyRent <= OWNER_FIRST_MONTH_FEE_THRESHOLD_EUR ? OWNER_FIRST_MONTH_FEE_LOW_EUR : OWNER_FIRST_MONTH_FEE_HIGH_EUR;

/** What the student pays at signing and what reaches the owner after moving in. */
export function signingPayment(monthlyRent: number) {
  const ownerFee = Math.min(monthlyRent, ownerFirstMonthFee(monthlyRent));
  return {
    entryFee: STUDENT_ENTRY_FEE_EUR,
    firstMonth: monthlyRent,
    total: STUDENT_ENTRY_FEE_EUR + monthlyRent,
    ownerFee,
    ownerReceives: monthlyRent - ownerFee,
  };
}

/** One monthly rent after moving in: the owner receives it minus the management fee. */
export function monthlyRentPayment(monthlyRent: number) {
  const fee = Math.min(monthlyRent, MONTHLY_MANAGEMENT_FEE_EUR);
  return { rent: monthlyRent, ownerFee: fee, ownerReceives: monthlyRent - fee };
}

// ===================== VISITS =====================

export const VISIT_STATUSES = ["confermata", "annullata", "svolta", "proprietario_assente"] as const;
export type VisitStatus = (typeof VISIT_STATUSES)[number];

export const VisitSlot = zod.object({ id: zod.number(), start: zod.string(), end: zod.string(), booked: zod.boolean() });
export type VisitSlot = zod.infer<typeof VisitSlot>;

export const Visit = zod.object({
  id: zod.number(),
  start: zod.string(),
  end: zod.string(),
  status: zod.enum(VISIT_STATUSES),
  /** The student may still report that the owner did not come. */
  canReportNoShow: zod.boolean(),
});
export type Visit = zod.infer<typeof Visit>;

export const ConversationVisitsResponse = zod.object({
  /** Visits can be booked only once the request is accepted (the address is shared then). */
  canBook: zod.boolean(),
  /** Exact address, only after the request is accepted. */
  address: zod.string().nullable(),
  slots: zod.array(VisitSlot),
  visits: zod.array(Visit),
});
export type ConversationVisitsResponse = zod.infer<typeof ConversationVisitsResponse>;

export const BookVisitBody = zod.object({ slotId: zod.number().int().positive() });

export const CreateVisitSlotsBody = zod.object({
  /** Start times (ISO). Each slot lasts VISIT_SLOT_MINUTES. */
  starts: zod.array(zod.string().datetime({ offset: true })).min(1).max(20),
});

export const OwnerVisitSlotsResponse = zod.object({ slots: zod.array(VisitSlot) });

// ===================== DEPOSIT OR GUARANTEE =====================

export const COVERAGE_CHOICES = ["cauzione", "garanzia"] as const;
export type CoverageChoice = (typeof COVERAGE_CHOICES)[number];
export const ChooseCoverageBody = zod.object({ choice: zod.enum(COVERAGE_CHOICES) });

// ===================== GUARANTEE PRE-APPROVAL =====================

export const GUARANTEE_STATUSES = ["none", "in_revisione", "approvata", "rifiutata"] as const;
export type GuaranteeStatus = (typeof GUARANTEE_STATUSES)[number];

export const MyGuaranteeResponse = zod.object({
  enabled: zod.boolean(),
  status: zod.enum(GUARANTEE_STATUSES),
  documents: zod.number(),
  note: zod.string().nullable(),
});
export type MyGuaranteeResponse = zod.infer<typeof MyGuaranteeResponse>;

export const AdminGuaranteeItem = zod.object({
  id: zod.number(),
  studentId: zod.string(),
  studentName: zod.string(),
  status: zod.enum(["in_revisione", "approvata", "rifiutata"]),
  documents: zod.number(),
  createdAt: zod.string(),
});
export const AdminGuaranteesResponse = zod.object({ items: zod.array(AdminGuaranteeItem) });
export const AdminGuaranteeDecisionBody = zod.object({
  decision: zod.enum(["approvata", "rifiutata"]),
  note: zod.string().trim().max(500).optional(),
});

// ===================== ADMIN: LISTINGS AND CONTRACTS =====================

export const AdminListingToVerify = zod.object({
  id: zod.number(),
  title: zod.string(),
  address: zod.string(),
  price: zod.number(),
  ownerName: zod.string(),
  createdAt: zod.string(),
  overAgreementCap: zod.boolean(),
});
export const AdminListingsToVerifyResponse = zod.object({ items: zod.array(AdminListingToVerify) });

export const AdminContractRequest = zod.object({
  conversationId: zod.number(),
  roomTitle: zod.string(),
  roomAddress: zod.string(),
  studentName: zod.string(),
  ownerName: zod.string(),
  coverage: zod.enum(COVERAGE_CHOICES).nullable(),
  /** The proposal both people accepted in the chat: dates, rent and type of the contract. */
  proposal: ContractProposal.nullable(),
  /** Transitorio studenti: the latest declaration of the student. */
  declaration: StudentDeclarationStatus.nullable(),
  /** PDFs of the request (need, enrolment) the admin can open. */
  documents: zod.array(zod.object({ id: zod.number(), kind: zod.string(), createdAt: zod.string() })),
  /** Why the contract cannot be prepared yet (null = it can). */
  blockedReason: zod.enum(CONTRACT_BLOCKED_REASONS).nullable(),
});
export const AdminContractItem = zod.object({
  id: zod.number(),
  status: zod.string(),
  roomTitle: zod.string(),
  studentName: zod.string(),
  ownerName: zod.string(),
  startDate: zod.string(),
  endDate: zod.string(),
  monthlyRent: zod.number(),
  signingPaid: zod.boolean(),
  movedInOn: zod.string().nullable(),
  type: ContractTypeSchema,
  regime: RentRegimeSchema,
  /** Real end after a withdrawal or the owner's notice (4+4). */
  effectiveEnd: zod.string().nullable(),
  withdrawalOn: zod.string().nullable(),
  noticeOn: zod.string().nullable(),
  noticeReason: zod.string().nullable(),
});
export const AdminContractsResponse = zod.object({
  requests: zod.array(AdminContractRequest),
  contracts: zod.array(AdminContractItem),
  paymentsEnabled: zod.boolean(),
});
export type AdminContractsResponse = zod.infer<typeof AdminContractsResponse>;

/**
 * What a student may choose for a room: the deposit, the guarantee (needs the
 * pre-approval), or both. Only "cauzione" while the guarantee is not live.
 */
export function coverageOptionsFor(mode: ListingDepositMode | null | undefined, preApproved: boolean): CoverageChoice[] {
  const effective = effectiveDepositMode(mode);
  if (effective === "solo_cauzione") return ["cauzione"];
  if (effective === "solo_garanzia") return ["garanzia"];
  return preApproved ? ["cauzione", "garanzia"] : ["cauzione"];
}

export const PayContractBody = zod.object({ kind: zod.enum(["firma", "affitto"]) });
export const CheckoutResponse = zod.object({ url: zod.string() });
