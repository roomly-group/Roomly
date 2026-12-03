import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { customFetch } from '../../local-libs/api-client-react/src/custom-fetch';
import {
  API_BASE_PATH,
  CONTRACT_FILE_MIME,
  CONTRACT_IMPORT_ROUTE_PATHS,
  type AddContractDocumentBody,
  type AdminImportGuaranteeItem,
  type ContractDocumentKind,
  type ImportContractBody,
  type ImportErrorResponse,
  type ImportRoomsResponse,
  type ListingConcordatoResponse,
  type OwnerContractDetail,
  type UpdateListingConcordatoBody,
  type UploadedContractFile,
} from '@workspace/api-zod';
import { getOwnerContractsQueryKey } from '@/hooks/use-owner-contracts';

// Hooks for "Importa contratto": the wizard files, the owner's rooms, the
// import itself, the documents and payments of a contract, the rent regime of
// a listing and the admin review of the Roomly guarantee on imported contracts.

const url = (path: string, params: Record<string, string | number> = {}) =>
  `${API_BASE_PATH}${Object.entries(params).reduce((acc, [key, value]) => acc.replace(`:${key}`, String(value)), path)}`;

const get = <T>(path: string) => customFetch<T>(path, { method: 'GET', credentials: 'include' });
const send = <T>(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
  customFetch<T>(path, { method, credentials: 'include', body: body === undefined ? undefined : JSON.stringify(body) });

/** The `{ code, monthlyMin, monthlyMax }` of an import error response, if the server sent one. */
export function importErrorOf(error: unknown): Partial<ImportErrorResponse> | null {
  const data = (error as { data?: unknown } | null)?.data;
  return data && typeof data === 'object' && 'code' in data ? (data as Partial<ImportErrorResponse>) : null;
}

/** Opens a signed (short-lived) document link in a new tab. */
async function openSignedUrl(path: string) {
  const { url: fileUrl } = await get<{ url: string }>(path);
  window.open(fileUrl, '_blank', 'noopener,noreferrer');
}

// ===================== FILES =====================

/** Uploads one PDF (raw bytes, checked again by the server) and returns its id. */
export function useUploadContractFile() {
  return useMutation({
    mutationFn: ({ file, kind }: { file: File; kind: ContractDocumentKind }) =>
      customFetch<UploadedContractFile>(`${url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_FILES)}?kind=${encodeURIComponent(kind)}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': CONTRACT_FILE_MIME },
        body: file,
      }),
  });
}

/** Removes a wizard file the owner took back (not attached to a contract yet). */
export const deleteContractFile = (fileId: number) =>
  send('DELETE', url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_FILE_BY_ID, { fileId }));

// ===================== IMPORT =====================

export function useImportRooms() {
  return useQuery({
    queryKey: [url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_IMPORT_ROOMS)],
    queryFn: () => get<ImportRoomsResponse>(url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_IMPORT_ROOMS)),
  });
}

export function useImportContract() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ImportContractBody) =>
      send<{ id: number; type: string; tenantEmailSent: boolean }>('POST', url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_IMPORT), body),
    onSuccess: () => client.invalidateQueries({ queryKey: getOwnerContractsQueryKey() }),
  });
}

// ===================== DOCUMENTS AND PAYMENTS (owner) =====================

const detailKey = (contractId: number) => [url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_DETAIL, { id: contractId })] as const;

export function useOwnerContractDetail(contractId: number | null) {
  return useQuery({
    queryKey: detailKey(contractId ?? 0),
    queryFn: () => get<OwnerContractDetail>(detailKey(contractId ?? 0)[0]),
    enabled: contractId != null,
  });
}

export const openOwnerContractDocument = (contractId: number, docId: number) =>
  openSignedUrl(url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_DOCUMENT_BY_ID, { id: contractId, docId }));

export function useContractDetailActions(contractId: number) {
  const client = useQueryClient();
  // Dates, rent and status of the contract may change too: refresh the list as well.
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: detailKey(contractId) }),
      client.invalidateQueries({ queryKey: getOwnerContractsQueryKey() }),
    ]);
  const addDocument = useMutation({
    mutationFn: (body: AddContractDocumentBody) => send('POST', url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_CONTRACT_DOCUMENTS, { id: contractId }), body),
    onSettled: refresh,
  });
  const markPaid = useMutation({
    mutationFn: (paymentId: number) => send('POST', url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_PAYMENT_MARK_PAID, { id: paymentId })),
    onSettled: refresh,
  });
  return { addDocument, markPaid };
}

// ===================== LISTING RENT REGIME =====================

export const getListingConcordato = (listingId: number) =>
  get<ListingConcordatoResponse>(url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_LISTING_CONCORDATO, { id: listingId }));

export const saveListingConcordato = (listingId: number, body: UpdateListingConcordatoBody) =>
  send('PUT', url(CONTRACT_IMPORT_ROUTE_PATHS.OWNER_LISTING_CONCORDATO, { id: listingId }), body);

// ===================== ADMIN: GUARANTEE ON IMPORTED CONTRACTS =====================

const adminKey = [url(CONTRACT_IMPORT_ROUTE_PATHS.ADMIN_IMPORT_GUARANTEES)] as const;

export function useAdminImportGuarantees() {
  return useQuery({ queryKey: adminKey, queryFn: () => get<{ contracts: AdminImportGuaranteeItem[] }>(adminKey[0]) });
}

export const openAdminContractDocument = (contractId: number, docId: number) =>
  openSignedUrl(url(CONTRACT_IMPORT_ROUTE_PATHS.ADMIN_CONTRACT_DOCUMENT_BY_ID, { id: contractId, docId }));

export function useAdminDecideImportGuarantee() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, approve, note }: { id: number; approve: boolean; note?: string }) =>
      send('POST', url(CONTRACT_IMPORT_ROUTE_PATHS.ADMIN_IMPORT_GUARANTEE_DECISION, { id }), { approve, note }),
    onSettled: () => client.invalidateQueries({ queryKey: adminKey }),
  });
}
