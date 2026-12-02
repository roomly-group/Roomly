import { FileUp } from 'lucide-react';
import { GUARANTEE_DOCUMENT_MAX_BYTES, GUARANTEE_DOCUMENT_TYPES, GUARANTEE_DOCUMENTS_MAX, GUARANTEE_ENABLED } from '@workspace/api-zod';
import { useLanguage } from '@/lib/i18n';
import { useToast } from '@/hooks/use-toast';
import { useMyGuarantee, useUploadGuaranteeDocument } from '@/hooks/use-flow';

type TranslationKey = Parameters<ReturnType<typeof useLanguage>['t']>[0];

const STATUS_TEXT: Record<'none' | 'in_revisione' | 'approvata' | 'rifiutata', TranslationKey> = {
  none: 'flow.guaranteeNone',
  in_revisione: 'flow.guaranteeReview',
  approvata: 'flow.guaranteeApproved',
  rifiutata: 'flow.guaranteeRejected',
};

/** Guarantee pre-approval: the parents' income documents, reviewed by Roomly. Hidden until the guarantee is live. */
export function GuaranteeCard() {
  if (!GUARANTEE_ENABLED) return null;
  return <GuaranteeCardBody />;
}

function GuaranteeCardBody() {
  const { t } = useLanguage();
  const { toast } = useToast();
  const { data } = useMyGuarantee();
  const upload = useUploadGuaranteeDocument();
  if (!data?.enabled) return null;
  const full = data.status !== 'rifiutata' && data.documents >= GUARANTEE_DOCUMENTS_MAX;

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > GUARANTEE_DOCUMENT_MAX_BYTES || !(GUARANTEE_DOCUMENT_TYPES as readonly string[]).includes(file.type)) {
      toast({ title: t('flow.guaranteeBadFile'), variant: 'destructive' });
      return;
    }
    try {
      await upload.mutateAsync(file);
    } catch {
      toast({ title: t('flow.guaranteeUploadFailed'), variant: 'destructive' });
    }
  };

  return (
    <section className="surface rounded-2xl p-5 sm:p-7" data-testid="panel-guarantee">
      <h2 className="text-lg font-black text-pine">{t('flow.guaranteeTitle')}</h2>
      <p className="mt-1 text-sm leading-6 text-sage">{t('flow.guaranteeText')}</p>
      <p className="mt-3 text-sm font-bold text-ink">{t(STATUS_TEXT[data.status])}</p>
      {data.note && <p className="mt-1 text-sm text-sage">{data.note}</p>}
      {data.status !== 'approvata' && !full && (
        <label className="mt-4 inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl bg-mint-mist px-4 text-sm font-black text-pine hover:bg-mint-wash">
          <FileUp size={16} aria-hidden /> {t('flow.guaranteeUpload')}
          <input
            type="file"
            accept={GUARANTEE_DOCUMENT_TYPES.join(',')}
            className="sr-only"
            disabled={upload.isPending}
            onChange={(event) => {
              void onFile(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </label>
      )}
    </section>
  );
}
