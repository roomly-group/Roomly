import { supabaseAdmin } from "./supabase-admin.js";
import { errorForLog, logger } from "./logger.js";

// Saving chat messages, shared by the chat routes and the Roomly flow (visits,
// contracts, payments) that writes short "system" lines into the chat.

/** System lines written by the contract steps (Italian, like the other system messages). */
export const CONTRACT_SYSTEM_MESSAGES = {
  prepared: "Contratto preparato da Roomly",
  toSign: "Contratto pronto da firmare",
  signed: "Contratto firmato",
  signedAwaitingAttestation: "Contratto firmato: Roomly richiede l'attestazione di rispondenza, poi lo registra",
  registered: "Contratto registrato all'Agenzia delle Entrate da Roomly",
  paid: "Quota d'ingresso e primo mese pagati: il primo mese resta protetto da Roomly fino all'ingresso",
  movedIn: "Ingresso in stanza confermato",
} as const;

export type MessageRow = {
  id: number;
  conversazione_id: number;
  mittente_id: string | null;
  testo: string;
  created_at: string;
  letto?: boolean;
  tipo: string;
};

/**
 * Saves a message and bumps the conversation's updated_at (inbox order).
 * `senderId` null = written by Roomly (counts as unread for nobody).
 */
export async function insertMessage(
  conversationId: number,
  senderId: string | null,
  body: string,
  tipo: "testo" | "sistema" = "testo",
) {
  const { data, error } = await supabaseAdmin
    .from("messaggi")
    .insert({ conversazione_id: conversationId, mittente_id: senderId, testo: body, tipo })
    .select("id, conversazione_id, mittente_id, testo, created_at, tipo")
    .single();
  if (error) throw error;
  const message = data as MessageRow;

  const { error: updateError } = await supabaseAdmin
    .from("conversazioni")
    .update({ updated_at: message.created_at })
    .eq("id", conversationId);
  if (updateError) logger.error({ error: errorForLog(updateError) }, "Failed to bump conversation updated_at");

  return message;
}

/** A system line in the chat. Informative only: a failure is logged, never thrown. */
export async function postSystemMessage(conversationId: number, senderId: string | null, text: string) {
  try {
    await insertMessage(conversationId, senderId, text, "sistema");
  } catch (error) {
    logger.error({ error: errorForLog(error) }, "Failed to insert system message");
  }
}
