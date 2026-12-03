import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { errorForLog, logger } from "./logger.js";

// Transactional emails through Amazon SES (team decision, December 2026).
// The AWS credentials are read by the SDK from the environment
// (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY or the host's role): they are
// never written in the code. Without SES_FROM_EMAIL and AWS_REGION, emails
// are not sent and the reason is logged (local development, tests).

// ===================== CONFIGURATION =====================

/** Environment variables (set in Railway / .env by the team). */
const SES_REGION_ENV = "AWS_REGION" as const;
const SES_FROM_ENV = "SES_FROM_EMAIL" as const;
/** Optional: where the tenant's replies go (e.g. the support inbox). */
const SES_REPLY_TO_ENV = "SES_REPLY_TO_EMAIL" as const;

/** Name shown as the sender. */
const SENDER_NAME = "Roomly" as const;
/** Frontend pages linked from the emails. */
const PRIVACY_PAGE = "/privacy" as const;
const REGISTER_PAGE = "/register" as const;
/** Years the contract documents are kept after the end (same as CONTRACT_FILE_RETENTION_YEARS). */
const RETENTION_TEXT_YEARS = 10 as const;

// ===================== CLIENT =====================

let client: SESv2Client | null = null;

/** True when the server can send emails. */
export const emailEnabled = () => Boolean(process.env[SES_REGION_ENV] && process.env[SES_FROM_ENV]);

function sesClient() {
  if (!client) client = new SESv2Client({ region: process.env[SES_REGION_ENV] });
  return client;
}

/** Escapes text placed in the HTML body (names and addresses are typed by users). */
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

/** Removes line breaks from text placed in the subject (header injection). */
const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();

/**
 * Sends one email. Returns false (and logs why) when SES is not configured or
 * refuses it: the caller's action must not fail because of an email.
 */
export async function sendEmail(input: { to: string; subject: string; text: string; html: string }): Promise<boolean> {
  if (!emailEnabled()) {
    logger.warn("Email not sent: SES is not configured");
    return false;
  }
  const replyTo = process.env[SES_REPLY_TO_ENV];
  try {
    await sesClient().send(
      new SendEmailCommand({
        FromEmailAddress: `${SENDER_NAME} <${process.env[SES_FROM_ENV]}>`,
        Destination: { ToAddresses: [input.to] },
        ReplyToAddresses: replyTo ? [replyTo] : undefined,
        Content: {
          Simple: {
            Subject: { Data: oneLine(input.subject), Charset: "UTF-8" },
            Body: {
              Text: { Data: input.text, Charset: "UTF-8" },
              Html: { Data: input.html, Charset: "UTF-8" },
            },
          },
        },
      }),
    );
    return true;
  } catch (error) {
    // The address is personal data: it is not logged.
    logger.error({ error: errorForLog(error) }, "SES refused the email");
    return false;
  }
}

// ===================== TEMPLATES =====================

/**
 * Email to the tenant of an imported contract: the GDPR notice (art. 14: the
 * data came from the owner, not from them) and, with "Gestione Roomly", how to
 * pay the rent on Roomly. Draft written by Roomly's team, December 2026.
 */
export function importedContractEmail(input: {
  appOrigin: string;
  tenantFirstName: string;
  ownerName: string;
  roomAddress: string;
  startDate: string;
  endDate: string;
  management: boolean;
}) {
  const privacyUrl = `${input.appOrigin}${PRIVACY_PAGE}`;
  const registerUrl = `${input.appOrigin}${REGISTER_PAGE}`;
  const subject = "Il tuo contratto d'affitto è stato aggiunto su Roomly";

  const paragraphs: string[] = [
    `Ciao ${input.tenantFirstName},`,
    `${input.ownerName} ha aggiunto su Roomly il contratto d'affitto dell'alloggio in ${input.roomAddress}, valido dal ${input.startDate} al ${input.endDate}. Ti scriviamo perché il contratto contiene alcuni tuoi dati personali.`,
    "Quali dati: nome, cognome, codice fiscale, indirizzo email e i dati del contratto (date, canone, documenti caricati dal proprietario).",
    "Perché li trattiamo: per permettere al proprietario di gestire il contratto e i pagamenti su Roomly.",
    `Per quanto tempo: fino a ${RETENTION_TEXT_YEARS} anni dopo la fine del contratto, poi i documenti vengono cancellati.`,
    "I tuoi diritti: puoi chiedere di accedere ai tuoi dati, correggerli, cancellarli, limitarne l'uso od opporti, e puoi presentare reclamo al Garante per la protezione dei dati personali.",
    `Trovi l'informativa completa qui: ${privacyUrl}. Se qualche dato non è corretto, rispondi a questa email.`,
  ];
  if (input.management) {
    paragraphs.push(
      `Il proprietario ha scelto la Gestione Roomly: potrai pagare l'affitto online su Roomly. Crea il tuo account con questo stesso indirizzo email e conferma l'email: troverai il contratto nella sezione Contratti. ${registerUrl}`,
    );
  }
  paragraphs.push("Il team di Roomly");

  const text = paragraphs.join("\n\n");
  const html = `<!DOCTYPE html><html lang="it"><body style="font-family:'Nunito Sans',Arial,sans-serif;color:#2c2c2a;background:#f1efe8;padding:24px">${paragraphs
    .map((paragraph) => `<p style="margin:0 0 16px;line-height:1.6">${escapeHtml(paragraph)}</p>`)
    .join("")}</body></html>`;
  return { subject, text, html };
}
