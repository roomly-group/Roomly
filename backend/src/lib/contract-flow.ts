import { supabaseAdmin } from "./supabase-admin.js";
import type {
  ContractBlockedReason,
  ContractProposal,
  ContractType,
  DeclarationStatus,
  OrdinaryNeedParty,
  ProposalStatus,
  StudentDeclarationStatus,
} from "@workspace/api-zod";

// State of the "Fase B" flow of a request (migration 026): the proposals of
// dates and rent made in the chat, the student's declaration and the PDFs of
// the request. Shared by the chat routes (routes/native-flow.ts), the admin
// desk and the student's contract page (routes/contracts.ts).

// ===================== CONFIGURATION =====================

export const PROPOSALS_TABLE = "proposte_contratto" as const;
export const DECLARATIONS_TABLE = "dichiarazioni_studente" as const;
export const DOCUMENTS_TABLE = "contratti_documenti" as const;
/** Private bucket of the contract PDFs (migration 025). */
export const CONTRACTS_BUCKET = "contratti" as const;

const PROPOSAL_SELECT =
  "id, conversazione_id, proposta_da, ruolo, data_inizio, data_fine, canone_mensile, esigenza_parte, esigenza_motivo, esigenza_dettaglio, tipo_derivato, stato, created_at";
const DECLARATION_SELECT = "id, conversazione_id, studente_id, universita, corso, comune_residenza, documento_id, stato, nota_admin, created_at";

// ===================== TYPES =====================

export type ProposalRow = {
  id: number;
  conversazione_id: number;
  proposta_da: string | null;
  ruolo: "proprietario" | "studente";
  data_inizio: string;
  data_fine: string;
  canone_mensile: number | string;
  esigenza_parte: OrdinaryNeedParty | null;
  esigenza_motivo: string | null;
  esigenza_dettaglio: string | null;
  tipo_derivato: ContractType;
  stato: ProposalStatus;
  created_at: string;
};

export type DeclarationRow = {
  id: number;
  conversazione_id: number;
  studente_id: string;
  universita: string;
  corso: string;
  comune_residenza: string;
  documento_id: number;
  stato: DeclarationStatus;
  nota_admin: string | null;
  created_at: string;
};

export type RequestDocumentRow = { id: number; conversazione_id: number; tipo: string; created_at: string };

/** Everything the flow knows about one request. */
export type RequestFlowState = {
  pending: ProposalRow | null;
  accepted: ProposalRow | null;
  /** The latest declaration (a refused one stays until the student sends a new one). */
  declaration: DeclarationRow | null;
  documents: RequestDocumentRow[];
};

const EMPTY_STATE: RequestFlowState = { pending: null, accepted: null, declaration: null, documents: [] };

// ===================== MAPPING =====================

/** A proposal as the person `viewerRole` sees it (null viewer = an admin: `mine` is false). */
export const toProposal = (row: ProposalRow, viewerRole: "proprietario" | "studente" | null): ContractProposal => ({
  id: row.id,
  by: row.ruolo,
  mine: viewerRole === row.ruolo,
  startDate: row.data_inizio,
  endDate: row.data_fine,
  monthlyRent: Number(row.canone_mensile),
  type: row.tipo_derivato,
  need: row.esigenza_parte && row.esigenza_motivo
    ? { party: row.esigenza_parte, reason: row.esigenza_motivo, detail: row.esigenza_dettaglio }
    : null,
  status: row.stato,
  createdAt: row.created_at,
});

export const toDeclarationStatus = (row: DeclarationRow): StudentDeclarationStatus => ({
  status: row.stato,
  note: row.stato === "rifiutata" ? row.nota_admin : null,
  university: row.universita,
  course: row.corso,
  residenceCity: row.comune_residenza,
});

/** The person ("proprietario" or "conduttore" in the need) that matches a chat role. */
export const needPartyOf = (role: "proprietario" | "studente"): OrdinaryNeedParty => (role === "proprietario" ? "proprietario" : "conduttore");

// ===================== LOADING =====================

/**
 * Flow state of many requests in three queries (admin desk, student page).
 * Requests with nothing yet get an empty state.
 */
export async function loadRequestFlowStates(conversationIds: number[]): Promise<Map<number, RequestFlowState>> {
  const states = new Map<number, RequestFlowState>();
  const ids = [...new Set(conversationIds)];
  if (!ids.length) return states;
  const [proposals, declarations, documents] = await Promise.all([
    supabaseAdmin.from(PROPOSALS_TABLE).select(PROPOSAL_SELECT).in("conversazione_id", ids).in("stato", ["in_attesa", "accettata"]),
    supabaseAdmin.from(DECLARATIONS_TABLE).select(DECLARATION_SELECT).in("conversazione_id", ids).order("created_at", { ascending: false }),
    supabaseAdmin
      .from(DOCUMENTS_TABLE)
      .select("id, conversazione_id, tipo, created_at")
      .in("conversazione_id", ids)
      .in("tipo", ["esigenza", "iscrizione_universita"])
      .order("created_at", { ascending: false }),
  ]);
  if (proposals.error) throw proposals.error;
  if (declarations.error) throw declarations.error;
  if (documents.error) throw documents.error;

  const stateOf = (id: number) => {
    let state = states.get(id);
    if (!state) {
      state = { ...EMPTY_STATE, documents: [] };
      states.set(id, state);
    }
    return state;
  };
  for (const row of (proposals.data ?? []) as ProposalRow[]) {
    const state = stateOf(row.conversazione_id);
    if (row.stato === "in_attesa") state.pending = row;
    else state.accepted = row;
  }
  // Newest first: the first one seen is the latest.
  for (const row of (declarations.data ?? []) as DeclarationRow[]) {
    const state = stateOf(row.conversazione_id);
    if (!state.declaration) state.declaration = row;
  }
  for (const row of (documents.data ?? []) as RequestDocumentRow[]) stateOf(row.conversazione_id).documents.push(row);
  return states;
}

export async function loadRequestFlowState(conversationId: number): Promise<RequestFlowState> {
  return (await loadRequestFlowStates([conversationId])).get(conversationId) ?? { ...EMPTY_STATE, documents: [] };
}

/** The PDF proving the need of the accepted transitorio ordinario was uploaded. */
export const hasNeedDocument = (state: RequestFlowState) => state.documents.some((doc) => doc.tipo === "esigenza");

/**
 * Why Roomly cannot prepare the contract yet (null = it can):
 * deposit/guarantee chosen, dates and rent accepted, and the documents the type needs.
 */
export function contractBlockedReason(state: RequestFlowState, coverageChosen: boolean): ContractBlockedReason | null {
  if (!coverageChosen) return "coverage_missing";
  const accepted = state.accepted;
  if (!accepted) return "proposal_missing";
  if (accepted.tipo_derivato === "transitorio_studenti") {
    if (!state.declaration || state.declaration.stato === "rifiutata") return "declaration_missing";
    if (state.declaration.stato === "in_revisione") return "declaration_review";
  }
  if (accepted.tipo_derivato === "transitorio_ordinario" && !hasNeedDocument(state)) return "need_document_missing";
  return null;
}
