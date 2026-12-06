import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { customFetch } from '../../local-libs/api-client-react/src/custom-fetch';
import {
  API_BASE_PATH,
  CONTRACT_FILE_MIME,
  FLOW_ROUTE_PATHS,
  NATIVE_FLOW_ROUTE_PATHS,
  type AdminDeclarationItem,
  type Art3Reason,
  type ConversationProposalsResponse,
  type NativeFlowErrorResponse,
  type ProposeTermsBody,
  type StudentDeclarationBody,
} from '@workspace/api-zod';
import { getListMessagesQueryKey } from '@workspace/api-client-react';
import { getStudentContractQueryKey } from '@/hooks/use-student-contract';
import { getOwnerContractsQueryKey } from '@/hooks/use-owner-contracts';

// Hooks for contracts prepared by Roomly under the Napoli rules ("Fase B"):
// dates and rent proposed in the chat, the need PDF, the student's
// declaration, the attestazione (admin) and the 4+4 withdrawal / notice.

const url = (path: string, params: Record<string, string | number> = {}) =>
  `${API_BASE_PATH}${Object.entries(params).reduce((acc, [key, value]) => acc.replace(`:${key}`, String(value)), path)}`;

const get = <T>(path: string) => customFetch<T>(path, { method: 'GET', credentials: 'include' });
const post = <T>(path: string, body?: unknown) =>
  customFetch<T>(path, { method: 'POST', credentials: 'include', body: body === undefined ? undefined : JSON.stringify(body) });
/** Raw PDF upload (the server checks the bytes again). */
const postPdf = <T>(path: string, file: File) =>
  customFetch<T>(path, { method: 'POST', credentials: 'include', headers: { 'Content-Type': CONTRACT_FILE_MIME }, body: file });

/** The `{ code, monthlyMin, monthlyMax }` of an error response, if the server sent one. */
export function nativeFlowErrorOf(error: unknown): Partial<NativeFlowErrorResponse> | null {
  const data = (error as { data?: unknown } | null)?.data;
  return data && typeof data === 'object' && 'code' in data ? (data as Partial<NativeFlowErrorResponse>) : null;
}

// ===================== PROPOSALS (chat) =====================

export const proposalsKey = (conversationId: number) => [url(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_PROPOSALS, { id: conversationId })] as const;

export function useConversationProposals(conversationId: number | null) {
  return useQuery({
    queryKey: proposalsKey(conversationId ?? 0),
    queryFn: () => get<ConversationProposalsResponse>(proposalsKey(conversationId ?? 0)[0]),
    enabled: conversationId != null,
  });
}

/** Propose / accept / refuse dates and rent, and upload the need PDF. Each step also writes a line in the chat. */
export function useProposalActions(conversationId: number) {
  const client = useQueryClient();
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: proposalsKey(conversationId) }),
      client.invalidateQueries({ queryKey: getListMessagesQueryKey(conversationId) }),
      client.invalidateQueries({ queryKey: getStudentContractQueryKey() }),
    ]);
  const propose = useMutation({
    mutationFn: (body: ProposeTermsBody) => post(url(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_PROPOSALS, { id: conversationId }), body),
    onSettled: refresh,
  });
  const accept = useMutation({
    mutationFn: (proposalId: number) =>
      post(url(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_PROPOSAL_ACCEPT, { id: conversationId, proposalId })),
    onSettled: refresh,
  });
  const reject = useMutation({
    mutationFn: (proposalId: number) =>
      post(url(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_PROPOSAL_REJECT, { id: conversationId, proposalId })),
    onSettled: refresh,
  });
  const uploadNeed = useMutation({
    mutationFn: (file: File) => postPdf<{ id: number }>(url(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_NEED_DOCUMENT, { id: conversationId }), file),
    onSettled: refresh,
  });
  return { propose, accept, reject, uploadNeed };
}

// ===================== STUDENT DECLARATION =====================

export function useStudentDeclaration(conversationId: number) {
  const client = useQueryClient();
  const uploadFile = useMutation({
    mutationFn: (file: File) => postPdf<{ id: number }>(url(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_DECLARATION_FILE, { id: conversationId }), file),
  });
  const send = useMutation({
    mutationFn: (body: StudentDeclarationBody) => post(url(NATIVE_FLOW_ROUTE_PATHS.CONVERSATION_DECLARATION, { id: conversationId }), body),
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: getStudentContractQueryKey() }),
        client.invalidateQueries({ queryKey: getListMessagesQueryKey(conversationId) }),
      ]),
  });
  return { uploadFile, send };
}

// ===================== 4+4: WITHDRAWAL AND NOTICE =====================

export function useStudentWithdrawal() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ contractId, date }: { contractId: number; date: string }) =>
      post<{ effectiveEnd: string }>(url(NATIVE_FLOW_ROUTE_PATHS.ME_CONTRACT_WITHDRAWAL, { id: contractId }), { date }),
    onSettled: () => client.invalidateQueries({ queryKey: getStudentContractQueryKey() }),
  });
}

export function useOwnerNotice() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ contractId, date, reason }: { contractId: number; date: string; reason: Art3Reason }) =>
      post<{ effectiveEnd: string }>(url(NATIVE_FLOW_ROUTE_PATHS.OWNER_CONTRACT_NOTICE, { id: contractId }), { date, reason }),
    onSettled: () => client.invalidateQueries({ queryKey: getOwnerContractsQueryKey() }),
  });
}

// ===================== ADMIN =====================

const declarationsKey = [url(NATIVE_FLOW_ROUTE_PATHS.ADMIN_DECLARATIONS)] as const;
const adminContractsKey = [url(FLOW_ROUTE_PATHS.ADMIN_CONTRACTS)] as const;

export function useAdminDeclarations() {
  return useQuery({ queryKey: declarationsKey, queryFn: () => get<{ items: AdminDeclarationItem[] }>(declarationsKey[0]) });
}

export function useAdminDecideDeclaration() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, approve, note }: { id: number; approve: boolean; note?: string }) =>
      post(url(NATIVE_FLOW_ROUTE_PATHS.ADMIN_DECLARATION_DECISION, { id }), { approve, note }),
    // The contract desk shows whether the request can be prepared now.
    onSettled: () =>
      Promise.all([client.invalidateQueries({ queryKey: declarationsKey }), client.invalidateQueries({ queryKey: adminContractsKey })]),
  });
}

/** Opens a PDF of a request (declaration, need) with a short-lived link. */
export const openAdminRequestDocument = async (conversationId: number, docId: number) => {
  const { url: fileUrl } = await get<{ url: string }>(url(NATIVE_FLOW_ROUTE_PATHS.ADMIN_REQUEST_DOCUMENT, { id: conversationId, docId }));
  window.open(fileUrl, '_blank', 'noopener,noreferrer');
};

export function useAdminUploadAttestation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ contractId, file }: { contractId: number; file: File }) =>
      postPdf(url(NATIVE_FLOW_ROUTE_PATHS.ADMIN_CONTRACT_ATTESTATION, { id: contractId }), file),
    onSettled: () => client.invalidateQueries({ queryKey: adminContractsKey }),
  });
}
