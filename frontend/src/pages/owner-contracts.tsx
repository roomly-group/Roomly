import { useMemo, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { ChevronRight, CircleAlert, Download, FileText, FileUp, Loader2, MessageCircle, Search, Wallet, X } from 'lucide-react';
import { Link } from 'wouter';
import {
  ART3_REASONS,
  CONTRACT_EVENT_KINDS,
  SIGNED_CONTRACT_STATUSES,
  type Art3Reason,
  CONTRACT_FILE_MAX_BYTES,
  CONTRACT_FILE_MIME,
  type ContractEventKind,
  type ContractGroup,
  type ContractPaymentItem,
  type OwnerContractItem,
} from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { APP_ROUTES } from '@/lib/constants';
import { useFormat } from '@/hooks/use-format';
import { useToast } from '@/hooks/use-toast';
import { ownerContractsExportUrl, useOwnerContracts } from '@/hooks/use-owner-contracts';
import { useOwnerPayoutsOnboarding } from '@/hooks/use-flow';
import { useOwnerNotice } from '@/hooks/use-native-flow';
import { useNativeFlowErrorText } from '@/components/shared/native-flow-ui';
import {
  importErrorOf,
  openOwnerContractDocument,
  useContractDetailActions,
  useOwnerContractDetail,
  useUploadContractFile,
} from '@/hooks/use-contract-import';
import { AppShell, Avatar } from '@/components/layout/app-shell';
import { PageIntro } from '@/components/shared/page-intro';
import { QueryError } from '@/components/shared/query-error';
import { Button } from '@/components/shared/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];

// ===================== CONFIGURATION =====================

/** Stable selectors for the contract page. */
const OWNER_CONTRACTS_TEST_IDS = {
  LINK_EXPORT: 'link-export-contracts',
  LINK_IMPORT: 'link-import-contract',
  BUTTON_ADD_DOCUMENT: 'button-add-contract-document',
  BUTTON_SAVE_DOCUMENT: 'button-save-contract-document',
  PAYMENT_PREFIX: 'button-mark-paid-',
  BUTTON_PAYOUTS: 'button-owner-payouts',
  TAB_PREFIX: 'tab-contracts-',
  INPUT_SEARCH: 'input-search-contracts',
  ROW_PREFIX: 'row-contract-',
  SELECT_NOTICE_REASON: 'select-notice-reason',
  BUTTON_SAVE_NOTICE: 'button-save-owner-notice',
} as const;

/** Filter tabs in display order ("all" plus the backend's groups). */
const TABS: { key: 'all' | ContractGroup; label: TranslationKey }[] = [
  { key: 'all', label: 'contracts.tabAll' },
  { key: 'active', label: 'contracts.tabActive' },
  { key: 'to_sign', label: 'contracts.tabToSign' },
  { key: 'expiring', label: 'contracts.tabExpiring' },
  { key: 'ended', label: 'contracts.tabEnded' },
];

/** Contract steps on which the owner may still add documents (imported contracts): every signed step. */
const LIVE_STATUSES: readonly OwnerContractItem['status'][] = SIGNED_CONTRACT_STATUSES;

/** Signed steps still waiting for something before registration (counted in "to complete"). */
const TO_COMPLETE_STATUSES: readonly OwnerContractItem['status'][] = ['firmato', 'in_attesa_attestazione'];

const PAYMENT_METHOD_LABELS: Record<NonNullable<OwnerContractItem['paymentMethod']>, TranslationKey> = {
  stripe: 'contractDocs.management',
  bonifico: 'import.methodBonifico',
  contanti: 'import.methodContanti',
};

const TABLE_GRID_CLASS = 'lg:grid lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1.3fr)_minmax(0,1fr)_88px_minmax(0,1fr)_minmax(0,1.3fr)_20px] lg:items-center lg:gap-4';
const CARD_CLASS = 'rounded-2xl border border-pine/10 bg-paper shadow-rest';
const DIALOG_CONTENT_CLASS =
  'fixed inset-x-0 bottom-0 z-50 flex max-h-[90dvh] flex-col rounded-t-[20px] bg-paper pb-[env(safe-area-inset-bottom)] shadow-float data-[state=open]:animate-in data-[state=open]:slide-in-from-bottom-6 sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-full sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:pb-0 sm:data-[state=open]:slide-in-from-bottom-2';

// ===================== HELPERS =====================

/** Replaces {name}-style placeholders in a translated text. */
const fill = (text: string, values: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match));

/** Last day of the contract: the effective end (4+4 notice, withdrawal, renewal) wins over the written one. */
const endOf = (contract: OwnerContractItem) => contract.effectiveEnd ?? contract.endDate;

type Tone = 'neutral' | 'mint' | 'sun' | 'terracotta' | 'muted';

/** Badge text and colour: the step that needs attention wins over the period. */
function statusBadge(contract: OwnerContractItem): { label: TranslationKey; tone: Tone } {
  if (contract.status === 'bozza') return { label: 'contracts.statusDraft', tone: 'neutral' };
  if (contract.status === 'in_attesa_firma') return { label: 'contracts.statusWaiting', tone: 'neutral' };
  if (contract.status === 'annullato') return { label: 'contracts.statusCancelled', tone: 'muted' };
  if (contract.group === 'ended') return { label: 'contracts.statusEnded', tone: 'muted' };
  if (contract.status === 'in_attesa_attestazione') return { label: 'contracts.statusAttestation', tone: 'sun' };
  if (contract.status === 'firmato') return { label: 'contracts.statusToRegister', tone: 'sun' };
  if (contract.group === 'expiring') return { label: 'contracts.statusExpiring', tone: 'terracotta' };
  if (contract.status === 'rinnovato') return { label: 'contracts.statusRenewed', tone: 'mint' };
  return { label: 'contracts.statusActive', tone: 'mint' };
}

const TONE_CLASS: Record<Tone, { badge: string; dot: string }> = {
  neutral: { badge: 'bg-cream text-pine', dot: 'bg-sage' },
  mint: { badge: 'bg-mint-mist text-pine', dot: 'bg-shutter' },
  sun: { badge: 'bg-sun/15 text-amber-ink', dot: 'bg-sun' },
  terracotta: { badge: 'bg-terracotta-mist text-terracotta', dot: 'bg-terracotta' },
  muted: { badge: 'bg-cream text-sage', dot: 'bg-sage-placeholder' },
};

function StatusBadge({ contract }: { contract: OwnerContractItem }) {
  const { t } = useLanguage();
  const { label, tone } = statusBadge(contract);
  return (
    <span className={cn('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-black', TONE_CLASS[tone].badge)}>
      <span className={cn('h-1.5 w-1.5 rounded-full', TONE_CLASS[tone].dot)} aria-hidden />
      {t(label)}
    </span>
  );
}

/** "Prossimo passo": what the owner has to do next, or the last thing that happened. */
function useNextStep() {
  const { t } = useLanguage();
  const format = useFormat();
  return (contract: OwnerContractItem): string => {
    switch (contract.status) {
      case 'bozza':
        return t('contracts.nextDraft');
      case 'in_attesa_firma':
        return contract.signatureRequestedAt
          ? fill(t('contracts.nextWaitingSince'), { date: format.longDate(contract.signatureRequestedAt) })
          : t('contracts.statusWaiting');
      case 'annullato':
        return t('contracts.nextCancelled');
      default:
        break;
    }
    if (contract.group === 'ended') return fill(t('contracts.nextEnded'), { date: format.longDate(contract.endedOn ?? endOf(contract)) });
    if (contract.status === 'in_attesa_attestazione') return t('contracts.nextAttestation');
    if (contract.status === 'firmato' && contract.registrationDeadline) {
      return fill(t('contracts.nextRegister'), { date: format.longDate(contract.registrationDeadline) });
    }
    if (contract.group === 'expiring') return fill(t('contracts.nextExpiring'), { date: format.longDate(endOf(contract)) });
    return contract.registeredOn ? fill(t('contracts.nextRegistered'), { date: format.longDate(contract.registeredOn) }) : '';
  };
}

// ===================== PIECES =====================

function StatCard({ label, value, hint, accent }: { label: string; value: string; hint: string; accent?: boolean }) {
  return (
    <div className={cn(CARD_CLASS, 'px-5 py-4')}>
      <p className="text-sm font-extrabold text-pine">{label}</p>
      <p className={cn('mt-1.5 text-[34px] font-black leading-none tracking-[-0.04em] tabular-nums', accent ? 'text-terracotta' : 'text-pine')}>{value}</p>
      <p className="mt-2 text-xs leading-5 text-sage">{hint}</p>
    </div>
  );
}

function ImportedBadge() {
  const { t } = useLanguage();
  return (
    <span className="shrink-0 rounded-full bg-cream px-2 py-0.5 text-[11px] font-black text-sage" data-testid="badge-imported">
      {t('contractDocs.imported')}
    </span>
  );
}

function ContractRow({ contract, onOpen }: { contract: OwnerContractItem; onOpen: () => void }) {
  const { t } = useLanguage();
  const format = useFormat();
  const nextStep = useNextStep();
  const studentMeta = [contract.studentUniversity, contract.studentCourse].filter(Boolean).join(' · ');

  return (
    <li className="border-t border-line first:border-t-0">
      <button
        type="button"
        onClick={onOpen}
        className={cn(TABLE_GRID_CLASS, 'flex w-full flex-col gap-3 px-5 py-4 text-left transition-colors hover:bg-mint-mist/40')}
        data-testid={`${OWNER_CONTRACTS_TEST_IDS.ROW_PREFIX}${contract.id}`}
      >
        <div className="flex w-full items-start justify-between gap-3 lg:block">
          <div className="min-w-0">
            <p className="flex min-w-0 items-center gap-2">
              <span className="truncate font-black text-pine">{contract.roomTitle}</span>
              {contract.origin === 'importato' && <ImportedBadge />}
            </p>
            <p className="truncate text-xs text-sage">{contract.roomAddress}</p>
          </div>
          <span className="lg:hidden">
            <StatusBadge contract={contract} />
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-2.5">
          <Avatar name={contract.studentName} src={contract.studentPhotoUrl} size="sm" />
          <div className="min-w-0">
            <p className="truncate text-sm font-extrabold text-ink">{contract.studentName}</p>
            {studentMeta && <p className="truncate text-xs text-sage">{studentMeta}</p>}
          </div>
        </div>
        <div className="flex items-baseline gap-3 lg:block">
          <p className="text-sm text-ink">
            {format.monthYear(contract.startDate)} – {format.monthYear(endOf(contract))}
          </p>
          <p className="text-xs text-sage">{fill(t('contracts.months'), { n: contract.months })}</p>
          <p className="ml-auto text-sm font-black tabular-nums text-ink lg:hidden">
            {format.price(contract.monthlyRent)}
            <span className="font-bold text-sage">{t('contracts.perMonth')}</span>
          </p>
        </div>
        <p className="hidden text-sm font-black tabular-nums text-ink lg:block">{format.price(contract.monthlyRent)}</p>
        <span className="hidden lg:block">
          <StatusBadge contract={contract} />
        </span>
        <p className="text-xs leading-5 text-sage lg:text-ink">{nextStep(contract)}</p>
        <ChevronRight size={18} className="hidden text-sage lg:block" aria-hidden />
      </button>
    </li>
  );
}

function DialogShell({
  open,
  onOpenChange,
  title,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: React.ReactNode;
}) {
  const { t } = useLanguage();
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-scrim data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content aria-describedby={undefined} className={DIALOG_CONTENT_CLASS}>
          <div className="flex items-center justify-between gap-4 border-b border-line px-5 py-3">
            <DialogPrimitive.Title className="text-lg font-black tracking-[-0.03em] text-pine">{title}</DialogPrimitive.Title>
            <DialogPrimitive.Close
              aria-label={t('searchBar.close')}
              className="grid h-11 w-11 place-items-center rounded-full text-pine transition-colors hover:bg-mint-mist"
            >
              <X size={20} aria-hidden />
            </DialogPrimitive.Close>
          </div>
          <div className="overflow-y-auto px-5 py-5">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function DetailLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t border-line py-2.5 first:border-t-0">
      <dt className="text-sm text-sage">{label}</dt>
      <dd className="text-right text-sm font-extrabold text-ink">{value}</dd>
    </div>
  );
}

function ContractDialog({ contract, onClose }: { contract: OwnerContractItem | null; onClose: () => void }) {
  const { t } = useLanguage();
  const format = useFormat();
  const nextStep = useNextStep();

  return (
    <DialogShell open={contract != null} onOpenChange={(open) => !open && onClose()} title={contract?.roomTitle ?? ''}>
      {contract && (
        <div className="space-y-5">
          <div className="flex items-center gap-3">
            <Avatar name={contract.studentName} src={contract.studentPhotoUrl} />
            <div className="min-w-0 flex-1">
              <p className="truncate font-black text-pine">{contract.studentName}</p>
              <p className="truncate text-xs text-sage">{contract.roomAddress}</p>
            </div>
            <StatusBadge contract={contract} />
          </div>

          <p className="rounded-xl bg-cream px-4 py-3 text-sm font-bold text-pine">{nextStep(contract)}</p>

          <dl>
            <DetailLine
              label={t('contracts.detailPeriod')}
              value={`${format.longDate(contract.startDate)} – ${format.longDate(endOf(contract))}`}
            />
            {contract.firstTerm && <DetailLine label={t('ownerNotice.firstTerm')} value={format.longDate(contract.firstTerm)} />}
            <DetailLine label={t('contracts.detailRent')} value={format.price(contract.monthlyRent)} />
            {contract.deposit != null && <DetailLine label={t('contracts.detailDeposit')} value={format.price(contract.deposit)} />}
            {contract.signedOn && <DetailLine label={t('contracts.detailSigned')} value={format.longDate(contract.signedOn)} />}
            {contract.registeredOn && <DetailLine label={t('contracts.detailRegistered')} value={format.longDate(contract.registeredOn)} />}
            {contract.registrationReference && <DetailLine label={t('contracts.detailReference')} value={contract.registrationReference} />}
            {contract.endedOn && <DetailLine label={t('contracts.detailEnded')} value={format.longDate(contract.endedOn)} />}
            <DetailLine label={t('contractDocs.type')} value={t(`contractType.${contract.type}` as TranslationKey)} />
            {contract.paymentMethod && <DetailLine label={t('contractDocs.payment')} value={t(PAYMENT_METHOD_LABELS[contract.paymentMethod])} />}
          </dl>

          {contract.noticeOn && (
            <p className="rounded-xl bg-cream px-4 py-3 text-sm font-bold text-pine">
              {fill(t('ownerNotice.sentOn'), { date: format.longDate(contract.noticeOn), end: format.longDate(endOf(contract)) })}
            </p>
          )}
          {contract.withdrawalOn && (
            <p className="rounded-xl bg-cream px-4 py-3 text-sm font-bold text-pine">
              {fill(t('ownerNotice.withdrawalOn'), { date: format.longDate(contract.withdrawalOn), end: format.longDate(endOf(contract)) })}
            </p>
          )}
          {contract.noticeDeadline && contract.firstTerm && <OwnerNoticeForm contract={contract} />}

          {contract.origin === 'importato' ? <ImportedContractDetail contract={contract} /> : <p className="text-xs leading-5 text-sage">{t('flow.ownerRoomlyHandles')}</p>}

          {contract.conversationId != null && (
            <Link
              href={`${APP_ROUTES.OWNER_MESSAGES}/${contract.conversationId}`}
              className="inline-flex min-h-11 items-center gap-2 text-sm font-black text-shutter transition-colors hover:text-pine"
            >
              <MessageCircle size={16} aria-hidden /> {t('contracts.openChat')}
            </Link>
          )}
        </div>
      )}
    </DialogShell>
  );
}

// ===================== 4+4: OWNER NOTICE (DISDETTA) =====================

/** Today as YYYY-MM-DD in the browser's time zone (the server checks it again). */
const todayIso = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};

/**
 * 4+4: the owner records that they denied the renewal at the first term. Only
 * the art. 3 reasons are allowed, sent at least 6 months before the term; the
 * server checks both and the contract then ends at the first term.
 */
function OwnerNoticeForm({ contract }: { contract: OwnerContractItem }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const format = useFormat();
  const errorText = useNativeFlowErrorText();
  const notice = useOwnerNotice();
  const today = todayIso();
  const [reason, setReason] = useState<Art3Reason | ''>('');
  const [date, setDate] = useState(today);
  const [error, setError] = useState<string | null>(null);
  // The day sent can be neither in the future nor after the 6-month deadline.
  const maxDate = contract.noticeDeadline && contract.noticeDeadline < today ? contract.noticeDeadline : today;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!reason || !date) {
      setError(t('nativeContract.missingFields'));
      return;
    }
    setError(null);
    try {
      await notice.mutateAsync({ contractId: contract.id, date, reason });
      toast({ title: t('ownerNotice.done') });
    } catch (noticeError) {
      setError(errorText(noticeError));
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="space-y-3 rounded-2xl border border-line p-4">
      <h3 className="font-black text-pine">{t('ownerNotice.title')}</h3>
      <p className="text-sm leading-6 text-sage">
        {fill(t('ownerNotice.text'), {
          term: format.longDate(contract.firstTerm ?? contract.endDate),
          deadline: format.longDate(contract.noticeDeadline ?? today),
        })}
      </p>
      <label className="block">
        <span className="mb-1.5 block text-xs font-black text-pine">{t('ownerNotice.reason')}</span>
        <select
          value={reason}
          onChange={(e) => setReason(e.target.value as Art3Reason | '')}
          className="form-input h-12"
          data-testid={OWNER_CONTRACTS_TEST_IDS.SELECT_NOTICE_REASON}
        >
          <option value="">{t('ownerNotice.reasonPlaceholder')}</option>
          {ART3_REASONS.map((value) => (
            <option key={value} value={value}>
              {t(`ownerNotice.reason.${value}` as TranslationKey)}
            </option>
          ))}
        </select>
      </label>
      <label className="block">
        <span className="mb-1.5 block text-xs font-black text-pine">{t('ownerNotice.date')}</span>
        <input type="date" value={date} min={contract.startDate} max={maxDate} onChange={(e) => setDate(e.target.value)} className="form-input h-12" />
      </label>
      {error && (
        <p className="flex items-start gap-2 text-sm font-bold text-terracotta" role="alert">
          <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden /> {error}
        </p>
      )}
      <Button
        type="submit"
        variant="secondary"
        disabled={notice.isPending}
        className="w-full"
        data-testid={OWNER_CONTRACTS_TEST_IDS.BUTTON_SAVE_NOTICE}
      >
        {notice.isPending && <Loader2 size={16} className="animate-spin" aria-hidden />}
        {t('ownerNotice.button')}
      </Button>
    </form>
  );
}

// ===================== IMPORTED CONTRACT: DOCUMENTS AND PAYMENTS =====================

/** Turns a failed document request into a friendly, translated text. */
function useDocumentErrorText() {
  const { t } = useLanguage();
  const format = useFormat();
  return (error: unknown) => {
    const info = importErrorOf(error);
    if (info?.code === 'rent_out_of_range' && info.monthlyMin != null && info.monthlyMax != null) {
      return t('import.error.rent_out_of_range').replace('{min}', format.price(info.monthlyMin)).replace('{max}', format.price(info.monthlyMax));
    }
    if (info?.code === 'duplicate_file') return t('import.error.duplicate_file');
    if (info?.code === 'concordato_not_allowed') return t('import.error.concordato_not_allowed');
    if (info?.code === 'concordato_data_missing') return t('import.error.concordato_data_missing');
    return t('contractDocs.error');
  };
}

/** "Aggiungi documento": renewal, addendum, closure or registration receipt, with its PDF. */
function AddDocumentForm({ contract, onDone }: { contract: OwnerContractItem; onDone: () => void }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const errorText = useDocumentErrorText();
  const upload = useUploadContractFile();
  const { addDocument } = useContractDetailActions(contract.id);
  // The 4+4 renews by law: no renewal document.
  const kinds = CONTRACT_EVENT_KINDS.filter((kind) => kind !== 'rinnovo' || contract.type !== 'libero_4_4');
  const [kind, setKind] = useState<ContractEventKind>(kinds[0]);
  const [file, setFile] = useState<File | null>(null);
  const [newEndDate, setNewEndDate] = useState('');
  const [newRent, setNewRent] = useState('');
  const [effectiveDate, setEffectiveDate] = useState('');
  const [error, setError] = useState<string | null>(null);
  const busy = upload.isPending || addDocument.isPending;

  const pick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0] ?? null;
    event.target.value = '';
    const ok = picked && (picked.type === CONTRACT_FILE_MIME || picked.name.toLowerCase().endsWith('.pdf')) && picked.size > 0 && picked.size <= CONTRACT_FILE_MAX_BYTES;
    setError(picked && !ok ? t('import.fileInvalid') : null);
    setFile(ok ? picked : null);
  };

  const save = async () => {
    const rent = Number(newRent.replace(',', '.'));
    const missing =
      !file ||
      (kind === 'rinnovo' && !newEndDate) ||
      (kind === 'addendum' && (!(rent > 0) || !effectiveDate)) ||
      (kind === 'chiusura' && !effectiveDate);
    if (missing) {
      setError(t('import.fieldsMissing'));
      return;
    }
    setError(null);
    try {
      const uploaded = await upload.mutateAsync({ file, kind });
      await addDocument.mutateAsync({
        kind,
        fileId: uploaded.id,
        newEndDate: kind === 'rinnovo' ? newEndDate : null,
        newMonthlyRent: kind === 'addendum' ? rent : null,
        effectiveDate: kind === 'addendum' || kind === 'chiusura' ? effectiveDate : null,
      });
      toast({ title: t('contractDocs.saved') });
      onDone();
    } catch (saveError) {
      setError(errorText(saveError));
    }
  };

  return (
    <div className="space-y-4 rounded-xl border border-line p-4">
      <fieldset>
        <legend className="mb-1.5 block text-xs font-extrabold text-pine">{t('contractDocs.addKind')}</legend>
        <div className="flex flex-wrap gap-2">
          {kinds.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={kind === item}
              onClick={() => setKind(item)}
              className={cn(
                'min-h-11 rounded-full border px-4 text-sm font-black transition-colors',
                kind === item ? 'border-shutter bg-mint-mist text-pine' : 'border-field text-pine hover:border-shutter',
              )}
            >
              {t(`contractDocs.kind.${item}` as TranslationKey)}
            </button>
          ))}
        </div>
      </fieldset>
      {kind === 'rinnovo' && (
        <label className="block">
          <span className="mb-1.5 block text-xs font-extrabold text-pine">{t('contractDocs.newEndDate')}</span>
          <input type="date" value={newEndDate} min={contract.endDate} onChange={(e) => setNewEndDate(e.target.value)} className="form-input h-12" />
        </label>
      )}
      {kind === 'addendum' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1.5 block text-xs font-extrabold text-pine">{t('contractDocs.newRent')}</span>
            <input type="number" inputMode="decimal" min={0} step="0.01" value={newRent} onChange={(e) => setNewRent(e.target.value)} className="form-input" />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-xs font-extrabold text-pine">{t('contractDocs.effectiveDate')}</span>
            <input type="date" value={effectiveDate} min={contract.startDate} max={contract.endDate} onChange={(e) => setEffectiveDate(e.target.value)} className="form-input h-12" />
          </label>
        </div>
      )}
      {kind === 'chiusura' && (
        <label className="block">
          <span className="mb-1.5 block text-xs font-extrabold text-pine">{t('contractDocs.closeDate')}</span>
          <input type="date" value={effectiveDate} min={contract.startDate} max={contract.endDate} onChange={(e) => setEffectiveDate(e.target.value)} className="form-input h-12" />
        </label>
      )}
      <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed border-outline bg-mint-mist px-4 text-sm font-black text-pine">
        <FileUp size={18} className="shrink-0 text-shutter" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{file ? file.name : t('contractDocs.file')}</span>
        <input type="file" accept="application/pdf,.pdf" onChange={pick} className="sr-only" />
      </label>
      {error && (
        <p className="flex items-start gap-1.5 text-xs font-bold text-terracotta" role="alert">
          <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden /> {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button className="min-h-11" onClick={() => void save()} disabled={busy} data-testid={OWNER_CONTRACTS_TEST_IDS.BUTTON_SAVE_DOCUMENT}>
          {busy && <Loader2 size={15} className="animate-spin" aria-hidden />} {t('contractDocs.save')}
        </Button>
        <Button variant="ghost" className="min-h-11" onClick={onDone} disabled={busy}>
          {t('contractDocs.cancel')}
        </Button>
      </div>
    </div>
  );
}

/** Status text of one monthly payment. */
function paymentStatus(payment: ContractPaymentItem): TranslationKey {
  if (payment.method === 'esterno' && payment.status === 'pagato') return 'contractDocs.paidOutside';
  return `contractDocs.status.${payment.status}` as TranslationKey;
}

/** Documents, monthly payments and the guarantee state of an imported contract. */
function ImportedContractDetail({ contract }: { contract: OwnerContractItem }) {
  const { t } = useLanguage();
  const format = useFormat();
  const { toast } = useToast();
  const detail = useOwnerContractDetail(contract.id);
  const { markPaid } = useContractDetailActions(contract.id);
  const [adding, setAdding] = useState(false);
  const canAdd = LIVE_STATUSES.includes(contract.status) && contract.group !== 'ended';
  const openFailed = () => toast({ title: t('contractDocs.openFailed'), variant: 'destructive' });

  return (
    <div className="space-y-5">
      {contract.importStatus && contract.importStatus !== 'confermato' && (
        <div className={cn('rounded-xl px-4 py-3 text-sm font-bold', contract.importStatus === 'garanzia_rifiutata' ? 'bg-terracotta-mist text-terracotta' : 'bg-mint-mist text-pine')}>
          <p>{t(`contractDocs.guarantee.${contract.importStatus}` as TranslationKey)}</p>
          {contract.importNote && <p className="mt-1 font-normal">{contract.importNote}</p>}
        </div>
      )}

      {detail.isLoading ? (
        <div className="skeleton h-32 rounded-xl" aria-hidden />
      ) : detail.isError || !detail.data ? (
        <p className="rounded-xl bg-terracotta-mist px-4 py-3 text-sm font-bold text-terracotta" role="alert">
          {t('contractDocs.loadError')}
        </p>
      ) : (
        <>
          <section aria-label={t('contractDocs.documents')}>
            <h3 className="text-sm font-black text-pine">{t('contractDocs.documents')}</h3>
            {detail.data.documents.length === 0 ? (
              <p className="mt-1 text-sm text-sage">{t('contractDocs.noDocuments')}</p>
            ) : (
              <ul className="mt-1">
                {detail.data.documents.map((document) => (
                  <li key={document.id} className="flex items-center gap-3 border-t border-line py-2 first:border-t-0">
                    <FileText size={16} className="shrink-0 text-shutter" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-extrabold text-ink">{t(`contractDocs.kind.${document.kind}` as TranslationKey)}</span>
                      <span className="block text-xs text-sage">{format.longDate(document.effectiveDate ?? document.createdAt)}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void openOwnerContractDocument(contract.id, document.id).catch(openFailed)}
                      className="min-h-11 px-2 text-sm font-black text-shutter transition-colors hover:text-pine"
                    >
                      {t('contractDocs.open')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {canAdd &&
              (adding ? (
                <div className="mt-3">
                  <AddDocumentForm contract={contract} onDone={() => setAdding(false)} />
                </div>
              ) : (
                <Button variant="outline" className="mt-3 min-h-11" onClick={() => setAdding(true)} data-testid={OWNER_CONTRACTS_TEST_IDS.BUTTON_ADD_DOCUMENT}>
                  <FileUp size={16} aria-hidden /> {t('contractDocs.add')}
                </Button>
              ))}
          </section>

          <section aria-label={t('contractDocs.payments')}>
            <h3 className="text-sm font-black text-pine">{t('contractDocs.payments')}</h3>
            {detail.data.payments.length === 0 ? (
              <p className="mt-1 text-sm text-sage">{t('contractDocs.noPayments')}</p>
            ) : (
              <ul className="mt-1 max-h-72 overflow-y-auto pr-1">
                {detail.data.payments.map((payment) => (
                  <li key={payment.id} className="flex items-center gap-3 border-t border-line py-2 first:border-t-0">
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-extrabold capitalize text-ink">{payment.month ? format.monthYear(payment.month) : '—'}</span>
                      <span className={cn('block text-xs', payment.status === 'in_attesa' ? 'font-bold text-pine' : 'text-sage')}>{t(paymentStatus(payment))}</span>
                    </span>
                    <span className="text-sm font-black tabular-nums text-ink">{format.price(payment.amount)}</span>
                    {payment.canMarkPaid && (
                      <Button
                        variant="secondary"
                        className="min-h-11 px-3"
                        disabled={markPaid.isPending}
                        onClick={() => markPaid.mutate(payment.id, { onError: () => toast({ title: t('messages.actionFailed'), variant: 'destructive' }) })}
                        data-testid={`${OWNER_CONTRACTS_TEST_IDS.PAYMENT_PREFIX}${payment.id}`}
                      >
                        {t('contractDocs.markPaid')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}

// ===================== PAGE =====================

export function OwnerContractsPage() {
  const { t } = useLanguage();
  const format = useFormat();
  const { data, isLoading, isError, refetch } = useOwnerContracts();
  const [tab, setTab] = useState<'all' | ContractGroup>('all');
  const [query, setQuery] = useState('');
  const { toast } = useToast();
  const payouts = useOwnerPayoutsOnboarding();
  const startPayouts = async () => {
    try {
      await payouts.mutateAsync();
    } catch {
      toast({ title: t('messages.actionFailed'), description: t('flow.ownerPayoutsFailed'), variant: 'destructive' });
    }
  };
  const [openId, setOpenId] = useState<number | null>(null);

  const contracts = useMemo(() => data?.contracts ?? [], [data]);
  const candidates = data?.candidates ?? [];

  const counts = useMemo(() => {
    const byGroup: Record<ContractGroup, number> = { to_sign: 0, active: 0, expiring: 0, ended: 0 };
    let toRegister = 0;
    let rent = 0;
    for (const contract of contracts) {
      byGroup[contract.group] += 1;
      if (TO_COMPLETE_STATUSES.includes(contract.status) && contract.group !== 'ended') toRegister += 1;
      if (contract.group === 'active' || contract.group === 'expiring') rent += contract.monthlyRent;
    }
    return { byGroup, toRegister, rent };
  }, [contracts]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return contracts.filter(
      (contract) =>
        (tab === 'all' || contract.group === tab) &&
        (!needle || [contract.studentName, contract.roomTitle, contract.roomAddress].some((text) => text.toLowerCase().includes(needle))),
    );
  }, [contracts, tab, query]);

  const openContract = contracts.find((contract) => contract.id === openId) ?? null;
  const activeCount = counts.byGroup.active + counts.byGroup.expiring;
  const toComplete = counts.byGroup.to_sign + counts.toRegister;

  return (
    <AppShell>
      <div className="mx-auto max-w-[1320px] px-5 pb-16 pt-8 lg:px-8 lg:pt-10">
        <PageIntro
          eyebrow={t('nav.contracts')}
          title={t('contracts.title')}
          description={t('contracts.subtitle')}
          action={
            <div className="flex flex-wrap gap-2 self-start sm:self-auto">
              <a
                href={ownerContractsExportUrl}
                download
                className="inline-flex min-h-12 items-center gap-2 rounded-xl border border-outline px-4 text-sm font-black text-pine transition-colors hover:border-shutter hover:bg-mint-mist"
                data-testid={OWNER_CONTRACTS_TEST_IDS.LINK_EXPORT}
              >
                <Download size={17} aria-hidden /> {t('contracts.export')}
              </a>
              <Link
                href={APP_ROUTES.OWNER_CONTRACT_IMPORT}
                className="inline-flex min-h-12 items-center gap-2 rounded-xl border border-outline px-4 text-sm font-black text-pine transition-colors hover:border-shutter hover:bg-mint-mist"
                data-testid={OWNER_CONTRACTS_TEST_IDS.LINK_IMPORT}
              >
                <FileUp size={17} aria-hidden /> {t('import.button')}
              </Link>
              <button
                type="button"
                onClick={() => void startPayouts()}
                disabled={payouts.isPending}
                className="inline-flex min-h-12 items-center gap-2 rounded-xl bg-shutter px-5 text-sm font-black text-mint-mist transition-colors hover:bg-pine disabled:opacity-60"
                data-testid={OWNER_CONTRACTS_TEST_IDS.BUTTON_PAYOUTS}
              >
                <Wallet size={17} aria-hidden /> {t('flow.ownerPayouts')}
              </button>
            </div>
          }
        />

        {isLoading ? (
          <div className="space-y-4" aria-hidden>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {[1, 2, 3, 4].map((item) => (
                <div className="skeleton h-32 rounded-2xl" key={item} />
              ))}
            </div>
            <div className="skeleton h-64 rounded-2xl" />
          </div>
        ) : isError || !data ? (
          <QueryError onRetry={() => void refetch()} />
        ) : (
          <div className="space-y-5">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <StatCard
                label={t('contracts.statActive')}
                value={String(activeCount)}
                hint={fill(t('contracts.statActiveHint'), { n: data.publishedRooms })}
              />
              <StatCard label={t('contracts.statRent')} value={format.price(counts.rent)} hint={t('contracts.statRentHint')} />
              <StatCard
                label={t('contracts.statToComplete')}
                value={String(toComplete)}
                hint={fill(t('contracts.statToCompleteHint'), { sign: counts.byGroup.to_sign, register: counts.toRegister })}
              />
              <StatCard
                label={t('contracts.statExpiring')}
                value={String(counts.byGroup.expiring)}
                hint={counts.byGroup.expiring ? t('contracts.statExpiringHint') : t('contracts.statExpiringNone')}
                accent={counts.byGroup.expiring > 0}
              />
            </div>

            {candidates.length > 0 && (
              <div className="flex flex-col gap-3 rounded-2xl bg-mint-mist px-5 py-4 sm:flex-row sm:items-center">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-shutter text-mint-mist" aria-hidden>
                  <FileText size={19} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-black text-pine">{fill(t('contracts.candidatesTitle'), { n: candidates.length })}</p>
                  <p className="mt-0.5 text-sm leading-6 text-pine-text">{t('contracts.candidatesText')}</p>
                </div>
              </div>
            )}

            <section className={cn(CARD_CLASS, 'overflow-hidden')} aria-label={t('contracts.title')}>
              <div className="flex flex-col gap-3 border-b border-line p-4 lg:flex-row lg:items-center lg:justify-between">
                <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 lg:pb-0" role="tablist">
                  {TABS.map((item) => {
                    const count = item.key === 'all' ? contracts.length : counts.byGroup[item.key];
                    const selected = tab === item.key;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        onClick={() => setTab(item.key)}
                        className={cn(
                          'inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full border px-4 text-sm font-black transition-colors',
                          selected ? 'border-pine bg-pine text-mint-mist' : 'border-line bg-paper text-pine hover:border-shutter',
                        )}
                        data-testid={`${OWNER_CONTRACTS_TEST_IDS.TAB_PREFIX}${item.key}`}
                      >
                        {t(item.label)}
                        <span
                          className={cn(
                            'grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-[11px] tabular-nums',
                            selected ? 'bg-shutter text-mint-mist' : 'bg-cream text-sage',
                          )}
                        >
                          {count}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <label className="relative block lg:w-80">
                  <span className="sr-only">{t('contracts.search')}</span>
                  <Search size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-sage" aria-hidden />
                  <Input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('contracts.search')}
                    className="h-11 rounded-full bg-cream pl-10"
                    data-testid={OWNER_CONTRACTS_TEST_IDS.INPUT_SEARCH}
                  />
                </label>
              </div>

              {contracts.length === 0 ? (
                <div className="px-6 py-12 text-center">
                  <p className="font-black text-pine">{t('contracts.emptyTitle')}</p>
                  <p className="mx-auto mt-1 max-w-sm text-sm leading-6 text-sage">{t('contracts.emptyText')}</p>
                </div>
              ) : visible.length === 0 ? (
                <p className="px-6 py-10 text-center text-sm text-sage">{t('contracts.noResults')}</p>
              ) : (
                <>
                  <div
                    className={cn(TABLE_GRID_CLASS, 'hidden border-b border-line bg-cream/60 px-5 py-3 text-[11px] font-black uppercase tracking-[0.08em] text-sage')}
                    aria-hidden
                  >
                    <span>{t('contracts.colRoom')}</span>
                    <span>{t('contracts.colStudent')}</span>
                    <span>{t('contracts.colPeriod')}</span>
                    <span>{t('contracts.colRent')}</span>
                    <span>{t('contracts.colStatus')}</span>
                    <span>{t('contracts.colNext')}</span>
                    <span />
                  </div>
                  <ul>
                    {visible.map((contract) => (
                      <ContractRow key={contract.id} contract={contract} onOpen={() => setOpenId(contract.id)} />
                    ))}
                  </ul>
                </>
              )}
            </section>

            <p className="text-xs leading-5 text-sage">{t('contracts.footnote')}</p>
          </div>
        )}
      </div>

      <ContractDialog contract={openContract} onClose={() => setOpenId(null)} />
    </AppShell>
  );
}
