import { useState } from 'react';
import { CircleAlert, FileText } from 'lucide-react';
import type { ContractAction } from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { useFormat } from '@/hooks/use-format';
import { useToast } from '@/hooks/use-toast';
import {
  openAdminGuaranteeDocument,
  useAdminContractActions,
  useAdminContracts,
  useAdminDecideGuarantee,
  useAdminGuarantees,
  useAdminListingsToVerify,
  useAdminVerifyListing,
} from '@/hooks/use-flow';
import { openAdminContractDocument, useAdminDecideImportGuarantee, useAdminImportGuarantees } from '@/hooks/use-contract-import';
import { AppShell } from '@/components/layout/app-shell';
import { PageIntro } from '@/components/shared/page-intro';
import { QueryError } from '@/components/shared/query-error';
import { Button } from '@/components/shared/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

// Roomly's desk (/admin/roomly, admins only): the «visita di verifica» of new
// listings, the guarantee pre-approvals, and the contracts Roomly prepares,
// has signed, registers with the Agenzia delle Entrate and closes at move-in.

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];

const CARD_CLASS = 'rounded-2xl border border-pine/10 bg-paper p-5 shadow-rest';
const ROW_CLASS = 'flex flex-col gap-3 border-t border-line py-4 first:border-t-0 lg:flex-row lg:items-center';

const STATUS_LABELS: Record<string, TranslationKey> = {
  bozza: 'contracts.statusDraft',
  in_attesa_firma: 'contracts.statusWaiting',
  firmato: 'contracts.statusToRegister',
  registrato: 'contracts.statusActive',
  concluso: 'contracts.statusEnded',
  annullato: 'contracts.statusCancelled',
};

const ACTIONS_BY_STATUS: Record<string, ContractAction[]> = {
  bozza: ['send_for_signature', 'cancel'],
  in_attesa_firma: ['mark_signed', 'cancel'],
  firmato: ['mark_registered', 'mark_ended'],
  registrato: ['mark_ended'],
};

const ACTION_LABELS: Record<ContractAction, TranslationKey> = {
  send_for_signature: 'contracts.actionSend',
  mark_signed: 'contracts.actionSigned',
  mark_registered: 'contracts.actionRegistered',
  mark_ended: 'contracts.actionEnded',
  cancel: 'contracts.actionCancel',
};

const today = () => new Date().toISOString().slice(0, 10);

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className={CARD_CLASS}>
      <h2 className="text-lg font-black tracking-[-0.03em] text-pine">{title}</h2>
      {hint && <p className="mt-1 text-sm leading-6 text-sage">{hint}</p>}
      <div className="mt-3">{children}</div>
    </section>
  );
}

const Empty = ({ text }: { text: string }) => <p className="py-4 text-sm text-sage">{text}</p>;

function ListingsToVerify() {
  const { t } = useLanguage();
  const format = useFormat();
  const { toast } = useToast();
  const query = useAdminListingsToVerify();
  const verify = useAdminVerifyListing();
  if (query.isError) return <QueryError onRetry={() => void query.refetch()} />;
  const items = query.data?.items ?? [];
  return (
    <Section title={t('flow.adminListingsTitle')} hint={t('flow.adminListingsHint')}>
      {items.length === 0 ? (
        <Empty text={t('flow.adminListingsEmpty')} />
      ) : (
        <ul>
          {items.map((item) => (
            <li key={item.id} className={ROW_CLASS}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-black text-pine">{item.title}</p>
                <p className="truncate text-xs text-sage">
                  {item.address} · {item.ownerName} · {format.price(item.price)}
                </p>
                {item.overAgreementCap && (
                  <p className="mt-1 flex items-center gap-1 text-xs font-bold text-terracotta">
                    <CircleAlert size={13} aria-hidden /> {t('flow.adminOverCap')}
                  </p>
                )}
              </div>
              <Button
                className="h-10 rounded-xl px-4"
                disabled={verify.isPending}
                onClick={() =>
                  verify.mutate(item.id, { onError: () => toast({ title: t('messages.actionFailed'), variant: 'destructive' }) })
                }
                data-testid={`button-verify-listing-${item.id}`}
              >
                {t('flow.adminVerify')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Guarantees() {
  const { t } = useLanguage();
  const { toast } = useToast();
  const query = useAdminGuarantees();
  const decide = useAdminDecideGuarantee();
  if (query.isError) return <QueryError onRetry={() => void query.refetch()} />;
  const items = (query.data?.items ?? []).filter((item) => item.status === 'in_revisione');
  const onError = () => toast({ title: t('messages.actionFailed'), variant: 'destructive' });
  return (
    <Section title={t('flow.adminGuaranteesTitle')} hint={t('flow.adminGuaranteesHint')}>
      {items.length === 0 ? (
        <Empty text={t('flow.adminGuaranteesEmpty')} />
      ) : (
        <ul>
          {items.map((item) => (
            <li key={item.id} className={ROW_CLASS}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-black text-pine">{item.studentName}</p>
                <div className="mt-1 flex flex-wrap gap-2">
                  {Array.from({ length: item.documents }, (_, index) => (
                    <button
                      key={index}
                      type="button"
                      onClick={() => void openAdminGuaranteeDocument(item.id, index).catch(onError)}
                      className="inline-flex min-h-9 items-center gap-1 rounded-full border border-line px-3 text-xs font-bold text-shutter hover:bg-mint-mist"
                    >
                      <FileText size={13} aria-hidden /> {t('flow.adminDocument').replace('{n}', String(index + 1))}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex gap-2">
                <Button className="h-10 rounded-xl px-4" disabled={decide.isPending} onClick={() => decide.mutate({ id: item.id, decision: 'approvata' }, { onError })}>
                  {t('flow.adminApprove')}
                </Button>
                <Button
                  variant="outline"
                  className="h-10 rounded-xl px-4"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: item.id, decision: 'rifiutata' }, { onError })}
                >
                  {t('flow.adminReject')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function NewContractForm({
  request,
  onDone,
}: {
  request: { conversationId: number; suggestedMonthlyRent: number; suggestedStartDate: string | null; suggestedEndDate: string | null; coverage: string | null };
  onDone: () => void;
}) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const { create } = useAdminContractActions();
  const [startDate, setStartDate] = useState(request.suggestedStartDate ?? '');
  const [endDate, setEndDate] = useState(request.suggestedEndDate ?? '');
  const [rent, setRent] = useState(String(request.suggestedMonthlyRent || ''));
  const [deposit, setDeposit] = useState('');
  const valid = startDate && endDate && endDate > startDate && rent !== '';

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    try {
      await create.mutateAsync({
        conversationId: request.conversationId,
        startDate,
        endDate,
        monthlyRent: Number(rent),
        deposit: request.coverage === 'garanzia' || deposit === '' ? null : Number(deposit),
      });
      onDone();
    } catch {
      toast({ title: t('messages.actionFailed'), description: t('contracts.createFailed'), variant: 'destructive' });
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="mt-3 grid gap-2 rounded-xl bg-cream p-3 sm:grid-cols-2 lg:grid-cols-5">
      <Input type="date" aria-label={t('contracts.startDate')} value={startDate} onChange={(e) => setStartDate(e.target.value)} required />
      <Input type="date" aria-label={t('contracts.endDate')} value={endDate} onChange={(e) => setEndDate(e.target.value)} required />
      <Input type="number" min={0} aria-label={t('contracts.monthlyRent')} placeholder={t('contracts.monthlyRent')} value={rent} onChange={(e) => setRent(e.target.value)} required />
      {request.coverage !== 'garanzia' ? (
        <Input type="number" min={0} aria-label={t('contracts.deposit')} placeholder={t('contracts.deposit')} value={deposit} onChange={(e) => setDeposit(e.target.value)} />
      ) : (
        <span className="self-center text-xs font-bold text-sage">{t('flow.adminNoDeposit')}</span>
      )}
      <Button type="submit" className="h-10 rounded-xl px-4" disabled={!valid || create.isPending}>
        {t('contracts.create')}
      </Button>
    </form>
  );
}

function ContractRow({ contract, paymentsEnabled }: { contract: { id: number; status: string; roomTitle: string; studentName: string; ownerName: string; startDate: string; endDate: string; monthlyRent: number; signingPaid: boolean; movedInOn: string | null }; paymentsEnabled: boolean }) {
  const { t } = useLanguage();
  const format = useFormat();
  const { toast } = useToast();
  const { status, moveIn } = useAdminContractActions();
  const [date, setDate] = useState(today());
  const [reference, setReference] = useState('');
  const actions = ACTIONS_BY_STATUS[contract.status] ?? [];
  const canMoveIn = paymentsEnabled && contract.signingPaid && !contract.movedInOn && ['firmato', 'registrato'].includes(contract.status);
  const onError = () => toast({ title: t('messages.actionFailed'), description: t('contracts.updateFailed'), variant: 'destructive' });

  const run = (action: ContractAction) =>
    status.mutate(
      {
        id: contract.id,
        action,
        date: action === 'send_for_signature' || action === 'cancel' ? undefined : date,
        registrationReference: action === 'mark_registered' && reference.trim() ? reference.trim() : undefined,
      },
      { onError },
    );

  return (
    <li className={ROW_CLASS}>
      <div className="min-w-0 flex-1">
        <p className="truncate font-black text-pine">
          {contract.roomTitle} · {contract.studentName}
        </p>
        <p className="truncate text-xs text-sage">
          {contract.ownerName} · {format.longDate(contract.startDate)} – {format.longDate(contract.endDate)} · {format.price(contract.monthlyRent)}
        </p>
        <p className="mt-1 flex flex-wrap gap-2 text-xs font-bold">
          <span className="rounded-full bg-cream px-2 py-0.5 text-pine">{STATUS_LABELS[contract.status] ? t(STATUS_LABELS[contract.status]) : contract.status}</span>
          <span className={cn('rounded-full px-2 py-0.5', contract.signingPaid ? 'bg-mint-mist text-pine' : 'bg-sun/15 text-amber-ink')}>
            {contract.signingPaid ? t('flow.adminPaid') : t('flow.adminNotPaid')}
          </span>
          {contract.movedInOn && <span className="rounded-full bg-mint-mist px-2 py-0.5 text-pine">{t('flow.adminMovedIn').replace('{date}', format.longDate(contract.movedInOn))}</span>}
        </p>
      </div>
      {(actions.length > 0 || canMoveIn) && (
        <div className="flex flex-wrap items-center gap-2">
          {actions.some((action) => action !== 'send_for_signature' && action !== 'cancel') && (
            <Input type="date" aria-label={t('flow.adminDate')} value={date} max={today()} onChange={(e) => setDate(e.target.value)} className="h-10 w-auto" />
          )}
          {actions.includes('mark_registered') && (
            <Input aria-label={t('contracts.reference')} placeholder={t('contracts.referencePlaceholder')} value={reference} onChange={(e) => setReference(e.target.value)} className="h-10 w-44" maxLength={120} />
          )}
          {actions.map((action) => (
            <Button key={action} variant={action === 'cancel' ? 'ghost' : 'outline'} className="h-10 rounded-xl px-3" disabled={status.isPending} onClick={() => run(action)}>
              {t(ACTION_LABELS[action])}
            </Button>
          ))}
          {canMoveIn && (
            <Button className="h-10 rounded-xl px-3" disabled={moveIn.isPending} onClick={() => moveIn.mutate(contract.id, { onError })} data-testid={`button-move-in-${contract.id}`}>
              {t('flow.adminMoveIn')}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function Contracts() {
  const { t } = useLanguage();
  const format = useFormat();
  const query = useAdminContracts();
  const [openRequest, setOpenRequest] = useState<number | null>(null);
  if (query.isError) return <QueryError onRetry={() => void query.refetch()} />;
  const requests = query.data?.requests ?? [];
  const contracts = (query.data?.contracts ?? []).filter((contract) => contract.status !== 'concluso' && contract.status !== 'annullato');
  const paymentsEnabled = query.data?.paymentsEnabled ?? false;
  return (
    <>
      <Section title={t('flow.adminRequestsTitle')} hint={t('flow.adminRequestsHint')}>
        {requests.length === 0 ? (
          <Empty text={t('flow.adminRequestsEmpty')} />
        ) : (
          <ul>
            {requests.map((request) => (
              <li key={request.conversationId} className="border-t border-line py-4 first:border-t-0">
                <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-black text-pine">
                      {request.roomTitle} · {request.studentName}
                    </p>
                    <p className="truncate text-xs text-sage">
                      {request.ownerName} · {request.roomAddress} · {format.price(request.suggestedMonthlyRent)}
                    </p>
                    <p className="mt-1 text-xs font-bold text-pine">
                      {request.coverage
                        ? t(request.coverage === 'garanzia' ? 'studentContract.coverageGuarantee' : 'studentContract.coverageDeposit')
                        : t('flow.adminCoverageMissing')}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    className="h-10 rounded-xl px-4"
                    disabled={!request.coverage}
                    onClick={() => setOpenRequest(openRequest === request.conversationId ? null : request.conversationId)}
                  >
                    {t('flow.adminPrepare')}
                  </Button>
                </div>
                {openRequest === request.conversationId && <NewContractForm request={request} onDone={() => setOpenRequest(null)} />}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title={t('flow.adminContractsTitle')} hint={paymentsEnabled ? t('flow.adminContractsHint') : t('flow.adminPaymentsOff')}>
        {contracts.length === 0 ? (
          <Empty text={t('flow.adminContractsEmpty')} />
        ) : (
          <ul>
            {contracts.map((contract) => (
              <ContractRow key={contract.id} contract={contract} paymentsEnabled={paymentsEnabled} />
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

/** Imported contracts whose owner asked for the Roomly guarantee: read the PDFs, approve or refuse with a reason. */
function ImportGuarantees() {
  const { t } = useLanguage();
  const format = useFormat();
  const { toast } = useToast();
  const query = useAdminImportGuarantees();
  const decide = useAdminDecideImportGuarantee();
  // Reason typed per contract; refusing needs one (the owner reads it).
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [missingNote, setMissingNote] = useState<number | null>(null);
  if (query.isError) return <QueryError onRetry={() => void query.refetch()} />;
  const items = query.data?.contracts ?? [];
  const onError = () => toast({ title: t('messages.actionFailed'), variant: 'destructive' });
  const refuse = (id: number) => {
    const note = (notes[id] ?? '').trim();
    if (!note) {
      setMissingNote(id);
      return;
    }
    setMissingNote(null);
    decide.mutate({ id, approve: false, note }, { onError });
  };
  return (
    <Section title={t('adminImport.title')} hint={t('adminImport.hint')}>
      {items.length === 0 ? (
        <Empty text={t('adminImport.empty')} />
      ) : (
        <ul>
          {items.map((item) => (
            <li key={item.id} className={ROW_CLASS}>
              <div className="min-w-0 flex-1">
                <p className="truncate font-black text-pine">{item.roomTitle}</p>
                <p className="truncate text-xs text-sage">
                  {t('adminImport.meta').replace('{owner}', item.ownerName).replace('{tenant}', item.tenantName)} ·{' '}
                  {t(`contractType.${item.type}` as TranslationKey)} · {format.date(item.startDate)} – {format.date(item.endDate)} · {format.price(item.monthlyRent)}
                </p>
                <div className="mt-1 flex flex-wrap gap-2">
                  {item.documents.map((document) => (
                    <button
                      key={document.id}
                      type="button"
                      onClick={() => void openAdminContractDocument(item.id, document.id).catch(onError)}
                      className="inline-flex min-h-9 items-center gap-1 rounded-full border border-line px-3 text-xs font-bold text-shutter hover:bg-mint-mist"
                    >
                      <FileText size={13} aria-hidden /> {t(`contractDocs.kind.${document.kind}` as TranslationKey)}
                    </button>
                  ))}
                </div>
                <Input
                  value={notes[item.id] ?? ''}
                  onChange={(event) => setNotes((current) => ({ ...current, [item.id]: event.target.value }))}
                  placeholder={t('adminImport.notePlaceholder')}
                  maxLength={500}
                  className="mt-2 h-10 rounded-xl"
                  aria-invalid={missingNote === item.id}
                />
                {missingNote === item.id && (
                  <p className="mt-1 flex items-center gap-1 text-xs font-bold text-terracotta" role="alert">
                    <CircleAlert size={13} aria-hidden /> {t('adminImport.noteRequired')}
                  </p>
                )}
              </div>
              <div className="flex gap-2">
                <Button
                  className="h-10 rounded-xl px-4"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: item.id, approve: true, note: (notes[item.id] ?? '').trim() || undefined }, { onError })}
                  data-testid={`button-approve-import-guarantee-${item.id}`}
                >
                  {t('adminImport.approve')}
                </Button>
                <Button variant="outline" className="h-10 rounded-xl px-4" disabled={decide.isPending} onClick={() => refuse(item.id)}>
                  {t('adminImport.refuse')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

export function AdminDeskPage() {
  const { t } = useLanguage();
  return (
    <AppShell>
      <div className="mx-auto max-w-[1100px] space-y-5 px-5 pb-16 pt-8 lg:px-8 lg:pt-10">
        <PageIntro eyebrow={t('flow.adminEyebrow')} title={t('flow.adminTitle')} description={t('flow.adminSubtitle')} />
        <ListingsToVerify />
        <Contracts />
        <Guarantees />
        <ImportGuarantees />
      </div>
    </AppShell>
  );
}
