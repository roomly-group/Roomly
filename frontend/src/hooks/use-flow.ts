import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { customFetch } from '../../local-libs/api-client-react/src/custom-fetch';
import {
  API_BASE_PATH,
  FLOW_ROUTE_PATHS,
  type AdminContractsResponse,
  type ConversationVisitsResponse,
  type CoverageChoice,
  type CreateOwnerContractInput,
  type MyGuaranteeResponse,
  type UpdateOwnerContractStatusInput,
  type VisitSlot,
} from '@workspace/api-zod';

// Hooks for the MVP flow: room visits, deposit or guarantee, payments,
// guarantee pre-approval and the Roomly (admin) desk.

const url = (path: string, params: Record<string, string | number> = {}) =>
  `${API_BASE_PATH}${Object.entries(params).reduce((acc, [key, value]) => acc.replace(`:${key}`, String(value)), path)}`;

const get = <T>(path: string) => customFetch<T>(path, { method: 'GET', credentials: 'include' });
const post = <T>(path: string, body?: unknown) =>
  customFetch<T>(path, { method: 'POST', credentials: 'include', body: body === undefined ? undefined : JSON.stringify(body) });

type AdminListingToVerify = { id: number; title: string; address: string; price: number; ownerName: string; createdAt: string; overAgreementCap: boolean };
type AdminGuaranteeItem = { id: number; studentId: string; studentName: string; status: 'in_revisione' | 'approvata' | 'rifiutata'; documents: number; createdAt: string };

// ===================== VISITS (chat) =====================

const visitsKey = (conversationId: number) => [url(FLOW_ROUTE_PATHS.CONVERSATION_VISITS, { id: conversationId })] as const;

export function useConversationVisits(conversationId: number | null) {
  return useQuery({
    queryKey: visitsKey(conversationId ?? 0),
    queryFn: () => get<ConversationVisitsResponse>(url(FLOW_ROUTE_PATHS.CONVERSATION_VISITS, { id: conversationId ?? 0 })),
    enabled: conversationId != null,
  });
}

export function useVisitAction(conversationId: number) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: visitsKey(conversationId) });
  const book = useMutation({
    mutationFn: (slotId: number) => post(url(FLOW_ROUTE_PATHS.CONVERSATION_VISITS, { id: conversationId }), { slotId }),
    onSettled: refresh,
  });
  const cancel = useMutation({
    mutationFn: (visitId: number) => post(url(FLOW_ROUTE_PATHS.CONVERSATION_VISIT_CANCEL, { id: conversationId, visitId })),
    onSettled: refresh,
  });
  const noShow = useMutation({
    mutationFn: (visitId: number) => post(url(FLOW_ROUTE_PATHS.CONVERSATION_VISIT_NO_SHOW, { id: conversationId, visitId })),
    onSettled: refresh,
  });
  return { book, cancel, noShow };
}

// ===================== VISIT SLOTS (owner) =====================

const slotsKey = (roomId: number) => [url(FLOW_ROUTE_PATHS.ROOM_VISIT_SLOTS, { id: roomId })] as const;

export function useRoomVisitSlots(roomId: number | null) {
  return useQuery({
    queryKey: slotsKey(roomId ?? 0),
    queryFn: () => get<{ slots: VisitSlot[] }>(url(FLOW_ROUTE_PATHS.ROOM_VISIT_SLOTS, { id: roomId ?? 0 })),
    enabled: roomId != null,
  });
}

export function useRoomVisitSlotActions(roomId: number) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: slotsKey(roomId) });
  const add = useMutation({
    mutationFn: (starts: string[]) => post(url(FLOW_ROUTE_PATHS.ROOM_VISIT_SLOTS, { id: roomId }), { starts }),
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: (slotId: number) =>
      customFetch(url(FLOW_ROUTE_PATHS.ROOM_VISIT_SLOT_BY_ID, { id: roomId, slotId }), { method: 'DELETE', credentials: 'include' }),
    onSettled: refresh,
  });
  return { add, remove };
}

// ===================== DEPOSIT OR GUARANTEE, PAYMENTS =====================

export function useChooseCoverage() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ conversationId, choice }: { conversationId: number; choice: CoverageChoice }) =>
      post(url(FLOW_ROUTE_PATHS.CONVERSATION_COVERAGE, { id: conversationId }), { choice }),
    onSettled: () => client.invalidateQueries(),
  });
}

/** Opens Stripe Checkout for the signing payment or a month of rent. */
export function usePayContract() {
  return useMutation({
    mutationFn: async ({ contractId, kind }: { contractId: number; kind: 'firma' | 'affitto' }) => {
      const { url: checkoutUrl } = await post<{ url: string }>(url(FLOW_ROUTE_PATHS.ME_CONTRACT_PAY, { id: contractId }), { kind });
      window.location.assign(checkoutUrl);
    },
  });
}

/** Opens the Stripe page where the owner adds the account that receives the rent. */
export function useOwnerPayoutsOnboarding() {
  return useMutation({
    mutationFn: async () => {
      const { url: onboardingUrl } = await post<{ url: string }>(url(FLOW_ROUTE_PATHS.OWNER_PAYOUTS_ONBOARDING));
      window.location.assign(onboardingUrl);
    },
  });
}

// ===================== GUARANTEE PRE-APPROVAL =====================

const guaranteeKey = [url(FLOW_ROUTE_PATHS.ME_GUARANTEE)] as const;

export function useMyGuarantee(enabled = true) {
  return useQuery({ queryKey: guaranteeKey, queryFn: () => get<MyGuaranteeResponse>(url(FLOW_ROUTE_PATHS.ME_GUARANTEE)), enabled });
}

export function useUploadGuaranteeDocument() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (file: File) =>
      customFetch(url(FLOW_ROUTE_PATHS.ME_GUARANTEE_DOCUMENT), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      }),
    onSettled: () => client.invalidateQueries({ queryKey: guaranteeKey }),
  });
}

// ===================== ADMIN (Roomly desk) =====================

const adminListingsKey = [url(FLOW_ROUTE_PATHS.ADMIN_LISTINGS_TO_VERIFY)] as const;
const adminGuaranteesKey = [url(FLOW_ROUTE_PATHS.ADMIN_GUARANTEES)] as const;
const adminContractsKey = [url(FLOW_ROUTE_PATHS.ADMIN_CONTRACTS)] as const;

export function useAdminListingsToVerify() {
  return useQuery({ queryKey: adminListingsKey, queryFn: () => get<{ items: AdminListingToVerify[] }>(adminListingsKey[0]) });
}

export function useAdminVerifyListing() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => post(url(FLOW_ROUTE_PATHS.ADMIN_LISTING_VERIFY, { id })),
    onSettled: () => client.invalidateQueries({ queryKey: adminListingsKey }),
  });
}

export function useAdminGuarantees() {
  return useQuery({ queryKey: adminGuaranteesKey, queryFn: () => get<{ items: AdminGuaranteeItem[] }>(adminGuaranteesKey[0]) });
}

export const openAdminGuaranteeDocument = async (id: number, index: number) => {
  const { url: fileUrl } = await get<{ url: string }>(url(FLOW_ROUTE_PATHS.ADMIN_GUARANTEE_DOCUMENT, { id, index }));
  window.open(fileUrl, '_blank', 'noopener,noreferrer');
};

export function useAdminDecideGuarantee() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, decision, note }: { id: number; decision: 'approvata' | 'rifiutata'; note?: string }) =>
      post(url(FLOW_ROUTE_PATHS.ADMIN_GUARANTEE_DECISION, { id }), { decision, note }),
    onSettled: () => client.invalidateQueries({ queryKey: adminGuaranteesKey }),
  });
}

export function useAdminContracts() {
  return useQuery({ queryKey: adminContractsKey, queryFn: () => get<AdminContractsResponse>(adminContractsKey[0]) });
}

export function useAdminContractActions() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: adminContractsKey });
  const create = useMutation({
    mutationFn: (input: CreateOwnerContractInput) => post<{ id: number }>(url(FLOW_ROUTE_PATHS.ADMIN_CONTRACT_CREATE), input),
    onSettled: refresh,
  });
  const status = useMutation({
    mutationFn: ({ id, ...input }: UpdateOwnerContractStatusInput & { id: number }) =>
      post(url(FLOW_ROUTE_PATHS.ADMIN_CONTRACT_STATUS, { id }), input),
    onSettled: refresh,
  });
  const moveIn = useMutation({
    mutationFn: (id: number) => post(url(FLOW_ROUTE_PATHS.ADMIN_CONTRACT_MOVE_IN, { id })),
    onSettled: refresh,
  });
  return { create, status, moveIn };
}
