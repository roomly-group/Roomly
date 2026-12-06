import { useState } from 'react';
import { CircleAlert, FileCheck2, FileSignature } from 'lucide-react';
import { Link } from 'wouter';
import type { Conversation } from '@workspace/api-client-react';
import {
  CONTRACT_CITY,
  ORDINARY_NEEDS,
  ORDINARY_NEED_PARTIES,
  deriveContractType,
  freeContractFirstTerm,
  type ContractProposal,
  type ConversationProposalsResponse,
  type OrdinaryNeedParty,
} from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { APP_ROUTES } from '@/lib/constants';
import { useFormat } from '@/hooks/use-format';
import { useToast } from '@/hooks/use-toast';
import { useConversationProposals, useProposalActions } from '@/hooks/use-native-flow';
import { PdfPickButton, pdfFileProblem, useNativeFlowErrorText, useProposalTerms } from '@/components/shared/native-flow-ui';
import { Button } from '@/components/shared/button';
import { cn } from '@/lib/utils';

// «Date e canone» in the chat (contracts prepared by Roomly, "Fase B"): after
// the acceptance the owner (or the student) proposes start, end and monthly
// rent, the other person accepts or proposes other dates. The server derives
// the contract type and checks the Napoli range; the form shows both as a
// preview. Outside Napoli, or without the listing's Napoli data, it explains why.

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];

// ===================== CONFIGURATION =====================

const LABEL_CLASS = 'mb-1 block text-xs font-extrabold text-pine';
const NOTE_CLASS = 'text-xs font-bold leading-5 text-sage';
const STRIP_BUTTON_CLASS = 'h-9 rounded-xl px-3';
/** Reasons that need the listing to be completed (the owner gets a link to edit it). */
const LISTING_REASONS = ['listing_data_missing', 'sheet_unknown', 'surface_missing'] as const;
const NEED_DETAIL_MAX_CHARS = 500;
const RENT_MAX_EUR = 20_000;

const PROPOSAL_TEST_IDS = {
  STRIP: 'strip-chat-proposal',
  TOGGLE: 'button-toggle-proposal',
  ACCEPT: 'button-accept-proposal',
  REFUSE: 'button-refuse-proposal',
  WITHDRAW: 'button-withdraw-proposal',
  START: 'input-proposal-start',
  END: 'input-proposal-end',
  RENT: 'input-proposal-rent',
  NEED: 'checkbox-proposal-need',
  SEND: 'button-send-proposal',
  NEED_FILE: 'file-proposal-need',
} as const;

const todayIso = () => new Date().toLocaleDateString('sv-SE');
const toNumber = (value: string) => (value.trim() ? Number(value.replace(',', '.')) : NaN);

type Draft = {
  start: string;
  end: string;
  rent: string;
  withNeed: boolean;
  party: OrdinaryNeedParty;
  reason: string;
  detail: string;
};

/** Starts from the proposal on the table (or the listing price). */
const draftFrom = (data: ConversationProposalsResponse): Draft => {
  const base = data.pending ?? data.accepted;
  return {
    start: base?.startDate ?? '',
    end: base?.endDate ?? '',
    rent: String(base?.monthlyRent ?? (data.suggestedRent || '')),
    withNeed: Boolean(base?.need),
    party: base?.need?.party ?? (data.role === 'proprietario' ? 'proprietario' : 'conduttore'),
    reason: base?.need?.reason ?? '',
    detail: base?.need?.detail ?? '',
  };
};

// ===================== FORM =====================

function ProposalForm({
  data,
  conversationId,
  onDone,
}: {
  data: ConversationProposalsResponse;
  conversationId: number;
  onDone: () => void;
}) {
  const { t } = useLanguage();
  const format = useFormat();
  const { toast } = useToast();
  const errorText = useNativeFlowErrorText();
  const { propose } = useProposalActions(conversationId);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(data));
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));

  const free = data.regime === 'libero';
  const end = free ? (draft.start ? freeContractFirstTerm(draft.start) : '') : draft.end;
  const rent = toNumber(draft.rent);
  // Live preview of the type the server will derive (the city is Napoli, or the form would not show).
  const derived =
    draft.start && end && end > draft.start
      ? deriveContractType({
          city: CONTRACT_CITY,
          regime: data.regime,
          startDate: draft.start,
          endDate: end,
          studentOutsideNapoli: !draft.withNeed,
          documentedNeed: draft.withNeed,
        })
      : null;
  const range = derived?.ok && derived.type !== 'libero_4_4' ? data.ranges[derived.type] : null;
  const rentOutOfRange = range != null && Number.isFinite(rent) && (rent < range.monthlyMin || rent > range.monthlyMax);
  const needOk = !draft.withNeed || Boolean(draft.reason);
  const valid = Boolean(derived?.ok) && Number.isFinite(rent) && rent > 0 && !rentOutOfRange && needOk;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!valid) {
      setError(t('nativeFlow.error.invalid'));
      return;
    }
    setError(null);
    try {
      await propose.mutateAsync({
        startDate: draft.start,
        endDate: free ? null : draft.end,
        monthlyRent: rent,
        need: !free && draft.withNeed ? { party: draft.party, reason: draft.reason, detail: draft.detail.trim() || undefined } : null,
      });
      toast({ title: t('proposal.sent') });
      onDone();
    } catch (proposeError) {
      setError(errorText(proposeError));
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="mt-3 space-y-3 rounded-xl bg-paper p-3 sm:p-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="block">
          <span className={LABEL_CLASS}>{t('proposal.start')}</span>
          <input
            type="date"
            min={todayIso()}
            value={draft.start}
            onChange={(e) => set({ start: e.target.value })}
            className="form-input h-11"
            required
            data-testid={PROPOSAL_TEST_IDS.START}
          />
        </label>
        {!free && (
          <label className="block">
            <span className={LABEL_CLASS}>{t('proposal.end')}</span>
            <input
              type="date"
              min={draft.start || todayIso()}
              value={draft.end}
              onChange={(e) => set({ end: e.target.value })}
              className="form-input h-11"
              required
              data-testid={PROPOSAL_TEST_IDS.END}
            />
          </label>
        )}
        <label className="block">
          <span className={LABEL_CLASS}>{t('proposal.rent')}</span>
          <input
            type="number"
            inputMode="decimal"
            min={1}
            max={RENT_MAX_EUR}
            step="0.01"
            value={draft.rent}
            onChange={(e) => set({ rent: e.target.value })}
            className="form-input h-11"
            aria-invalid={rentOutOfRange}
            required
            data-testid={PROPOSAL_TEST_IDS.RENT}
          />
        </label>
      </div>

      {free && draft.start && <p className={NOTE_CLASS}>{t('proposal.freeEnd').replace('{date}', format.longDate(end))}</p>}
      {range && (
        <p className={cn('text-xs font-bold leading-5', rentOutOfRange ? 'text-terracotta' : 'text-sage')}>
          {t('proposal.range').replace('{min}', format.price(range.monthlyMin)).replace('{max}', format.price(range.monthlyMax))}
        </p>
      )}

      {!free && (
        <div className="rounded-xl bg-cream p-3">
          <label className="flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              checked={draft.withNeed}
              onChange={(e) => set({ withNeed: e.target.checked })}
              className="mt-0.5 h-5 w-5 shrink-0 accent-shutter"
              data-testid={PROPOSAL_TEST_IDS.NEED}
            />
            <span>
              <span className="block text-sm font-black text-pine">{t('proposal.needToggle')}</span>
              <span className="mt-0.5 block text-xs font-bold leading-5 text-sage">{t('proposal.needHint')}</span>
            </span>
          </label>
          {draft.withNeed && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div>
                <span className={LABEL_CLASS}>{t('import.needParty')}</span>
                <div className="flex flex-wrap gap-2">
                  {ORDINARY_NEED_PARTIES.map((party) => (
                    <button
                      key={party}
                      type="button"
                      onClick={() => set({ party, reason: '' })}
                      aria-pressed={draft.party === party}
                      className={cn(
                        'min-h-11 rounded-full border px-4 text-sm font-black text-pine transition-colors',
                        draft.party === party ? 'border-shutter bg-mint-mist' : 'border-field hover:border-shutter',
                      )}
                    >
                      {t(party === 'proprietario' ? 'import.needOwner' : 'import.needTenant')}
                    </button>
                  ))}
                </div>
              </div>
              <label className="block">
                <span className={LABEL_CLASS}>{t('import.needReason')}</span>
                <select value={draft.reason} onChange={(e) => set({ reason: e.target.value })} className="form-input h-11" required>
                  <option value="">{t('import.needReasonPlaceholder')}</option>
                  {ORDINARY_NEEDS[draft.party].map((reason) => (
                    <option key={reason} value={reason}>
                      {t(`import.need.${reason}` as TranslationKey)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block sm:col-span-2">
                <span className={LABEL_CLASS}>{t('import.needDetail')}</span>
                <textarea
                  value={draft.detail}
                  onChange={(e) => set({ detail: e.target.value })}
                  maxLength={NEED_DETAIL_MAX_CHARS}
                  rows={2}
                  className="form-input min-h-[72px] py-2"
                />
              </label>
            </div>
          )}
        </div>
      )}

      {derived && (
        <p className={cn('text-sm font-black', derived.ok ? 'text-pine' : 'text-terracotta')}>
          {derived.ok ? t('proposal.typePreview').replace('{type}', t(`contractType.${derived.type}` as TranslationKey)) : t('proposal.typeInvalid')}
        </p>
      )}
      {error && (
        <p className="flex items-start gap-1.5 text-xs font-bold text-terracotta" role="alert">
          <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden /> {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="h-10 rounded-xl px-4" disabled={propose.isPending} data-testid={PROPOSAL_TEST_IDS.SEND}>
          {t('proposal.send')}
        </Button>
        <Button type="button" variant="ghost" className="h-10 rounded-xl px-4" onClick={onDone}>
          {t('proposal.cancel')}
        </Button>
      </div>
    </form>
  );
}

// ===================== STRIP =====================

/** Strip under the visits strip: the proposal on the table, the agreed terms and the actions. */
export function ChatProposal({ conversation }: { conversation: Conversation }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const terms = useProposalTerms();
  const errorText = useNativeFlowErrorText();
  const accepted = conversation.requestStatus === 'accettata';
  const { data } = useConversationProposals(accepted ? conversation.id : null);
  const actions = useProposalActions(conversation.id);
  const [open, setOpen] = useState(false);
  if (!accepted || !data || data.blockedReason === 'not_accepted') return null;

  const isOwner = data.role === 'proprietario';
  const run = async (action: () => Promise<unknown>, done?: string) => {
    try {
      await action();
      if (done) toast({ title: done });
    } catch (actionError) {
      toast({ title: errorText(actionError), variant: 'destructive' });
    }
  };
  const uploadNeed = (file: File) => {
    const problem = pdfFileProblem(file);
    if (problem) {
      toast({ title: t(problem), variant: 'destructive' });
      return;
    }
    void run(() => actions.uploadNeed.mutateAsync(file), t('proposal.needUploaded'));
  };

  const pending: ContractProposal | null = data.pending;
  const agreed: ContractProposal | null = data.accepted;
  const listingBlocked = (LISTING_REASONS as readonly string[]).includes(data.blockedReason ?? '');
  const needProposal = pending?.need ? pending : agreed;

  // Main line: what is on the table now.
  let line: string;
  if (data.blockedReason === 'city_not_supported') line = t('proposal.onlyNapoli');
  else if (listingBlocked) line = isOwner ? t('proposal.listingDataOwner') : t('proposal.listingDataStudent');
  else if (pending) {
    line = pending.mine
      ? t('proposal.pendingMine').replace('{terms}', terms(pending))
      : t('proposal.pendingOther')
          .replace('{who}', t(pending.by === 'proprietario' ? 'proposal.byOwner' : 'proposal.byStudent'))
          .replace('{terms}', terms(pending));
  } else if (agreed) line = t('proposal.agreed').replace('{terms}', terms(agreed));
  else line = isOwner ? t('proposal.noneOwner') : t('proposal.noneStudent');

  return (
    <div className="border-b border-line bg-mint-mist/50 px-4 py-2.5 lg:px-8" data-testid={PROPOSAL_TEST_IDS.STRIP}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs lg:text-sm">
        <p className="flex min-w-0 flex-1 basis-full items-start gap-1.5 font-bold text-pine lg:basis-0">
          <FileSignature size={15} className="mt-0.5 shrink-0 text-shutter" aria-hidden />
          <span className="min-w-0">
            <span className="font-black">{t('proposal.title')}: </span>
            {line}
            {pending && agreed && (
              <span className="block text-sage">{t('proposal.agreed').replace('{terms}', terms(agreed))}</span>
            )}
            {needProposal?.need && (
              <span className="block text-sage">
                {t('proposal.needLine').replace('{reason}', t(`import.need.${needProposal.need.reason}` as TranslationKey))}
              </span>
            )}
            {data.contractExists && <span className="block text-sage">{t('proposal.locked')}</span>}
          </span>
        </p>
        <div className="flex flex-wrap gap-2">
          {listingBlocked && isOwner && (
            <Link
              href={APP_ROUTES.OWNER_LISTING_EDIT.replace(':id', String(data.listingId))}
              className="inline-flex h-9 items-center rounded-xl border border-field bg-paper px-3 font-black text-pine transition-colors hover:border-shutter"
            >
              {t('proposal.editListing')}
            </Link>
          )}
          {pending && !pending.mine && data.canPropose && (
            <>
              <Button
                className={STRIP_BUTTON_CLASS}
                disabled={actions.accept.isPending}
                onClick={() => void run(() => actions.accept.mutateAsync(pending.id), t('proposal.acceptedToast'))}
                data-testid={PROPOSAL_TEST_IDS.ACCEPT}
              >
                {t('proposal.accept')}
              </Button>
              <Button
                variant="ghost"
                className={STRIP_BUTTON_CLASS}
                disabled={actions.reject.isPending}
                onClick={() => void run(() => actions.reject.mutateAsync(pending.id))}
                data-testid={PROPOSAL_TEST_IDS.REFUSE}
              >
                {t('proposal.refuse')}
              </Button>
            </>
          )}
          {pending?.mine && (
            <Button
              variant="ghost"
              className={STRIP_BUTTON_CLASS}
              disabled={actions.reject.isPending}
              onClick={() => void run(() => actions.reject.mutateAsync(pending.id))}
              data-testid={PROPOSAL_TEST_IDS.WITHDRAW}
            >
              {t('proposal.withdraw')}
            </Button>
          )}
          {data.canPropose && (
            <Button
              variant="outline"
              className={STRIP_BUTTON_CLASS}
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              data-testid={PROPOSAL_TEST_IDS.TOGGLE}
            >
              {pending && !pending.mine ? t('proposal.counter') : agreed || pending ? t('proposal.change') : t('proposal.propose')}
            </Button>
          )}
        </div>
      </div>

      {/* The need PDF: the owner uploads it here, the student from the contract page. */}
      {needProposal?.need && !data.contractExists && (
        <div className="mt-2 text-xs lg:text-sm">
          {data.needDocumentUploaded ? (
            <p className="flex items-center gap-1.5 font-bold text-pine">
              <FileCheck2 size={15} className="text-shutter" aria-hidden /> {t('proposal.needUploaded')}
            </p>
          ) : data.needDocumentMine && isOwner ? (
            <PdfPickButton
              label={t('proposal.needUpload')}
              pending={actions.uploadNeed.isPending}
              onPick={uploadNeed}
              testId={PROPOSAL_TEST_IDS.NEED_FILE}
              className="sm:w-auto"
            />
          ) : (
            <p className={NOTE_CLASS}>{data.needDocumentMine ? t('proposal.needFromContractPage') : t('proposal.needWaitOther')}</p>
          )}
        </div>
      )}

      {open && data.canPropose && (
        <ProposalForm key={`${pending?.id ?? 0}-${agreed?.id ?? 0}`} data={data} conversationId={conversation.id} onDone={() => setOpen(false)} />
      )}
    </div>
  );
}
