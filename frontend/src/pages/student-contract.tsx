import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronRight, CircleAlert, FileCheck2, FileText, MessageCircle, X } from 'lucide-react';
import { Link } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { getListConversationsQueryKey } from '@workspace/api-client-react';
import {
  DECLARATION_LIMITS,
  signingPayment,
  withdrawalEndDate,
  type CoverageChoice,
  type StudentContractStage,
  type StudentJourneyItem,
  type StudentPastContractItem,
  type ContractType,
} from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { APP_ROUTES } from '@/lib/constants';
import { cn } from '@/lib/utils';
import { useFormat } from '@/hooks/use-format';
import { useToast } from '@/hooks/use-toast';
import { useCancelConversation } from '@/hooks/use-cancel-conversation';
import { getStudentContractQueryKey, useStudentContract } from '@/hooks/use-student-contract';
import { useChooseCoverage, usePayContract } from '@/hooks/use-flow';
import { useProposalActions, useStudentDeclaration, useStudentWithdrawal } from '@/hooks/use-native-flow';
import { fetchOnboarding } from '@/lib/onboarding';
import { PdfPickButton, pdfFileProblem, useNativeFlowErrorText, useProposalTerms } from '@/components/shared/native-flow-ui';
import { AppShell, Avatar } from '@/components/layout/app-shell';
import { PageIntro } from '@/components/shared/page-intro';
import { EmptyState } from '@/components/shared/empty-state';
import { QueryError } from '@/components/shared/query-error';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

// "Il mio contratto": the student's side of a rental, from the request to the
// stay. Everything shown comes from GET /api/me/contract (real requests and
// contracts). After the acceptance the student picks deposit or guarantee,
// Roomly prepares the contract, the student signs and pays (entry fee + first
// month), Roomly registers it with the Agenzia delle Entrate, then move-in.

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];
type Translate = ReturnType<typeof useLanguage>['t'];

// ===================== CONFIGURATION =====================

/** Stable selectors for the student's contract page. */
const STUDENT_CONTRACT_TEST_IDS = {
  LINK_CHAT: 'link-contract-chat',
  BUTTON_CANCEL_REQUEST: 'button-cancel-request',
  BUTTON_CONFIRM_CANCEL: 'button-confirm-cancel-request',
  BUTTON_OTHER_PREFIX: 'button-other-journey-',
  BUTTON_PAST_TOGGLE: 'button-past-contracts',
  LINK_FIND_ROOM: 'link-contract-find-room',
  BUTTON_COVERAGE_PREFIX: 'button-coverage-',
  BUTTON_PAY: 'button-pay-signing',
  BUTTON_PAY_RENT: 'button-pay-rent',
  BUTTON_SEND_DECLARATION: 'button-send-declaration',
  FILE_DECLARATION: 'file-declaration',
  FILE_NEED: 'file-student-need',
  BUTTON_WITHDRAW: 'button-withdraw-contract',
  BUTTON_CONFIRM_WITHDRAW: 'button-confirm-withdraw',
} as const;

const COVERAGE_LABELS: Record<CoverageChoice, { label: TranslationKey; hint: TranslationKey }> = {
  cauzione: { label: 'studentContract.coverageDeposit', hint: 'studentContract.coverageDepositHint' },
  garanzia: { label: 'studentContract.coverageGuarantee', hint: 'studentContract.coverageGuaranteeHint' },
};

/** The step bar, in order. */
const STEPS: { stage: StudentContractStage; label: TranslationKey }[] = [
  { stage: 'request', label: 'studentContract.stepRequest' },
  { stage: 'sign', label: 'studentContract.stepSign' },
  { stage: 'move_in', label: 'studentContract.stepMoveIn' },
  { stage: 'stay', label: 'studentContract.stepStay' },
];

/** Contract steps after the signature (the rental is running or about to). */
const SIGNED_STATUSES = ['firmato', 'in_attesa_attestazione', 'registrato', 'rinnovato'] as const;
const LABEL_CLASS = 'mb-1.5 block text-xs font-extrabold text-pine';
const ERROR_TEXT_CLASS = 'mt-2 flex items-start gap-1.5 text-sm font-bold text-terracotta';

/** Stable id of a request on this page (a contract without chat uses its own id). */
const journeyKey = (journey: StudentJourneyItem) => (journey.conversationId != null ? `c${journey.conversationId}` : `k${journey.contract?.id ?? 0}`);

/**
 * Hero sentence of an accepted request: always the one thing the student
 * does next (or what Roomly is doing), in the order the steps unlock.
 */
function nextStepText(journey: StudentJourneyItem): TranslationKey {
  if (journey.contract) return 'nativeContract.nextPreparing';
  if (journey.coverage == null) return 'studentContract.acceptedText';
  if (journey.proposal?.status !== 'accettata') return 'nativeContract.nextDates';
  if (journey.declarationNeeded) return 'nativeContract.nextDeclaration';
  if (journey.needDocumentMissing) return 'nativeContract.nextNeed';
  if (journey.declaration?.status === 'in_revisione') return 'nativeContract.nextReview';
  return 'nativeContract.nextPreparing';
}

/** Legal note under the page: it names the law of the contract type being followed. */
const FOOTNOTE_BY_TYPE: Record<ContractType, TranslationKey> = {
  transitorio_studenti: 'studentContract.footnote',
  transitorio_ordinario: 'nativeContract.footnoteOrdinary',
  libero_4_4: 'nativeContract.footnoteFree',
};

const CARD_CLASS = 'rounded-2xl border border-pine/10 bg-paper shadow-rest';
const CARD_TITLE_CLASS = 'text-lg font-black tracking-[-0.03em] text-pine';
const BUTTON_CLASS =
  'inline-flex min-h-12 items-center justify-center gap-2 rounded-xl px-5 text-sm font-black transition-colors active:scale-[.98]';
/** Button styles, all from the theme tokens (see components/shared/button.tsx). */
const BUTTON_TONES = {
  amber: 'bg-sun text-ink hover:bg-sun-hover',
  secondary: 'bg-mint-mist text-pine hover:bg-mint-wash',
  danger: 'border border-terracotta/30 bg-paper text-terracotta hover:border-terracotta hover:bg-terracotta-mist',
} as const;
const DESTRUCTIVE_ACTION_CLASS = 'bg-terracotta text-paper hover:bg-terracotta/90';

/** Status pills: solid on the pine panel, tinted (with a dot) on light cards. */
type PillTone = 'sun' | 'mint';
const PILL_DARK_CLASS: Record<PillTone, string> = {
  sun: 'bg-sun text-ink',
  mint: 'bg-mint-mist text-pine',
};
const PILL_LIGHT_CLASS: Record<PillTone, { badge: string; dot: string }> = {
  sun: { badge: 'bg-sun/15 text-amber-ink', dot: 'bg-sun' },
  mint: { badge: 'bg-mint-mist text-pine', dot: 'bg-shutter' },
};

// ===================== HELPERS =====================

/** Replaces {name}-style placeholders in a translated text. */
const fill = (text: string, values: Record<string, string | number>) =>
  text.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match));

const isSigned = (journey: StudentJourneyItem) =>
  Boolean(journey.contract && (SIGNED_STATUSES as readonly string[]).includes(journey.contract.status));

const chatHrefOf = (journey: StudentJourneyItem) =>
  journey.conversationId != null ? `${APP_ROUTES.MESSAGES}/${journey.conversationId}` : null;

/** Text and colour of a journey's status pill. */
function pillOf(journey: StudentJourneyItem, today: string): { label: TranslationKey; tone: PillTone; date?: string } {
  const contract = journey.contract;
  switch (journey.stage) {
    case 'request':
      return { label: 'studentContract.pillPending', tone: 'sun' };
    case 'sign':
      if (contract?.status === 'in_attesa_firma') return { label: 'studentContract.pillToSign', tone: 'sun' };
      // Before Roomly prepares the contract: the student's documents are missing or being checked.
      if (!contract && (journey.declarationNeeded || journey.needDocumentMissing || journey.declaration?.status === 'in_revisione')) {
        return { label: 'nativeContract.pillDocuments', tone: 'sun' };
      }
      return { label: contract ? 'studentContract.pillPreparing' : 'studentContract.pillAccepted', tone: 'mint' };
    case 'move_in':
      return contract && contract.startDate !== today
        ? { label: 'studentContract.pillMoveInOn', tone: 'sun', date: contract.startDate }
        : { label: 'studentContract.pillMoveInToday', tone: 'sun' };
    default:
      if (contract?.status === 'in_attesa_attestazione') return { label: 'nativeContract.pillAttestation', tone: 'mint' };
      return { label: 'studentContract.pillActive', tone: 'mint' };
  }
}

/** Last day of the stay: the real end after a withdrawal (4+4), otherwise the end of the current term. */
const endOf = (contract: NonNullable<StudentJourneyItem['contract']>) => contract.effectiveEnd ?? contract.endDate;

/** Date formatters for this page: long in sentences, short ("13 nov") in lists. */
function useDates() {
  const format = useFormat();
  return {
    long: (value: string) => format.longDate(value),
    // A YYYY-MM-DD date is read at midday, so no time zone can move it to the day before.
    short: (value: string) => format.date(value.length === 10 ? `${value}T12:00:00` : value),
    price: format.price,
    monthYear: format.monthYear,
  };
}

// ===================== PIECES =====================

/** Richiesta · Firma · Ingresso · Soggiorno, with the current step in amber. */
function StepBar({ stage }: { stage: StudentContractStage }) {
  const { t } = useLanguage();
  const currentIndex = STEPS.findIndex((step) => step.stage === stage);
  return (
    <ol aria-label={t('studentContract.stepsLabel')} className="mb-6 grid grid-cols-4 gap-2">
      {STEPS.map((step, index) => {
        const state = index < currentIndex ? 'done' : index === currentIndex ? 'current' : 'todo';
        return (
          <li key={step.stage} aria-current={state === 'current' ? 'step' : undefined} className="min-w-0">
            <span
              aria-hidden
              className={cn('block h-1.5 rounded-full', state === 'done' ? 'bg-shutter' : state === 'current' ? 'bg-sun' : 'bg-line')}
            />
            <span className={cn('mt-2 block truncate text-xs sm:text-sm', state === 'current' ? 'font-black text-ink' : 'font-bold text-sage')}>
              {t(step.label)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function StatusPill({ journey, today, light = false }: { journey: StudentJourneyItem; today: string; light?: boolean }) {
  const { t } = useLanguage();
  const dates = useDates();
  const pill = pillOf(journey, today);
  const text = pill.date ? fill(t(pill.label), { date: dates.short(pill.date) }) : t(pill.label);
  if (light) {
    return (
      <span className={cn('inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-black', PILL_LIGHT_CLASS[pill.tone].badge)}>
        <span className={cn('h-1.5 w-1.5 rounded-full', PILL_LIGHT_CLASS[pill.tone].dot)} aria-hidden />
        {text}
      </span>
    );
  }
  return (
    <span className={cn('inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-3 py-1 text-xs font-black', PILL_DARK_CLASS[pill.tone])}>
      {text}
    </span>
  );
}

/** The Deep Pine panel at the top: where the student is right now. */
function HeroPanel({
  title,
  subtitle,
  pill,
  children,
}: {
  title: string;
  subtitle: string;
  pill: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <section className="on-dark rounded-2xl bg-pine p-6 text-mint-mist sm:p-8">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-black tracking-[-0.03em] text-mint-mist sm:text-2xl">{title}</h2>
          {subtitle && <p className="mt-1 text-sm text-mint-wash">{subtitle}</p>}
        </div>
        {pill}
      </div>
      {children}
    </section>
  );
}

const HeroDivider = () => <hr className="my-5 border-mint-mist/15" />;

function ChatLink({ href, tone, label, className }: { href: string; tone: keyof typeof BUTTON_TONES; label: string; className?: string }) {
  return (
    <Link href={href} className={cn(BUTTON_CLASS, BUTTON_TONES[tone], className)} data-testid={STUDENT_CONTRACT_TEST_IDS.LINK_CHAT}>
      <MessageCircle size={17} aria-hidden /> {label}
    </Link>
  );
}

type TimelineState = 'done' | 'current' | 'todo';
type TimelineItem = { key: string; label: string; meta?: string; state: TimelineState };

/**
 * "A che punto siamo": richiesta accettata, garanzia o cauzione, contratto
 * preparato da Roomly, firma e pagamento, registrazione AdE a cura di Roomly,
 * ingresso in stanza.
 */
function buildTimeline(journey: StudentJourneyItem, today: string, t: Translate, short: (value: string) => string): TimelineItem[] {
  const contract = journey.contract;
  const signed = isSigned(journey);
  const sent = signed || contract?.status === 'in_attesa_firma';
  const covered = journey.coverage != null || contract != null;
  const signedAndPaid = signed && (contract?.signingPaid ?? false);
  // Steps of contracts prepared from dates agreed in the chat (Napoli rules).
  const type = contract?.type ?? journey.proposal?.type;
  const agreed = contract != null || journey.proposal?.status === 'accettata';
  const studentDocs = !contract && journey.proposal?.status === 'accettata' && type === 'transitorio_studenti';
  const declarationDone = journey.declaration?.status === 'approvata';
  // Roomly can prepare the contract only once dates are agreed and the documents are in.
  const docsPending = journey.declarationNeeded || journey.declaration?.status === 'in_revisione' || journey.needDocumentMissing;
  const readyToPrepare = covered && (contract != null || (agreed && !docsPending));
  // Requests without a contract go through the chat proposal; older contracts had none.
  const flowSteps: TimelineItem[] = journey.proposal || !contract
    ? [
        {
          key: 'proposal',
          label: t('nativeContract.tlProposal'),
          state: agreed ? 'done' : 'current',
          meta: agreed ? undefined : t('studentContract.metaNow'),
        },
        ...(studentDocs
          ? [
              {
                key: 'declaration',
                label: t('nativeContract.tlDeclaration'),
                state: (declarationDone ? 'done' : 'current') as TimelineState,
                meta: declarationDone
                  ? undefined
                  : journey.declaration?.status === 'in_revisione'
                    ? t('nativeContract.metaChecking')
                    : t('nativeContract.metaToSend'),
              },
            ]
          : []),
      ]
    : [];
  // Canone concordato from the chat flow: the attestazione comes between signing and registration.
  const attestationStep: TimelineItem[] =
    journey.proposal && type && type !== 'libero_4_4'
      ? [
          {
            key: 'attestation',
            label: t('nativeContract.tlAttestation'),
            state: contract?.status === 'in_attesa_attestazione' ? 'current' : contract?.registeredOn || contract?.status === 'firmato' ? 'done' : 'todo',
            meta: t('studentContract.metaByRoomly'),
          },
        ]
      : [];
  return [
    {
      key: 'accepted',
      label: t('studentContract.tlAccepted'),
      state: 'done',
      meta: journey.acceptedAt ? short(journey.acceptedAt) : undefined,
    },
    {
      key: 'coverage',
      label: t('studentContract.tlCoverage'),
      state: covered ? 'done' : 'current',
      meta: journey.coverage ? t(COVERAGE_LABELS[journey.coverage].label) : covered ? undefined : t('studentContract.metaToChoose'),
    },
    ...flowSteps,
    {
      key: 'prepared',
      label: t('studentContract.tlPrepared'),
      state: sent ? 'done' : readyToPrepare ? 'current' : 'todo',
      meta: sent
        ? contract?.signatureRequestedAt
          ? short(contract.signatureRequestedAt)
          : undefined
        : readyToPrepare
          ? t('studentContract.metaInProgress')
          : t('studentContract.metaByRoomly'),
    },
    {
      key: 'signed',
      label: t('studentContract.tlSigned'),
      state: signedAndPaid ? 'done' : sent ? 'current' : 'todo',
      meta: signedAndPaid ? (contract?.signedOn ? short(contract.signedOn) : undefined) : sent ? t('studentContract.metaNow') : undefined,
    },
    ...attestationStep,
    {
      key: 'registered',
      label: t('studentContract.tlRegistered'),
      state: contract?.registeredOn ? 'done' : 'todo',
      meta: contract?.registeredOn ? short(contract.registeredOn) : t('studentContract.metaByRoomly'),
    },
    {
      key: 'move-in',
      label: t('studentContract.tlMoveIn'),
      state: contract?.movedInOn ? 'done' : journey.stage === 'move_in' ? 'current' : 'todo',
      meta: contract ? (contract.startDate === today ? t('studentContract.metaToday') : short(contract.startDate)) : undefined,
    },
  ];
}

function StepDot({ state, number }: { state: TimelineState; number?: number }) {
  return (
    <span
      aria-hidden
      className={cn(
        'grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-black',
        state === 'done' && 'bg-shutter text-mint-mist',
        state === 'current' && 'bg-sun text-ink',
        state === 'todo' && 'border-2 border-field text-sage',
      )}
    >
      {state === 'done' ? <Check size={16} strokeWidth={3} /> : number}
    </span>
  );
}

function TimelineCard({ items }: { items: TimelineItem[] }) {
  const { t } = useLanguage();
  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('studentContract.progressTitle')}</h2>
      <ol className="mt-4 space-y-4">
        {items.map((item) => (
          <li key={item.key} aria-current={item.state === 'current' ? 'step' : undefined} className="flex items-center gap-3">
            <StepDot state={item.state} />
            <span
              className={cn(
                'min-w-0 flex-1 leading-6',
                item.state === 'done' && 'font-extrabold text-sage',
                item.state === 'current' && 'font-black text-ink',
                item.state === 'todo' && 'font-extrabold text-ink',
              )}
            >
              {item.label}
            </span>
            {item.meta && <span className="shrink-0 text-right text-sm text-sage">{item.meta}</span>}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** "In parole semplici": the contract terms in one glance. */
function TermsCard({ journey, chatHref }: { journey: StudentJourneyItem; chatHref: string | null }) {
  const { t } = useLanguage();
  const dates = useDates();
  const contract = journey.contract;
  if (!contract) return null;

  const rows: { label: string; value: string }[] = [
    { label: t('studentContract.termRent'), value: fill(t('studentContract.termRentValue'), { price: dates.price(contract.monthlyRent) }) },
    {
      label: t('studentContract.termPeriod'),
      value: `${dates.long(contract.startDate)} – ${dates.long(endOf(contract))} · ${fill(t('contracts.months'), { n: contract.months })}`,
    },
  ];
  if (journey.coverage === 'garanzia') rows.push({ label: t('studentContract.termDeposit'), value: t('studentContract.termGuarantee') });
  else if (contract.deposit != null) rows.push({ label: t('studentContract.termDeposit'), value: dates.price(contract.deposit) });
  rows.push({ label: t('studentContract.termType'), value: t(`contractType.${contract.type}` as TranslationKey) });
  if (isSigned(journey)) {
    rows.push({
      label: t('studentContract.termRegistration'),
      value: contract.registeredOn
        ? fill(t('studentContract.termRegisteredOn'), { date: dates.long(contract.registeredOn) })
        : t('studentContract.termRegistrationByRoomly'),
    });
  }
  // Before signing, the student can still ask for changes.
  const canAskChange = !isSigned(journey) && chatHref;

  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('studentContract.termsTitle')}</h2>
      <dl className="mt-3 divide-y divide-line">
        {rows.map((row) => (
          <div key={row.label} className="flex items-baseline justify-between gap-4 py-2.5">
            <dt className="shrink-0 text-sm text-sage">{row.label}</dt>
            <dd className="min-w-0 text-right text-sm font-black text-ink">{row.value}</dd>
          </div>
        ))}
      </dl>
      {canAskChange && (
        <p className="mt-4 text-sm leading-6 text-sage">
          {t('studentContract.askChange')}{' '}
          <Link href={chatHref} className="font-extrabold text-shutter underline underline-offset-4 hover:text-pine">
            {t('studentContract.askChangeLink')}
          </Link>
        </p>
      )}
    </section>
  );
}

/** After the acceptance: the student picks deposit or guarantee (only the deposit while the guarantee is off). */
function CoverageCard({ journey }: { journey: StudentJourneyItem }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const choose = useChooseCoverage();
  const [picked, setPicked] = useState<CoverageChoice>(journey.coverageOptions[0] ?? 'cauzione');

  if (journey.coverage) {
    return (
      <section className={cn(CARD_CLASS, 'p-6')}>
        <h2 className={CARD_TITLE_CLASS}>{t('studentContract.coverageTitle')}</h2>
        <p className="mt-2 leading-6 text-ink">
          {fill(t('studentContract.coverageChosen'), { choice: t(COVERAGE_LABELS[journey.coverage].label) })}
        </p>
        <p className="mt-1 text-sm leading-6 text-sage">{t(COVERAGE_LABELS[journey.coverage].hint)}</p>
      </section>
    );
  }
  if (journey.conversationId == null || journey.coverageOptions.length === 0) return null;
  const conversationId = journey.conversationId;

  const confirm = async () => {
    try {
      await choose.mutateAsync({ conversationId, choice: picked });
    } catch {
      toast({ title: t('studentContract.coverageFailed'), variant: 'destructive' });
    }
  };

  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('studentContract.coverageTitle')}</h2>
      <p className="mt-1 text-sm leading-6 text-sage">{t('studentContract.coverageText')}</p>
      <div className="mt-4 space-y-2" role="radiogroup" aria-label={t('studentContract.coverageTitle')}>
        {journey.coverageOptions.map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={picked === option}
            onClick={() => setPicked(option)}
            className={cn(
              'block w-full rounded-xl border px-4 py-3 text-left transition-colors',
              picked === option ? 'border-shutter bg-mint-mist' : 'border-field hover:border-shutter',
            )}
            data-testid={`${STUDENT_CONTRACT_TEST_IDS.BUTTON_COVERAGE_PREFIX}${option}`}
          >
            <span className="block font-black text-pine">{t(COVERAGE_LABELS[option].label)}</span>
            <span className="mt-0.5 block text-sm leading-6 text-sage">{t(COVERAGE_LABELS[option].hint)}</span>
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={() => void confirm()}
        disabled={choose.isPending}
        className={cn(BUTTON_CLASS, BUTTON_TONES.amber, 'mt-4 w-full disabled:opacity-60')}
      >
        {t('studentContract.coverageConfirm')}
      </button>
    </section>
  );
}

/** Dates and rent agreed (or being agreed) in the chat with the owner. */
function ProposalCard({ journey, chatHref }: { journey: StudentJourneyItem; chatHref: string | null }) {
  const { t } = useLanguage();
  const terms = useProposalTerms();
  const proposal = journey.proposal;
  const toAnswer = proposal?.status === 'in_attesa' && !proposal.mine;
  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('nativeContract.proposalTitle')}</h2>
      <p className="mt-2 leading-6 text-ink">
        {!proposal
          ? t('nativeContract.noProposal')
          : proposal.status === 'accettata'
            ? fill(t('nativeContract.proposalAgreed'), { terms: terms(proposal) })
            : toAnswer
              ? fill(t('nativeContract.proposalPending'), { terms: terms(proposal) })
              : fill(t('proposal.pendingMine'), { terms: terms(proposal) })}
      </p>
      {chatHref && (toAnswer || !proposal) && (
        <ChatLink href={chatHref} tone="secondary" label={t('nativeContract.answerInChat')} className="mt-4 w-full sm:w-auto" />
      )}
    </section>
  );
}

/** A PDF picked and already uploaded (its id goes with the declaration). */
type UploadedPdf = { id: number; name: string };

/**
 * Transitorio studenti: the student declares university, course and residence
 * (outside Napoli) with the enrolment PDF; Roomly checks it before preparing
 * the contract. After a refusal the reason is shown and the form comes back.
 */
function DeclarationCard({ journey }: { journey: StudentJourneyItem }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const errorText = useNativeFlowErrorText();
  const conversationId = journey.conversationId ?? 0;
  const { uploadFile, send } = useStudentDeclaration(conversationId);
  const declaration = journey.declaration;
  const [form, setForm] = useState({
    university: declaration?.university ?? '',
    course: declaration?.course ?? '',
    residence: declaration?.residenceCity ?? '',
  });
  const [file, setFile] = useState<UploadedPdf | null>(null);
  const [truthful, setTruthful] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // University and course start from the profile (the student can change them).
  useEffect(() => {
    if (!journey.declarationNeeded || declaration) return;
    let active = true;
    fetchOnboarding()
      .then((profile) => {
        if (!active) return;
        setForm((current) => ({
          ...current,
          university: current.university || profile.universita || '',
          course: current.course || profile.corso_di_studio || '',
        }));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [journey.declarationNeeded, declaration]);

  if (journey.conversationId == null) return null;
  if (!journey.declarationNeeded) {
    if (!declaration) return null;
    return (
      <section className={cn(CARD_CLASS, 'flex items-center gap-3 p-6')}>
        <StepDot state={declaration.status === 'approvata' ? 'done' : 'current'} />
        <p className="font-black text-pine">{declaration.status === 'approvata' ? t('nativeContract.approved') : t('nativeContract.reviewing')}</p>
      </section>
    );
  }

  const pick = async (picked: File) => {
    const problem = pdfFileProblem(picked);
    if (problem) {
      setError(t(problem));
      return;
    }
    setError(null);
    try {
      const uploaded = await uploadFile.mutateAsync(picked);
      setFile({ id: uploaded.id, name: picked.name });
    } catch (uploadError) {
      setError(errorText(uploadError));
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const university = form.university.trim();
    const course = form.course.trim();
    const residence = form.residence.trim();
    if (university.length < 2 || course.length < 2 || residence.length < 2 || !file || !truthful) {
      setError(t('nativeContract.missingFields'));
      return;
    }
    setError(null);
    try {
      await send.mutateAsync({ university, course, residenceCity: residence, fileId: file.id, truthful: true });
      toast({ title: t('nativeContract.sent') });
    } catch (sendError) {
      setError(errorText(sendError));
    }
  };

  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('nativeContract.declarationTitle')}</h2>
      <p className="mt-1 text-sm leading-6 text-sage">{t('nativeContract.declarationIntro')}</p>
      {declaration?.status === 'rifiutata' && (
        <p className="mt-3 flex items-start gap-2 rounded-xl bg-terracotta-mist px-4 py-3 text-sm font-bold text-terracotta" role="alert">
          <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />
          {fill(t('nativeContract.refused'), { note: declaration.note ?? '' })}
        </p>
      )}
      <form onSubmit={(event) => void submit(event)} className="mt-4 space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className={LABEL_CLASS}>{t('nativeContract.university')}</span>
            <input
              value={form.university}
              onChange={(e) => setForm((current) => ({ ...current, university: e.target.value }))}
              maxLength={DECLARATION_LIMITS.UNIVERSITY_MAX_CHARS}
              className="form-input"
              autoComplete="organization"
            />
          </label>
          <label className="block">
            <span className={LABEL_CLASS}>{t('nativeContract.course')}</span>
            <input
              value={form.course}
              onChange={(e) => setForm((current) => ({ ...current, course: e.target.value }))}
              maxLength={DECLARATION_LIMITS.COURSE_MAX_CHARS}
              className="form-input"
            />
          </label>
          <label className="block sm:col-span-2">
            <span className={LABEL_CLASS}>{t('nativeContract.residence')}</span>
            <input
              value={form.residence}
              onChange={(e) => setForm((current) => ({ ...current, residence: e.target.value }))}
              maxLength={DECLARATION_LIMITS.CITY_MAX_CHARS}
              className="form-input"
              autoComplete="address-level2"
            />
            <span className="mt-1.5 block text-xs font-bold text-sage">{t('nativeContract.residenceHint')}</span>
          </label>
        </div>
        <div>
          <p className={LABEL_CLASS}>{t('nativeContract.file')}</p>
          {file ? (
            <div className="flex min-h-12 items-center gap-3 rounded-xl border border-line bg-mint-mist/60 px-4">
              <FileText size={18} className="shrink-0 text-shutter" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm font-extrabold text-ink">{file.name}</span>
              <button
                type="button"
                onClick={() => setFile(null)}
                className="inline-flex min-h-11 items-center gap-1 text-sm font-black text-terracotta"
                aria-label={`${t('import.remove')} ${file.name}`}
              >
                <X size={15} aria-hidden /> {t('import.remove')}
              </button>
            </div>
          ) : (
            <PdfPickButton
              label={t('nativeContract.fileChoose')}
              pending={uploadFile.isPending}
              onPick={(picked) => void pick(picked)}
              testId={STUDENT_CONTRACT_TEST_IDS.FILE_DECLARATION}
            />
          )}
        </div>
        <label className="flex cursor-pointer items-start gap-3">
          <input type="checkbox" checked={truthful} onChange={(e) => setTruthful(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-shutter" />
          <span className="text-sm font-black text-pine">{t('nativeContract.truthful')}</span>
        </label>
        {error && (
          <p className={ERROR_TEXT_CLASS} role="alert">
            <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden /> {error}
          </p>
        )}
        {/* Secondary tone: the amber key action of this screen is the deposit/guarantee choice. */}
        <button
          type="submit"
          disabled={send.isPending || uploadFile.isPending}
          className={cn(BUTTON_CLASS, BUTTON_TONES.secondary, 'w-full disabled:opacity-60')}
          data-testid={STUDENT_CONTRACT_TEST_IDS.BUTTON_SEND_DECLARATION}
        >
          {t('nativeContract.send')}
        </button>
      </form>
    </section>
  );
}

/** Transitorio ordinario with the student's need: the PDF that proves it. */
function NeedDocumentCard({ journey }: { journey: StudentJourneyItem }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const errorText = useNativeFlowErrorText();
  const { uploadNeed } = useProposalActions(journey.conversationId ?? 0);
  if (!journey.needDocumentMissing || journey.conversationId == null) return null;
  const pick = async (file: File) => {
    const problem = pdfFileProblem(file);
    if (problem) {
      toast({ title: t(problem), variant: 'destructive' });
      return;
    }
    try {
      await uploadNeed.mutateAsync(file);
      toast({ title: t('nativeContract.needDone') });
    } catch (uploadError) {
      toast({ title: errorText(uploadError), variant: 'destructive' });
    }
  };
  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('nativeContract.needTitle')}</h2>
      <p className="mt-1 text-sm leading-6 text-sage">{t('nativeContract.needText')}</p>
      <PdfPickButton
        label={t('nativeContract.needUpload')}
        pending={uploadNeed.isPending}
        onPick={(file) => void pick(file)}
        testId={STUDENT_CONTRACT_TEST_IDS.FILE_NEED}
        className="mt-4"
      />
    </section>
  );
}

/** End of the stay; on a 4+4 also the first term and the withdrawal (6 months' notice). */
function EndCard({ journey, today }: { journey: StudentJourneyItem; today: string }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const dates = useDates();
  const errorText = useNativeFlowErrorText();
  const withdraw = useStudentWithdrawal();
  const [date, setDate] = useState(today);
  const [confirming, setConfirming] = useState(false);
  const contract = journey.contract;
  if (!contract) return null;
  const isFree = contract.type === 'libero_4_4';
  const endPreview = withdrawalEndDate(date, contract.endDate);

  const confirm = async () => {
    try {
      await withdraw.mutateAsync({ contractId: contract.id, date });
      toast({ title: t('nativeContract.withdrawDone') });
    } catch (withdrawError) {
      toast({ title: errorText(withdrawError), variant: 'destructive' });
    }
    setConfirming(false);
  };

  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('studentContract.endTitle')}</h2>
      <p className="mt-2 leading-6 text-ink">{fill(t('studentContract.endText'), { date: dates.long(endOf(contract)) })}</p>
      {isFree && contract.firstTerm && !contract.withdrawalOn && (
        <p className="mt-1 text-sm leading-6 text-sage">{fill(t('nativeContract.firstTerm'), { date: dates.long(contract.firstTerm) })}</p>
      )}
      {contract.withdrawalOn && (
        <p className="mt-3 flex items-center gap-2 rounded-xl bg-cream px-4 py-3 text-sm font-bold text-pine">
          <FileCheck2 size={16} className="shrink-0 text-shutter" aria-hidden />
          {fill(t('nativeContract.withdrawnOn'), { date: dates.long(contract.withdrawalOn), end: dates.long(endOf(contract)) })}
        </p>
      )}
      {contract.canWithdraw && (
        <div className="mt-5 border-t border-line pt-5">
          <h3 className="font-black text-pine">{t('nativeContract.withdrawTitle')}</h3>
          <p className="mt-1 text-sm leading-6 text-sage">{t('nativeContract.withdrawText')}</p>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="block">
              <span className={LABEL_CLASS}>{t('nativeContract.withdrawDate')}</span>
              <input type="date" value={date} max={today} onChange={(e) => setDate(e.target.value)} className="form-input h-12 w-auto" />
            </label>
            <button
              type="button"
              onClick={() => setConfirming(true)}
              disabled={!date || withdraw.isPending}
              className={cn(BUTTON_CLASS, BUTTON_TONES.danger, 'disabled:opacity-60')}
              data-testid={STUDENT_CONTRACT_TEST_IDS.BUTTON_WITHDRAW}
            >
              {t('nativeContract.withdrawButton')}
            </button>
          </div>
        </div>
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('nativeContract.withdrawConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{fill(t('nativeContract.withdrawConfirm'), { date: dates.long(endPreview) })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('proposal.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void confirm()}
              className={DESTRUCTIVE_ACTION_CLASS}
              data-testid={STUDENT_CONTRACT_TEST_IDS.BUTTON_CONFIRM_WITHDRAW}
            >
              {t('nativeContract.withdrawButton')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

/** Signing: entry fee + first month, what the entry fee buys, and the pay button. */
function PaymentCard({ journey, paymentsEnabled }: { journey: StudentJourneyItem; paymentsEnabled: boolean }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const dates = useDates();
  const pay = usePayContract();
  const contract = journey.contract;
  if (!contract) return null;
  const amounts = signingPayment(contract.monthlyRent);

  if (contract.signingPaid) {
    return (
      <section className={cn(CARD_CLASS, 'flex items-center gap-3 p-6')}>
        <StepDot state="done" />
        <p className="font-black text-pine">{t('studentContract.payDone')}</p>
      </section>
    );
  }

  const start = async () => {
    try {
      await pay.mutateAsync({ contractId: contract.id, kind: 'firma' });
    } catch {
      toast({ title: t('studentContract.payFailed'), variant: 'destructive' });
    }
  };
  const benefits: TranslationKey[] = [
    'studentContract.payIncludes1',
    'studentContract.payIncludes2',
    'studentContract.payIncludes3',
    'studentContract.payIncludes4',
  ];

  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('studentContract.payTitle')}</h2>
      <dl className="mt-3 divide-y divide-line">
        <div className="flex justify-between gap-4 py-2.5">
          <dt className="text-sm text-sage">{t('studentContract.payEntryFee')}</dt>
          <dd className="text-sm font-black text-ink">{dates.price(amounts.entryFee)}</dd>
        </div>
        <div className="flex justify-between gap-4 py-2.5">
          <dt className="text-sm text-sage">{t('studentContract.payFirstMonth')}</dt>
          <dd className="text-sm font-black text-ink">{dates.price(amounts.firstMonth)}</dd>
        </div>
        <div className="flex justify-between gap-4 py-2.5">
          <dt className="text-sm font-black text-pine">{t('studentContract.payTotal')}</dt>
          <dd className="font-black text-pine">{dates.price(amounts.total)}</dd>
        </div>
      </dl>
      <p className="mt-2 text-sm leading-6 text-sage">{t('studentContract.payFirstMonthHeld')}</p>
      {journey.coverage !== 'garanzia' && contract.deposit != null && (
        <p className="mt-1 text-sm leading-6 text-sage">{fill(t('studentContract.payDepositDirect'), { price: dates.price(contract.deposit) })}</p>
      )}
      <h3 className="mt-5 font-black text-pine">{t('studentContract.payIncludesTitle')}</h3>
      <ul className="mt-2 space-y-2">
        {benefits.map((benefit) => (
          <li key={benefit} className="flex items-start gap-2 text-sm leading-6 text-ink">
            <Check size={16} strokeWidth={3} className="mt-1 shrink-0 text-shutter" aria-hidden />
            {t(benefit)}
          </li>
        ))}
      </ul>
      {paymentsEnabled ? (
        <button
          type="button"
          onClick={() => void start()}
          disabled={pay.isPending}
          className={cn(BUTTON_CLASS, BUTTON_TONES.amber, 'mt-5 w-full disabled:opacity-60')}
          data-testid={STUDENT_CONTRACT_TEST_IDS.BUTTON_PAY}
        >
          {fill(t('studentContract.payButton'), { price: dates.price(amounts.total) })}
        </button>
      ) : (
        <p className="mt-5 rounded-xl bg-cream px-4 py-3 text-sm font-bold text-pine">{t('studentContract.payUnavailable')}</p>
      )}
    </section>
  );
}

/** After moving in, the monthly rent goes through Roomly. */
function RentCard({ journey, paymentsEnabled }: { journey: StudentJourneyItem; paymentsEnabled: boolean }) {
  const { t } = useLanguage();
  const { toast } = useToast();
  const pay = usePayContract();
  const contract = journey.contract;
  // Roomly contracts after the move-in; imported ones only with "Gestione Roomly".
  if (!contract?.rentOnRoomly) return null;
  const start = async () => {
    try {
      await pay.mutateAsync({ contractId: contract.id, kind: 'affitto' });
    } catch {
      toast({ title: t('studentContract.payFailed'), variant: 'destructive' });
    }
  };
  return (
    <section className={cn(CARD_CLASS, 'p-6')}>
      <h2 className={CARD_TITLE_CLASS}>{t('studentContract.rentTitle')}</h2>
      <p className="mt-2 leading-6 text-ink">{t('studentContract.rentText')}</p>
      {paymentsEnabled && (
        <button
          type="button"
          onClick={() => void start()}
          disabled={pay.isPending}
          className={cn(BUTTON_CLASS, BUTTON_TONES.secondary, 'mt-4 w-full disabled:opacity-60')}
          data-testid={STUDENT_CONTRACT_TEST_IDS.BUTTON_PAY_RENT}
        >
          {t('studentContract.rentButton')}
        </button>
      )}
    </section>
  );
}

/** Request stage: what happens next, the chat and the cancel button. */
function RequestDetails({ journey, onCancel }: { journey: StudentJourneyItem; onCancel: () => void }) {
  const { t } = useLanguage();
  const chatHref = chatHrefOf(journey);
  const steps: TranslationKey[] = ['studentContract.next1', 'studentContract.next2', 'studentContract.next3'];
  return (
    <>
      <section className={cn(CARD_CLASS, 'p-6')}>
        <h2 className={CARD_TITLE_CLASS}>{t('studentContract.nextTitle')}</h2>
        <ol className="mt-4 space-y-4">
          {steps.map((step, index) => (
            <li key={step} aria-current={index === 0 ? 'step' : undefined} className="flex items-start gap-3">
              <StepDot state={index === 0 ? 'current' : 'todo'} number={index + 1} />
              <span className={cn('pt-1 leading-6', index === 0 ? 'text-ink' : 'text-sage')}>{t(step)}</span>
            </li>
          ))}
        </ol>
      </section>

      {chatHref && (
        <div className="flex flex-col gap-3 rounded-2xl bg-mint-mist px-5 py-4 sm:flex-row sm:items-center">
          <MessageCircle size={20} className="hidden shrink-0 text-shutter sm:block" aria-hidden />
          <p className="min-w-0 flex-1 text-sm leading-6 text-pine-text">{t('studentContract.chatNote')}</p>
          <Link
            href={chatHref}
            className="inline-flex min-h-11 items-center justify-center self-start rounded-xl bg-shutter px-4 text-sm font-black text-mint-mist transition-colors hover:bg-pine sm:self-auto"
            data-testid={STUDENT_CONTRACT_TEST_IDS.LINK_CHAT}
          >
            {t('studentContract.openChat')}
          </Link>
        </div>
      )}

      {journey.conversationId != null && (
        <button
          type="button"
          onClick={onCancel}
          className={cn(BUTTON_CLASS, BUTTON_TONES.danger, 'w-full')}
          data-testid={STUDENT_CONTRACT_TEST_IDS.BUTTON_CANCEL_REQUEST}
        >
          {t('studentContract.cancelRequest')}
        </button>
      )}
    </>
  );
}

/** The selected rental: hero panel plus the cards of its stage. */
function JourneyView({
  journey,
  today,
  paymentsEnabled,
  onCancel,
}: {
  journey: StudentJourneyItem;
  today: string;
  paymentsEnabled: boolean;
  onCancel: () => void;
}) {
  const { t } = useLanguage();
  const dates = useDates();
  const contract = journey.contract;
  const chatHref = chatHrefOf(journey);
  const pill = <StatusPill journey={journey} today={today} />;
  const roomLine = [journey.roomTitle, journey.roomAddress].filter(Boolean).join(' · ');
  const ownerWithBadge = journey.ownerVerified ? `${journey.ownerName} (${t('studentContract.verifiedOwner')})` : journey.ownerName;

  if (journey.stage === 'request') {
    return (
      <div className="space-y-4">
        <HeroPanel title={journey.roomTitle} subtitle={journey.roomAddress} pill={pill}>
          <HeroDivider />
          <h3 className="text-lg font-black text-mint-mist">{t('studentContract.requestSentTitle')}</h3>
          <p className="mt-1 leading-6 text-mint-wash">
            {fill(t('studentContract.requestSentText'), {
              owner: ownerWithBadge,
              date: journey.requestedAt ? dates.long(journey.requestedAt) : '',
            })}
          </p>
        </HeroPanel>
        <RequestDetails journey={journey} onCancel={onCancel} />
      </div>
    );
  }

  if (journey.stage === 'stay' && contract) {
    const current = contract.currentMonth ?? 1;
    const monthLabel = fill(t('studentContract.monthOf'), { n: current, total: contract.months });
    return (
      <div className="space-y-4">
        <HeroPanel title={journey.roomTitle} subtitle={journey.roomAddress} pill={pill}>
          <div className="mt-5">
            <div
              role="progressbar"
              aria-label={monthLabel}
              aria-valuemin={1}
              aria-valuemax={contract.months}
              aria-valuenow={current}
              className="h-2 overflow-hidden rounded-full bg-shutter"
            >
              <div className="h-full rounded-full bg-sun" style={{ width: `${Math.round((current / contract.months) * 100)}%` }} />
            </div>
            <div className="mt-2 flex flex-wrap justify-between gap-x-4 text-sm text-mint-wash">
              <span>{monthLabel}</span>
              <span>{fill(t('studentContract.until'), { date: dates.long(endOf(contract)) })}</span>
            </div>
          </div>
          <HeroDivider />
          <div className="flex items-center gap-3">
            <Avatar name={journey.ownerName} src={journey.ownerPhotoUrl} />
            <div className="min-w-0 flex-1">
              <p className="truncate font-black text-mint-mist">{journey.ownerName}</p>
              <p className="text-sm text-mint-wash">
                {journey.ownerVerified ? t('studentContract.verifiedOwnerTitle') : t('studentContract.ownerLabel')}
              </p>
            </div>
            {chatHref && (
              <Link
                href={chatHref}
                className={cn('inline-flex min-h-11 items-center rounded-xl px-4 text-sm font-black transition-colors', BUTTON_TONES.secondary)}
                data-testid={STUDENT_CONTRACT_TEST_IDS.LINK_CHAT}
              >
                {t('studentContract.write')}
              </Link>
            )}
          </div>
        </HeroPanel>
        <RentCard journey={journey} paymentsEnabled={paymentsEnabled} />
        <TermsCard journey={journey} chatHref={chatHref} />
        <EndCard journey={journey} today={today} />
      </div>
    );
  }

  const timeline = <TimelineCard items={buildTimeline(journey, today, t, dates.short)} />;

  if (journey.stage === 'move_in' && contract) {
    const startsToday = contract.startDate === today;
    return (
      <div className="space-y-4">
        <HeroPanel
          title={startsToday ? t('studentContract.moveInTodayTitle') : fill(t('studentContract.moveInTitle'), { date: dates.long(contract.startDate) })}
          subtitle={roomLine}
          pill={pill}
        >
          <p className="mt-4 leading-6 text-mint-wash">
            {contract.signedOn && `${fill(t('studentContract.signedOn'), { date: dates.long(contract.signedOn) })} `}
            {contract.registeredOn
              ? fill(t('studentContract.registeredOn'), { date: dates.long(contract.registeredOn) })
              : t('studentContract.registrationByRoomly')}
          </p>
          {chatHref && <ChatLink href={chatHref} tone="secondary" label={t('studentContract.openChat')} className="mt-5" />}
        </HeroPanel>
        {/* Imported contracts were signed outside Roomly: no Roomly steps, no signing payment. */}
        {contract.origin === 'importato' ? (
          <p className={cn(CARD_CLASS, 'p-6 text-sm leading-6 text-ink')}>{t('studentContract.importedNote')}</p>
        ) : (
          <>
            {timeline}
            {!contract.signingPaid && <PaymentCard journey={journey} paymentsEnabled={paymentsEnabled} />}
          </>
        )}
        <TermsCard journey={journey} chatHref={chatHref} />
      </div>
    );
  }

  // Sign stage: the contract is ready to sign, or the owner is still preparing it.
  if (contract?.status === 'in_attesa_firma') {
    return (
      <div className="space-y-4">
        <HeroPanel title={t('studentContract.readyTitle')} subtitle={roomLine} pill={pill}>
          <p className="mt-4 leading-6 text-mint-wash">
            {contract.signatureRequestedAt
              ? fill(t('studentContract.readyText'), { date: dates.long(contract.signatureRequestedAt) })
              : t('studentContract.readyTextNoDate')}
          </p>
          {chatHref && <ChatLink href={chatHref} tone="secondary" label={t('studentContract.openChat')} className="mt-5 w-full" />}
        </HeroPanel>
        {timeline}
        <PaymentCard journey={journey} paymentsEnabled={paymentsEnabled} />
        <TermsCard journey={journey} chatHref={chatHref} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <HeroPanel title={journey.roomTitle} subtitle={journey.roomAddress} pill={pill}>
        <HeroDivider />
        <h3 className="text-lg font-black text-mint-mist">{fill(t('studentContract.acceptedTitle'), { owner: journey.ownerName })}</h3>
        <p className="mt-1 leading-6 text-mint-wash">{t(nextStepText(journey))}</p>
        {chatHref && <ChatLink href={chatHref} tone="secondary" label={t('studentContract.openChat')} className="mt-5" />}
      </HeroPanel>
      {!contract && <CoverageCard journey={journey} />}
      {!contract && <ProposalCard journey={journey} chatHref={chatHref} />}
      {!contract && <DeclarationCard journey={journey} />}
      {!contract && <NeedDocumentCard journey={journey} />}
      {timeline}
      <TermsCard journey={journey} chatHref={chatHref} />
    </div>
  );
}

/** The student's other open rentals: tapping one shows it at the top. */
function OtherJourneys({
  items,
  today,
  onSelect,
}: {
  items: { journey: StudentJourneyItem; index: number }[];
  today: string;
  onSelect: (index: number) => void;
}) {
  const { t } = useLanguage();
  return (
    <section className={cn(CARD_CLASS, 'overflow-hidden')}>
      <h2 className={cn(CARD_TITLE_CLASS, 'px-6 pb-2 pt-5')}>{t('studentContract.otherTitle')}</h2>
      <ul>
        {items.map(({ journey, index }) => (
          <li key={`${journey.conversationId ?? 'c'}-${journey.contract?.id ?? 'r'}`} className="border-t border-line first:border-t-0">
            <button
              type="button"
              onClick={() => onSelect(index)}
              className="flex min-h-11 w-full items-center gap-3 px-6 py-4 text-left transition-colors hover:bg-mint-mist/40"
              data-testid={`${STUDENT_CONTRACT_TEST_IDS.BUTTON_OTHER_PREFIX}${index}`}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate font-black text-pine">{journey.roomTitle}</span>
                <span className="block truncate text-xs text-sage">{journey.roomAddress}</span>
              </span>
              <StatusPill journey={journey} today={today} light />
              <ChevronRight size={18} className="shrink-0 text-sage" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "Contratti precedenti": closed by default, opens a simple list. */
function PastContracts({ items }: { items: StudentPastContractItem[] }) {
  const { t } = useLanguage();
  const dates = useDates();
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className="text-center">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-xl px-3 font-black text-shutter underline underline-offset-4 transition-colors hover:text-pine"
          data-testid={STUDENT_CONTRACT_TEST_IDS.BUTTON_PAST_TOGGLE}
        >
          {t('studentContract.pastToggle')}
          <ChevronDown size={18} className={cn('transition-transform', open && 'rotate-180')} aria-hidden />
        </button>
      </div>
      {open && (
        <ul className={cn(CARD_CLASS, 'mt-3 overflow-hidden')}>
          {items.map((item) => (
            <li key={item.id} className="border-t border-line px-6 py-4 first:border-t-0">
              <p className="truncate font-black text-pine">{item.roomTitle}</p>
              <p className="truncate text-xs text-sage">{item.roomAddress}</p>
              <p className="mt-1 text-sm text-ink">
                {dates.monthYear(item.startDate)} – {dates.monthYear(item.endDate)}
                <span className="text-sage"> · {fill(t('contracts.nextEnded'), { date: dates.long(item.endedOn ?? item.endDate) })}</span>
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ===================== PAGE =====================

export function StudentContractPage() {
  const { t } = useLanguage();
  const { toast } = useToast();
  const client = useQueryClient();
  const { data, isLoading, isError, refetch } = useStudentContract();
  const cancelConversation = useCancelConversation();
  // The shown request, by a stable key: the list order can change after a refresh.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);

  // Back from Stripe Checkout (?pagamento=ok): thank the student, drop the flag.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('pagamento') !== 'ok') return;
    toast({ title: t('studentContract.payReturned') });
    params.delete('pagamento');
    const query = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
    void client.invalidateQueries({ queryKey: getStudentContractQueryKey() });
  }, [client, t, toast]);

  const journeys = data?.journeys ?? [];
  // The list can shrink or reorder after a refresh (e.g. a cancelled request, a step done): keep
  // showing the same request, or fall back to the first one when it is gone.
  const foundIndex = selectedKey == null ? -1 : journeys.findIndex((item) => journeyKey(item) === selectedKey);
  const selectedIndex = foundIndex >= 0 ? foundIndex : 0;
  const journey = journeys[selectedIndex];
  const others = journeys.map((item, index) => ({ journey: item, index })).filter((item) => item.index !== selectedIndex);

  const selectJourney = (index: number) => {
    const item = journeys[index];
    setSelectedKey(item ? journeyKey(item) : null);
    window.scrollTo({ top: 0 });
  };

  // Cancels the shown request (only possible while it is pending), then
  // refreshes this page and the inbox so both show the new state.
  const cancelRequest = async () => {
    if (journey?.conversationId == null) return;
    try {
      await cancelConversation.mutateAsync({ id: journey.conversationId });
      toast({ title: t('studentContract.cancelDone') });
    } catch {
      toast({ title: t('studentContract.cancelFailed'), variant: 'destructive' });
    } finally {
      setConfirmCancel(false);
      await Promise.all([
        client.invalidateQueries({ queryKey: getStudentContractQueryKey() }),
        client.invalidateQueries({ queryKey: getListConversationsQueryKey() }),
      ]);
    }
  };

  return (
    <AppShell>
      <div className="mx-auto max-w-[720px] px-5 pb-16 pt-8 lg:pt-10">
        <PageIntro eyebrow={t('nav.contracts')} title={t('studentContract.title')} />

        {isLoading ? (
          <div className="space-y-4" aria-hidden>
            <div className="skeleton h-8 rounded-xl" />
            <div className="skeleton h-52 rounded-2xl" />
            <div className="skeleton h-40 rounded-2xl" />
          </div>
        ) : isError || !data ? (
          <QueryError onRetry={() => void refetch()} />
        ) : (
          <div className="space-y-6">
            {journey ? (
              <div>
                <StepBar stage={journey.stage} />
                <JourneyView
                  journey={journey}
                  today={data.today}
                  paymentsEnabled={data.paymentsEnabled}
                  onCancel={() => setConfirmCancel(true)}
                />
              </div>
            ) : (
              <EmptyState
                title={t('contracts.emptyTitle')}
                text={t('studentContract.emptyText')}
                action={
                  <Link
                    href={APP_ROUTES.HOME}
                    className="inline-flex min-h-12 items-center rounded-xl bg-shutter px-5 text-sm font-black text-mint-mist transition-colors hover:bg-pine"
                    data-testid={STUDENT_CONTRACT_TEST_IDS.LINK_FIND_ROOM}
                  >
                    {t('nav.findRoom')}
                  </Link>
                }
              />
            )}

            {others.length > 0 && <OtherJourneys items={others} today={data.today} onSelect={selectJourney} />}
            {data.pastContracts.length > 0 && <PastContracts items={data.pastContracts} />}
            {journey && <p className="text-xs leading-5 text-sage">{t(FOOTNOTE_BY_TYPE[journey.contract?.type ?? journey.proposal?.type ?? 'transitorio_studenti'])}</p>}
          </div>
        )}
      </div>

      <AlertDialog open={confirmCancel} onOpenChange={setConfirmCancel}>
        <AlertDialogContent className="w-[300px] sm:w-[350px]">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('studentContract.cancelTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('studentContract.cancelText')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('studentContract.cancelKeep')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void cancelRequest()}
              disabled={cancelConversation.isPending}
              className={DESTRUCTIVE_ACTION_CLASS}
              data-testid={STUDENT_CONTRACT_TEST_IDS.BUTTON_CONFIRM_CANCEL}
            >
              {t('studentContract.cancelConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  );
}
