import { useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, CircleAlert, CircleCheck, FileText, Loader2, Upload, Wallet, X } from 'lucide-react';
import { Link, useLocation } from 'wouter';
import {
  CONTRACT_FILE_MAX_BYTES,
  CONTRACT_FILE_MIME,
  CONTRACT_REGISTRATION_REFERENCE_MAX_LENGTH,
  IMPORT_LIMITS,
  MONTHLY_MANAGEMENT_FEE_EUR,
  ORDINARY_NEED_PARTIES,
  ORDINARY_NEEDS,
  TAX_CODE_PATTERN,
  concordatoRentRange,
  deriveContractType,
  freeContractFirstTerm,
  type ContractDocumentKind,
  type ImportContractBody,
  type ImportPaymentMethod,
  type OrdinaryNeedParty,
} from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { APP_ROUTES } from '@/lib/constants';
import { useFormat } from '@/hooks/use-format';
import { useToast } from '@/hooks/use-toast';
import { useOwnerPayoutsOnboarding } from '@/hooks/use-flow';
import {
  deleteContractFile,
  importErrorOf,
  useImportContract,
  useImportRooms,
  useUploadContractFile,
} from '@/hooks/use-contract-import';
import { AppShell } from '@/components/layout/app-shell';
import { PageIntro } from '@/components/shared/page-intro';
import { QueryError } from '@/components/shared/query-error';
import { Button } from '@/components/shared/button';
import AddressAutocomplete, { type AddressFeature } from '@/components/AddressAutocomplete';
import {
  ConcordatoFields,
  EMPTY_CONCORDATO_DRAFT,
  RentRegimeField,
  concordatoFromDraft,
  isNapoli,
  type ConcordatoDraft,
} from '@/components/shared/concordato-fields';
import { cn } from '@/lib/utils';

// "Importa contratto" (/owner/contracts/import): a contract the owner already
// signed and registered outside Roomly, in three steps:
//   1. the signed PDF (and, if at hand, the registration receipt)
//   2. room, tenant, dates, rent and payments, registration
//   3. summary and confirm
// The contract type is never picked by hand: it follows from the regime of the
// room, the dates and the reason (student / documented need), with the same
// rules the backend applies again (api-zod, concordato-napoli.ts).

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];

// ===================== CONFIGURATION =====================

const STEPS: TranslationKey[] = ['import.step1', 'import.step2', 'import.step3'];
const CARD_CLASS = 'rounded-2xl border border-pine/10 bg-paper p-5 shadow-rest sm:p-6';
const SECTION_TITLE_CLASS = 'text-lg font-black tracking-[-0.03em] text-pine';
const LABEL_CLASS = 'mb-1.5 block text-xs font-extrabold text-pine';
const HINT_CLASS = 'mt-1.5 block text-xs font-bold text-sage';
const ERROR_TEXT_CLASS = 'mt-1.5 flex items-start gap-1.5 text-xs font-bold text-terracotta';
const CHOICE_CLASS = 'min-h-11 rounded-xl border px-4 py-2.5 text-left text-sm font-black transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const CHOICE_ON = 'border-shutter bg-mint-mist text-pine';
const CHOICE_OFF = 'border-field bg-paper text-pine hover:border-shutter';
/** Days of the month the rent can fall on. */
const PAYMENT_DAY_MAX = 31;

const IMPORT_TEST_IDS = {
  BUTTON_NEXT: 'button-import-next',
  BUTTON_BACK: 'button-import-back',
  BUTTON_CONFIRM: 'button-import-confirm',
  FILE_PREFIX: 'input-import-file-',
} as const;

const PAYMENT_LABELS: Record<ImportPaymentMethod, TranslationKey> = {
  stripe: 'import.methodStripe',
  bonifico: 'import.methodBonifico',
  contanti: 'import.methodContanti',
};

/** Today as YYYY-MM-DD in the user's time zone (dates are compared as text). */
const todayIso = () => new Date().toLocaleDateString('sv-SE');
const toNumber = (value: string) => (value.trim() ? Number(value.replace(',', '.')) : NaN);

/**
 * Street + number and city of a Geoapify suggestion (same reading as the new
 * listing form), cut to the import limits so the backend never refuses them.
 */
function addressFromFeature(feature: AddressFeature) {
  const props = feature.properties ?? {};
  const address =
    [props.street, props.housenumber].filter(Boolean).join(' ') || props.address_line1 || props.name || '';
  const city = props.city || props.town || props.village || props.county || '';
  return {
    newAddress: address.slice(0, IMPORT_LIMITS.ROOM_ADDRESS_MAX_CHARS),
    newCity: city.slice(0, IMPORT_LIMITS.CITY_MAX_CHARS),
  };
}

// ===================== FORM STATE =====================

type PickedFile = { id: number; name: string };
type FileSlot = 'contract' | 'receipt' | 'need' | 'enrollment';
const SLOT_KIND: Record<FileSlot, ContractDocumentKind> = {
  contract: 'contratto',
  receipt: 'ricevuta_registrazione',
  need: 'esigenza',
  enrollment: 'iscrizione_universita',
};

type ImportForm = {
  roomKind: 'existing' | 'new';
  roomId: number | null;
  newTitle: string;
  newAddress: string;
  newCity: string;
  newRegime: 'concordato' | 'libero';
  newFreeConfirmed: boolean;
  concordato: ConcordatoDraft;
  firstName: string;
  lastName: string;
  taxCode: string;
  email: string;
  startDate: string;
  endDate: string;
  reason: 'student' | 'need' | null;
  residenceCity: string;
  university: string;
  needParty: OrdinaryNeedParty;
  needReason: string;
  needDetail: string;
  monthlyRent: string;
  deposit: string;
  monthlyCharges: string;
  flatTax: boolean | null;
  paymentDay: string;
  paymentMethod: ImportPaymentMethod;
  guarantee: boolean;
  registeredOn: string;
  registrationReference: string;
};

const EMPTY_FORM: ImportForm = {
  roomKind: 'existing',
  roomId: null,
  newTitle: '',
  newAddress: '',
  newCity: '',
  newRegime: 'concordato',
  newFreeConfirmed: false,
  concordato: EMPTY_CONCORDATO_DRAFT,
  firstName: '',
  lastName: '',
  taxCode: '',
  email: '',
  startDate: '',
  endDate: '',
  reason: null,
  residenceCity: '',
  university: '',
  needParty: 'proprietario',
  needReason: '',
  needDetail: '',
  monthlyRent: '',
  deposit: '',
  monthlyCharges: '',
  flatTax: null,
  paymentDay: '1',
  paymentMethod: 'bonifico',
  guarantee: false,
  registeredOn: '',
  registrationReference: '',
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ===================== PIECES =====================

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | false; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className={LABEL_CLASS}>{label}</span>
      {children}
      {error ? (
        <span className={ERROR_TEXT_CLASS} role="alert">
          <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden /> {error}
        </span>
      ) : (
        hint && <span className={HINT_CLASS}>{hint}</span>
      )}
    </label>
  );
}

/** Steps bar: number + name, the current one highlighted. */
function Stepper({ step }: { step: number }) {
  const { t } = useLanguage();
  return (
    <ol className="mb-5 flex gap-2" aria-label={t('import.stepOf').replace('{n}', String(step))}>
      {STEPS.map((label, index) => {
        const number = index + 1;
        const state = number < step ? 'done' : number === step ? 'current' : 'todo';
        return (
          <li key={label} aria-current={state === 'current' ? 'step' : undefined} className="flex min-w-0 flex-1 items-center gap-2">
            <span
              className={cn(
                'grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-black',
                state === 'done' && 'bg-shutter text-mint-mist',
                state === 'current' && 'bg-pine text-mint-mist',
                state === 'todo' && 'border-2 border-field text-sage',
              )}
              aria-hidden
            >
              {state === 'done' ? <Check size={15} strokeWidth={3} /> : number}
            </span>
            <span className={cn('truncate text-sm font-black', state === 'todo' ? 'text-sage' : 'text-pine')}>{t(label)}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** One PDF slot: pick → upload right away → show the name with "Rimuovi". */
function PdfSlot({
  slot,
  title,
  hint,
  file,
  onChange,
  invalid,
}: {
  slot: FileSlot;
  title: string;
  hint: string;
  file: PickedFile | null;
  onChange: (file: PickedFile | null) => void;
  invalid?: boolean;
}) {
  const { t } = useLanguage();
  const upload = useUploadContractFile();
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const pick = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0];
    event.target.value = '';
    if (!picked) return;
    // Checked here for a quick answer; the server checks the PDF signature again.
    const isPdf = picked.type === CONTRACT_FILE_MIME || picked.name.toLowerCase().endsWith('.pdf');
    if (!isPdf || picked.size === 0 || picked.size > CONTRACT_FILE_MAX_BYTES) {
      setError(t('import.fileInvalid'));
      return;
    }
    setError(null);
    try {
      const uploaded = await upload.mutateAsync({ file: picked, kind: SLOT_KIND[slot] });
      if (file && file.id !== uploaded.id) void deleteContractFile(file.id).catch(() => undefined);
      onChange({ id: uploaded.id, name: picked.name });
    } catch (uploadError) {
      const code = importErrorOf(uploadError)?.code;
      setError(code === 'duplicate_file' ? t('import.error.duplicate_file') : code === 'invalid' ? t('import.fileInvalid') : t('import.uploadFailed'));
    }
  };

  const remove = () => {
    if (!file) return;
    // Best effort: a file left behind is removed by the server after 24 hours.
    void deleteContractFile(file.id).catch(() => undefined);
    onChange(null);
  };

  return (
    <div>
      <p className="text-sm font-black text-pine">{title}</p>
      <p className="mt-0.5 text-xs font-bold text-sage">{hint}</p>
      {file ? (
        <div className="mt-2 flex min-h-12 items-center gap-3 rounded-xl border border-line bg-mint-mist/60 px-4">
          <FileText size={18} className="shrink-0 text-shutter" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-sm font-extrabold text-ink">{file.name}</span>
          <button
            type="button"
            onClick={remove}
            className="inline-flex min-h-11 items-center gap-1 text-sm font-black text-terracotta"
            aria-label={`${t('import.remove')} ${file.name}`}
          >
            <X size={15} aria-hidden /> {t('import.remove')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={upload.isPending}
          className={cn(
            'mt-2 flex min-h-20 w-full flex-col items-center justify-center rounded-xl border-2 border-dashed bg-mint-mist p-3 text-center transition-colors hover:bg-mint-wash/40 disabled:opacity-60',
            invalid ? 'border-terracotta' : 'border-outline',
          )}
        >
          {upload.isPending ? <Loader2 size={20} className="animate-spin text-shutter" aria-hidden /> : <Upload size={20} className="text-shutter" aria-hidden />}
          <span className="mt-1.5 text-sm font-black text-pine">{upload.isPending ? t('import.uploading') : t('import.choose')}</span>
        </button>
      )}
      <input
        ref={inputRef}
        type="file"
        accept="application/pdf,.pdf"
        onChange={(event) => void pick(event)}
        className="sr-only"
        tabIndex={-1}
        data-testid={`${IMPORT_TEST_IDS.FILE_PREFIX}${slot}`}
      />
      {error && (
        <p className={ERROR_TEXT_CLASS} role="alert">
          <CircleAlert size={14} className="mt-0.5 shrink-0" aria-hidden /> {error}
        </p>
      )}
    </div>
  );
}

function SummaryLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t border-line py-2.5 first:border-t-0">
      <dt className="text-sm text-sage">{label}</dt>
      <dd className="text-right text-sm font-extrabold text-ink">{value}</dd>
    </div>
  );
}

// ===================== PAGE =====================

export function ImportContractPage() {
  const { t } = useLanguage();
  const format = useFormat();
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const roomsQuery = useImportRooms();
  const importContract = useImportContract();
  const payouts = useOwnerPayoutsOnboarding();

  const [step, setStep] = useState(1);
  const [files, setFiles] = useState<Record<FileSlot, PickedFile | null>>({ contract: null, receipt: null, need: null, enrollment: null });
  const [form, setForm] = useState<ImportForm>(EMPTY_FORM);
  const [showErrors, setShowErrors] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const set = (patch: Partial<ImportForm>) => setForm((current) => ({ ...current, ...patch }));
  const setFile = (slot: FileSlot) => (file: PickedFile | null) => setFiles((current) => ({ ...current, [slot]: file }));

  const rooms = useMemo(() => roomsQuery.data?.rooms ?? [], [roomsQuery.data]);
  const room = form.roomKind === 'existing' ? rooms.find((item) => item.id === form.roomId) ?? null : null;
  const paymentsEnabled = roomsQuery.data?.paymentsEnabled ?? false;
  const payoutsReady = roomsQuery.data?.payoutsReady ?? false;
  const guaranteeEnabled = roomsQuery.data?.guaranteeEnabled ?? false;
  const today = todayIso();

  // ----- What the rules make of the current answers -----
  const regime = form.roomKind === 'existing' ? room?.regime ?? 'concordato' : form.newRegime;
  const city = form.roomKind === 'existing' ? room?.city ?? '' : form.newCity;
  const inNapoli = isNapoli(city);
  const endDate = regime === 'libero' ? (form.startDate ? freeContractFirstTerm(form.startDate) : '') : form.endDate;
  // An existing room with saved Napoli data uses them; otherwise the owner fills them here.
  const needsConcordatoForm = regime === 'concordato' && inNapoli && !(room?.hasConcordatoData ?? false);
  const concordato = room?.data ?? (needsConcordatoForm ? concordatoFromDraft(form.concordato) : null);
  const derived =
    form.startDate && endDate && endDate > form.startDate && (form.roomKind === 'new' ? form.newCity.trim() : room)
      ? deriveContractType({
          city,
          regime,
          startDate: form.startDate,
          endDate,
          studentOutsideNapoli: form.reason === 'student',
          documentedNeed: form.reason === 'need',
        })
      : null;
  const contractType = derived?.ok ? derived.type : null;
  const rent = toNumber(form.monthlyRent);
  // Canone concordato: the rent must sit inside the Napoli range (the server blocks it too).
  const range = contractType && contractType !== 'libero_4_4' && concordato ? concordatoRentRange(concordato, contractType) : null;
  const rentOutOfRange = Boolean(range?.ok && rent > 0 && (rent < range.range.monthlyMin || rent > range.range.monthlyMax));

  // ----- Step 2 checks (the server checks everything again) -----
  const errors = {
    room: form.roomKind === 'existing' ? !room : !form.newTitle.trim() || !form.newAddress.trim() || !form.newCity.trim(),
    city: Boolean(city) && !inNapoli,
    regimeConfirm: form.roomKind === 'new' && form.newRegime === 'libero' && !form.newFreeConfirmed,
    concordato: needsConcordatoForm && !concordato,
    firstName: !form.firstName.trim(),
    lastName: !form.lastName.trim(),
    taxCode: !TAX_CODE_PATTERN.test(form.taxCode.trim().toUpperCase()),
    email: !EMAIL_PATTERN.test(form.email.trim()),
    startDate: !form.startDate,
    endDate: regime === 'concordato' && (!form.endDate || form.endDate <= form.startDate),
    reason: regime === 'concordato' && !form.reason,
    student: form.reason === 'student' && regime === 'concordato' && (!form.residenceCity.trim() || !form.university.trim() || !files.enrollment || isNapoli(form.residenceCity)),
    need: form.reason === 'need' && regime === 'concordato' && (!form.needReason || !files.need),
    type: Boolean(derived && !derived.ok),
    rent: !(rent > 0 && rent <= IMPORT_LIMITS.RENT_MAX_EUR),
    rentRange: rentOutOfRange,
    deposit: form.deposit.trim() !== '' && !(toNumber(form.deposit) >= 0),
    charges: form.monthlyCharges.trim() !== '' && !(toNumber(form.monthlyCharges) >= 0),
    paymentDay: !(Number.isInteger(toNumber(form.paymentDay)) && toNumber(form.paymentDay) >= 1 && toNumber(form.paymentDay) <= PAYMENT_DAY_MAX),
    registeredOn: !form.registeredOn || form.registeredOn > today,
    reference: !form.registrationReference.trim(),
  };
  const step2Ok = !Object.values(errors).some(Boolean);
  const show = (failed: boolean) => showErrors && failed;

  const goNext = () => {
    setSubmitError(null);
    if (step === 1 && !files.contract) {
      setShowErrors(true);
      return;
    }
    if (step === 2 && !step2Ok) {
      setShowErrors(true);
      return;
    }
    setShowErrors(false);
    setStep((current) => Math.min(3, current + 1));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const goBack = () => {
    setSubmitError(null);
    setStep((current) => Math.max(1, current - 1));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const submit = async () => {
    if (!files.contract || !step2Ok || importContract.isPending) return;
    const isStudent = contractType === 'transitorio_studenti';
    const isNeed = contractType === 'transitorio_ordinario';
    const body: ImportContractBody = {
      room:
        form.roomKind === 'existing'
          ? { kind: 'existing', roomId: form.roomId!, data: needsConcordatoForm ? concordato : null }
          : {
              kind: 'new',
              title: form.newTitle.trim(),
              address: form.newAddress.trim(),
              city: form.newCity.trim(),
              regime: form.newRegime,
              freeRegimeConfirmed: form.newFreeConfirmed,
              data: needsConcordatoForm ? concordato : null,
            },
      tenant: { firstName: form.firstName.trim(), lastName: form.lastName.trim(), taxCode: form.taxCode.trim().toUpperCase(), email: form.email.trim() },
      student: isStudent ? { residenceCity: form.residenceCity.trim(), university: form.university.trim() } : null,
      need: isNeed ? { party: form.needParty, reason: form.needReason, detail: form.needDetail.trim() || undefined } : null,
      startDate: form.startDate,
      endDate: regime === 'libero' ? null : form.endDate,
      monthlyRent: rent,
      deposit: form.deposit.trim() ? toNumber(form.deposit) : null,
      monthlyCharges: form.monthlyCharges.trim() ? toNumber(form.monthlyCharges) : null,
      flatTax: form.flatTax,
      paymentDay: toNumber(form.paymentDay),
      paymentMethod: form.paymentMethod,
      guarantee: guaranteeEnabled && form.guarantee,
      registeredOn: form.registeredOn,
      registrationReference: form.registrationReference.trim(),
      files: {
        contract: files.contract.id,
        registrationReceipt: files.receipt?.id ?? null,
        need: isNeed ? files.need?.id ?? null : null,
        enrollment: isStudent ? files.enrollment?.id ?? null : null,
      },
    };
    setSubmitError(null);
    try {
      const result = await importContract.mutateAsync(body);
      toast({ title: t('import.done'), description: result.tenantEmailSent ? undefined : t('import.doneEmailFailed') });
      setLocation(APP_ROUTES.OWNER_CONTRACTS);
    } catch (error) {
      // Only friendly, translated texts: the code picks the message, never the server wording.
      const info = importErrorOf(error);
      const key = info?.code ? (`import.error.${info.code}` as TranslationKey) : 'import.error.generic';
      const text = t(key) === key ? t('import.error.generic') : t(key);
      setSubmitError(
        info?.code === 'rent_out_of_range' && info.monthlyMin != null && info.monthlyMax != null
          ? text.replace('{min}', format.price(info.monthlyMin)).replace('{max}', format.price(info.monthlyMax))
          : text,
      );
    }
  };

  const startPayouts = async () => {
    try {
      await payouts.mutateAsync();
    } catch {
      toast({ title: t('messages.actionFailed'), description: t('flow.ownerPayoutsFailed'), variant: 'destructive' });
    }
  };

  const fileError = (failed: boolean) => (show(failed) ? t('import.fieldsMissing') : false);

  return (
    <AppShell>
      <div className="mx-auto max-w-[760px] px-5 pb-16 pt-8 lg:px-8 lg:pt-10">
        <Link href={APP_ROUTES.OWNER_CONTRACTS} className="mb-6 inline-flex min-h-11 items-center gap-2 text-sm font-black text-shutter">
          <ChevronLeft size={16} aria-hidden /> {t('import.back')}
        </Link>
        <PageIntro eyebrow={t('nav.contracts')} title={t('import.title')} description={t('import.subtitle')} />
        <Stepper step={step} />

        {roomsQuery.isError ? (
          <QueryError onRetry={() => void roomsQuery.refetch()} />
        ) : roomsQuery.isLoading ? (
          <div className="skeleton h-64 rounded-2xl" aria-hidden />
        ) : (
          <div className="space-y-4">
            {/* ---------- Step 1: documents ---------- */}
            {step === 1 && (
              <section className={cn(CARD_CLASS, 'space-y-5')}>
                <PdfSlot
                  slot="contract"
                  title={t('import.fileTitle')}
                  hint={t('import.fileHint')}
                  file={files.contract}
                  onChange={setFile('contract')}
                  invalid={show(!files.contract)}
                />
                <PdfSlot slot="receipt" title={t('import.receiptTitle')} hint={t('import.receiptHint')} file={files.receipt} onChange={setFile('receipt')} />
              </section>
            )}

            {/* ---------- Step 2: details ---------- */}
            {step === 2 && (
              <>
                <section className={CARD_CLASS} aria-labelledby="import-room">
                  <h2 id="import-room" className={SECTION_TITLE_CLASS}>
                    {t('import.roomTitle')}
                  </h2>
                  <div className="mt-3 grid gap-2 sm:grid-cols-2">
                    {(['existing', 'new'] as const).map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        aria-pressed={form.roomKind === kind}
                        onClick={() => set({ roomKind: kind })}
                        className={cn(CHOICE_CLASS, form.roomKind === kind ? CHOICE_ON : CHOICE_OFF)}
                        data-testid={`button-import-room-${kind}`}
                      >
                        {t(kind === 'existing' ? 'import.roomExisting' : 'import.roomNew')}
                      </button>
                    ))}
                  </div>

                  {form.roomKind === 'existing' ? (
                    <div className="mt-4">
                      {rooms.length === 0 ? (
                        <p className="rounded-xl bg-cream px-4 py-3 text-sm font-bold text-sage">{t('import.roomNone')}</p>
                      ) : (
                        <Field label={t('import.roomPick')} error={show(errors.room) && t('import.fieldsMissing')}>
                          <select
                            value={form.roomId ?? ''}
                            onChange={(event) => set({ roomId: event.target.value ? Number(event.target.value) : null, concordato: EMPTY_CONCORDATO_DRAFT })}
                            className="form-input h-12"
                            data-testid="select-import-room"
                          >
                            <option value="">{t('import.roomPick')}</option>
                            {rooms.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.title} · {item.address}
                                {!item.available ? ` (${t('import.roomRented')})` : ''}
                              </option>
                            ))}
                          </select>
                        </Field>
                      )}
                      {room?.hasConcordatoData && regime === 'concordato' && (
                        <p className="mt-2 text-xs font-bold text-shutter">{t('import.roomDataSaved')}</p>
                      )}
                    </div>
                  ) : (
                    <div className="mt-4 space-y-4">
                      <p className="text-xs font-bold text-sage">{t('import.roomNewHint')}</p>
                      <Field label={t('import.roomNewTitle')} error={show(!form.newTitle.trim()) && t('import.fieldsMissing')}>
                        <input value={form.newTitle} onChange={(e) => set({ newTitle: e.target.value })} maxLength={IMPORT_LIMITS.ROOM_TITLE_MAX_CHARS} className="form-input" />
                      </Field>
                      {/* Address from the address API (Geoapify): picking a suggestion fills
                          address and city; typing again clears them, so only a picked one counts. */}
                      <Field
                        label={t('import.roomNewAddress')}
                        hint={t('newListing.addressHint')}
                        error={show(!form.newAddress.trim() || !form.newCity.trim()) && t('import.roomAddressPick')}
                      >
                        <AddressAutocomplete
                          onPlaceSelect={(feature) => set(addressFromFeature(feature))}
                          onClear={() => set({ newAddress: '', newCity: '' })}
                        />
                        {form.newAddress && form.newCity && (
                          <span className="mt-2 flex items-center gap-1.5 text-xs font-bold text-shutter">
                            <CircleCheck size={14} className="shrink-0" aria-hidden /> {form.newAddress}, {form.newCity}
                          </span>
                        )}
                      </Field>
                      {inNapoli && (
                        <RentRegimeField
                          regime={form.newRegime}
                          freeConfirmed={form.newFreeConfirmed}
                          onChange={(next) => set({ newRegime: next.regime, newFreeConfirmed: next.freeConfirmed })}
                          showConfirmError={show(errors.regimeConfirm)}
                        />
                      )}
                    </div>
                  )}

                  {errors.city && (
                    <p className={cn(ERROR_TEXT_CLASS, 'mt-3 text-sm')} role="alert">
                      <CircleAlert size={15} className="mt-0.5 shrink-0" aria-hidden /> {t('import.roomNotNapoli')}
                    </p>
                  )}
                </section>

                {needsConcordatoForm && (
                  <ConcordatoFields
                    value={form.concordato}
                    onChange={(next) => set({ concordato: next })}
                    price={rent || undefined}
                    types={contractType && contractType !== 'libero_4_4' ? [contractType] : undefined}
                    showErrors={show(errors.concordato)}
                  />
                )}

                <section className={cn(CARD_CLASS, 'space-y-4')} aria-labelledby="import-tenant">
                  <h2 id="import-tenant" className={SECTION_TITLE_CLASS}>
                    {t('import.tenantTitle')}
                  </h2>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label={t('import.firstName')} error={show(errors.firstName) && t('import.fieldsMissing')}>
                      <input value={form.firstName} onChange={(e) => set({ firstName: e.target.value })} maxLength={IMPORT_LIMITS.NAME_MAX_CHARS} autoComplete="off" className="form-input" data-testid="input-import-first-name" />
                    </Field>
                    <Field label={t('import.lastName')} error={show(errors.lastName) && t('import.fieldsMissing')}>
                      <input value={form.lastName} onChange={(e) => set({ lastName: e.target.value })} maxLength={IMPORT_LIMITS.NAME_MAX_CHARS} autoComplete="off" className="form-input" data-testid="input-import-last-name" />
                    </Field>
                  </div>
                  <Field label={t('import.taxCode')} error={show(errors.taxCode) && t('import.taxCodeInvalid')}>
                    <input
                      value={form.taxCode}
                      onChange={(e) => set({ taxCode: e.target.value.toUpperCase().replace(/\s/g, '') })}
                      maxLength={16}
                      autoComplete="off"
                      autoCapitalize="characters"
                      className="form-input uppercase tracking-[0.08em]"
                      data-testid="input-import-tax-code"
                    />
                  </Field>
                  <Field label={t('import.email')} hint={t('import.emailHint')} error={show(errors.email) && t('import.fieldsMissing')}>
                    <input
                      type="email"
                      inputMode="email"
                      value={form.email}
                      onChange={(e) => set({ email: e.target.value })}
                      maxLength={IMPORT_LIMITS.EMAIL_MAX_CHARS}
                      autoComplete="off"
                      className="form-input"
                      data-testid="input-import-email"
                    />
                  </Field>
                </section>

                <section className={cn(CARD_CLASS, 'space-y-4')} aria-labelledby="import-dates">
                  <h2 id="import-dates" className={SECTION_TITLE_CLASS}>
                    {t('import.datesTitle')}
                  </h2>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label={t('import.startDate')} error={show(errors.startDate) && t('import.fieldsMissing')}>
                      <input type="date" value={form.startDate} onChange={(e) => set({ startDate: e.target.value })} className="form-input h-12" data-testid="input-import-start" />
                    </Field>
                    {regime === 'concordato' && (
                      <Field label={t('import.endDate')} error={show(errors.endDate) && t('import.fieldsMissing')}>
                        <input
                          type="date"
                          value={form.endDate}
                          min={form.startDate || undefined}
                          onChange={(e) => set({ endDate: e.target.value })}
                          className="form-input h-12"
                          data-testid="input-import-end"
                        />
                      </Field>
                    )}
                  </div>
                  {regime === 'libero' && endDate && (
                    <p className="rounded-xl bg-cream px-4 py-3 text-sm font-bold text-pine">{t('import.endDateFree').replace('{date}', format.longDate(endDate))}</p>
                  )}

                  {regime === 'concordato' && (
                    <fieldset>
                      <legend className={LABEL_CLASS}>{t('import.reasonTitle')}</legend>
                      <div className="grid gap-2 sm:grid-cols-2">
                        {(['student', 'need'] as const).map((reason) => (
                          <button
                            key={reason}
                            type="button"
                            aria-pressed={form.reason === reason}
                            onClick={() => set({ reason })}
                            className={cn(CHOICE_CLASS, form.reason === reason ? CHOICE_ON : CHOICE_OFF, show(errors.reason) && 'border-terracotta')}
                            data-testid={`button-import-reason-${reason}`}
                          >
                            {t(reason === 'student' ? 'import.kindStudent' : 'import.kindNeed')}
                          </button>
                        ))}
                      </div>
                    </fieldset>
                  )}

                  {regime === 'concordato' && form.reason === 'student' && (
                    <div className="space-y-4 rounded-xl border border-line p-4">
                      <div className="grid gap-4 sm:grid-cols-2">
                        <Field
                          label={t('import.residenceCity')}
                          error={
                            show(!form.residenceCity.trim())
                              ? t('import.fieldsMissing')
                              : isNapoli(form.residenceCity)
                                ? t('import.error.student_lives_in_napoli')
                                : false
                          }
                        >
                          <input value={form.residenceCity} onChange={(e) => set({ residenceCity: e.target.value })} maxLength={IMPORT_LIMITS.CITY_MAX_CHARS} className="form-input" />
                        </Field>
                        <Field label={t('import.university')} error={show(!form.university.trim()) && t('import.fieldsMissing')}>
                          <input value={form.university} onChange={(e) => set({ university: e.target.value })} maxLength={IMPORT_LIMITS.UNIVERSITY_MAX_CHARS} className="form-input" />
                        </Field>
                      </div>
                      <PdfSlot
                        slot="enrollment"
                        title={t('import.enrollmentFile')}
                        hint={t('import.fileHint')}
                        file={files.enrollment}
                        onChange={setFile('enrollment')}
                        invalid={Boolean(fileError(!files.enrollment))}
                      />
                    </div>
                  )}

                  {regime === 'concordato' && form.reason === 'need' && (
                    <div className="space-y-4 rounded-xl border border-line p-4">
                      <fieldset>
                        <legend className={LABEL_CLASS}>{t('import.needParty')}</legend>
                        <div className="flex flex-wrap gap-2">
                          {ORDINARY_NEED_PARTIES.map((party) => (
                            <button
                              key={party}
                              type="button"
                              aria-pressed={form.needParty === party}
                              onClick={() => set({ needParty: party, needReason: '' })}
                              className={cn(CHOICE_CLASS, form.needParty === party ? CHOICE_ON : CHOICE_OFF)}
                            >
                              {t(party === 'proprietario' ? 'import.needOwner' : 'import.needTenant')}
                            </button>
                          ))}
                        </div>
                      </fieldset>
                      <Field label={t('import.needReason')} error={show(!form.needReason) && t('import.fieldsMissing')}>
                        <select value={form.needReason} onChange={(e) => set({ needReason: e.target.value })} className="form-input h-12">
                          <option value="">{t('import.needReasonPlaceholder')}</option>
                          {ORDINARY_NEEDS[form.needParty].map((reason) => (
                            <option key={reason} value={reason}>
                              {t(`import.need.${reason}` as TranslationKey)}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field label={t('import.needDetail')}>
                        <textarea value={form.needDetail} onChange={(e) => set({ needDetail: e.target.value })} rows={3} maxLength={500} className="form-input resize-none" />
                      </Field>
                      <PdfSlot
                        slot="need"
                        title={t('import.needFile')}
                        hint={t('import.fileHint')}
                        file={files.need}
                        onChange={setFile('need')}
                        invalid={Boolean(fileError(!files.need))}
                      />
                    </div>
                  )}

                  {derived && (
                    <p
                      className={cn(
                        'flex items-start gap-2 rounded-xl px-4 py-3 text-sm font-bold',
                        derived.ok ? 'bg-mint-mist text-pine' : 'bg-terracotta-mist text-terracotta',
                      )}
                      role={derived.ok ? 'status' : 'alert'}
                      data-testid="text-import-type"
                    >
                      {derived.ok ? <Check size={16} className="mt-0.5 shrink-0" aria-hidden /> : <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden />}
                      {derived.ok
                        ? t('import.typeResult').replace('{type}', t(`contractType.${derived.type}` as TranslationKey))
                        : derived.error === 'city_not_supported'
                          ? t('import.typeNotNapoli')
                          : t('import.typeNotAllowed')}
                    </p>
                  )}
                </section>

                <section className={cn(CARD_CLASS, 'space-y-4')} aria-labelledby="import-money">
                  <h2 id="import-money" className={SECTION_TITLE_CLASS}>
                    {t('import.moneyTitle')}
                  </h2>
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field
                      label={t('import.monthlyRent')}
                      error={
                        show(errors.rent)
                          ? t('import.fieldsMissing')
                          : rentOutOfRange && range?.ok
                            ? t('import.error.rent_out_of_range')
                                .replace('{min}', format.price(range.range.monthlyMin))
                                .replace('{max}', format.price(range.range.monthlyMax))
                            : false
                      }
                    >
                      <input type="number" inputMode="decimal" min={0} max={IMPORT_LIMITS.RENT_MAX_EUR} step="0.01" value={form.monthlyRent} onChange={(e) => set({ monthlyRent: e.target.value })} className="form-input" data-testid="input-import-rent" />
                    </Field>
                    <Field label={t('import.deposit')} error={show(errors.deposit) && t('import.fieldsMissing')}>
                      <input type="number" inputMode="decimal" min={0} max={IMPORT_LIMITS.RENT_MAX_EUR} step="0.01" value={form.deposit} onChange={(e) => set({ deposit: e.target.value })} className="form-input" />
                    </Field>
                    <Field label={t('import.monthlyCharges')} error={show(errors.charges) && t('import.fieldsMissing')}>
                      <input type="number" inputMode="decimal" min={0} max={IMPORT_LIMITS.RENT_MAX_EUR} step="0.01" value={form.monthlyCharges} onChange={(e) => set({ monthlyCharges: e.target.value })} className="form-input" />
                    </Field>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <fieldset>
                      <legend className={LABEL_CLASS}>{t('import.flatTax')}</legend>
                      <div className="flex gap-2">
                        {([true, false] as const).map((value) => (
                          <button
                            key={String(value)}
                            type="button"
                            aria-pressed={form.flatTax === value}
                            onClick={() => set({ flatTax: form.flatTax === value ? null : value })}
                            className={cn(CHOICE_CLASS, 'flex-1 text-center', form.flatTax === value ? CHOICE_ON : CHOICE_OFF)}
                          >
                            {t(value ? 'import.yes' : 'import.no')}
                          </button>
                        ))}
                      </div>
                    </fieldset>
                    <Field label={t('import.paymentDay')} error={show(errors.paymentDay) && t('import.fieldsMissing')}>
                      <input type="number" inputMode="numeric" min={1} max={PAYMENT_DAY_MAX} value={form.paymentDay} onChange={(e) => set({ paymentDay: e.target.value })} className="form-input" />
                    </Field>
                  </div>

                  <fieldset>
                    <legend className={LABEL_CLASS}>{t('import.paymentMethod')}</legend>
                    <div className="grid gap-2">
                      {(['stripe', 'bonifico', 'contanti'] as const).map((method) => {
                        const disabled = method === 'stripe' && !(paymentsEnabled && payoutsReady);
                        return (
                          <button
                            key={method}
                            type="button"
                            aria-pressed={form.paymentMethod === method}
                            disabled={disabled}
                            onClick={() => set({ paymentMethod: method })}
                            className={cn(CHOICE_CLASS, form.paymentMethod === method ? CHOICE_ON : CHOICE_OFF)}
                            data-testid={`button-import-method-${method}`}
                          >
                            <span className="block">{t(PAYMENT_LABELS[method])}</span>
                            <span className="mt-0.5 block text-xs font-bold text-sage">
                              {method === 'stripe'
                                ? t('import.methodStripeText').replace('{fee}', String(MONTHLY_MANAGEMENT_FEE_EUR))
                                : t('import.methodManualText')}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    {!paymentsEnabled ? (
                      <p className={HINT_CLASS}>{t('import.paymentsDisabled')}</p>
                    ) : (
                      !payoutsReady && (
                        <div className="mt-2 flex flex-col gap-2 rounded-xl bg-cream px-4 py-3 sm:flex-row sm:items-center">
                          <p className="flex-1 text-xs font-bold text-pine">{t('import.payoutsMissing')}</p>
                          <Button variant="outline" className="min-h-11" onClick={() => void startPayouts()} disabled={payouts.isPending}>
                            <Wallet size={16} aria-hidden /> {t('flow.ownerPayouts')}
                          </Button>
                        </div>
                      )
                    )}
                  </fieldset>

                  {/* The Roomly guarantee stays hidden until it is live (GUARANTEE_ENABLED). */}
                  {guaranteeEnabled && (
                    <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-line p-4">
                      <input type="checkbox" checked={form.guarantee} onChange={(e) => set({ guarantee: e.target.checked })} className="mt-0.5 h-5 w-5 shrink-0 accent-shutter" />
                      <span>
                        <span className="block text-sm font-black text-pine">{t('import.guarantee')}</span>
                        <span className="mt-0.5 block text-xs font-bold text-sage">{t('import.guaranteeText')}</span>
                      </span>
                    </label>
                  )}
                </section>

                <section className={cn(CARD_CLASS, 'space-y-4')} aria-labelledby="import-registration">
                  <h2 id="import-registration" className={SECTION_TITLE_CLASS}>
                    {t('import.registrationTitle')}
                  </h2>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field
                      label={t('import.registeredOn')}
                      error={show(errors.registeredOn) && (form.registeredOn > today ? t('import.error.registration_in_future') : t('import.fieldsMissing'))}
                    >
                      <input type="date" value={form.registeredOn} max={today} onChange={(e) => set({ registeredOn: e.target.value })} className="form-input h-12" data-testid="input-import-registered-on" />
                    </Field>
                    <Field label={t('import.registrationReference')} hint={t('import.registrationReferenceHint')} error={show(errors.reference) && t('import.fieldsMissing')}>
                      <input
                        value={form.registrationReference}
                        onChange={(e) => set({ registrationReference: e.target.value })}
                        maxLength={CONTRACT_REGISTRATION_REFERENCE_MAX_LENGTH}
                        className="form-input"
                        data-testid="input-import-reference"
                      />
                    </Field>
                  </div>
                </section>
              </>
            )}

            {/* ---------- Step 3: summary ---------- */}
            {step === 3 && (
              <section className={CARD_CLASS} aria-labelledby="import-summary">
                <h2 id="import-summary" className={SECTION_TITLE_CLASS}>
                  {t('import.summaryTitle')}
                </h2>
                <p className="mt-1 text-sm leading-6 text-sage">{t('import.summaryText')}</p>
                <dl className="mt-4">
                  {contractType && <SummaryLine label={t('contractDocs.type')} value={t(`contractType.${contractType}` as TranslationKey)} />}
                  <SummaryLine label={t('import.roomTitle')} value={form.roomKind === 'existing' ? room?.title ?? '' : `${form.newTitle} · ${form.newAddress}, ${form.newCity}`} />
                  <SummaryLine label={t('import.tenantTitle')} value={`${form.firstName} ${form.lastName} · ${form.taxCode}`} />
                  <SummaryLine label={t('import.email')} value={form.email} />
                  <SummaryLine label={t('contracts.detailPeriod')} value={`${format.longDate(form.startDate)} – ${format.longDate(endDate)}`} />
                  <SummaryLine label={t('import.monthlyRent')} value={format.price(rent)} />
                  {form.deposit.trim() && <SummaryLine label={t('import.deposit')} value={format.price(toNumber(form.deposit))} />}
                  {form.monthlyCharges.trim() && <SummaryLine label={t('import.monthlyCharges')} value={format.price(toNumber(form.monthlyCharges))} />}
                  <SummaryLine label={t('import.paymentMethod')} value={t(PAYMENT_LABELS[form.paymentMethod])} />
                  <SummaryLine label={t('import.registeredOn')} value={`${format.longDate(form.registeredOn)} · ${form.registrationReference}`} />
                  <SummaryLine label={t('contractDocs.documents')} value={[files.contract, files.receipt, files.enrollment, files.need].filter(Boolean).length.toString()} />
                </dl>
                {form.startDate < today && <p className="mt-3 rounded-xl bg-cream px-4 py-3 text-xs font-bold text-sage">{t('import.pastPaid')}</p>}
              </section>
            )}

            {(submitError || (showErrors && step === 2 && !step2Ok)) && (
              <p className="flex items-start gap-2 rounded-xl bg-terracotta-mist px-4 py-3 text-sm font-bold text-terracotta" role="alert">
                <CircleAlert size={16} className="mt-0.5 shrink-0" aria-hidden /> {submitError ?? t('import.fieldsMissing')}
              </p>
            )}

            {/* Navigation: one main action per step, the back link on the left. */}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
              {step > 1 ? (
                <Button variant="outline" className="min-h-12" onClick={goBack} data-testid={IMPORT_TEST_IDS.BUTTON_BACK}>
                  <ChevronLeft size={16} aria-hidden /> {t('import.prev')}
                </Button>
              ) : (
                <span />
              )}
              {step < 3 ? (
                <Button className="min-h-12 px-6" onClick={goNext} data-testid={IMPORT_TEST_IDS.BUTTON_NEXT}>
                  {t('import.next')}
                </Button>
              ) : (
                <Button className="min-h-12 px-6" onClick={() => void submit()} disabled={importContract.isPending} data-testid={IMPORT_TEST_IDS.BUTTON_CONFIRM}>
                  {importContract.isPending ? t('import.confirming') : t('import.confirm')}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </AppShell>
  );
}
