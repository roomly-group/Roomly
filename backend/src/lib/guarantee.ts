import { supabaseAdmin } from "./supabase-admin.js";
import { GUARANTEE_ENABLED } from "@workspace/api-zod";

// Rent guarantee pre-approval (migration 024): the student's parents upload
// income documents at signup, an admin approves or rejects them. Approved
// students may pick "garanzia" instead of the deposit on rooms that accept it.

/** Private bucket with the income documents: <student id>/<file>. */
export const GUARANTEE_BUCKET = "garanzie" as const;
export const GUARANTEE_TABLE = "garanzie_preapprovazioni" as const;
/** Lifetime of the signed URL an admin uses to open a document (seconds). */
export const GUARANTEE_FILE_URL_TTL_SECONDS = 300 as const;

/** True when the guarantee is live and the student is pre-approved. Throws on a DB error (fails closed for callers that catch). */
export async function guaranteeApproved(studentId: string | null | undefined): Promise<boolean> {
  if (!GUARANTEE_ENABLED || !studentId) return false;
  const { data, error } = await supabaseAdmin
    .from(GUARANTEE_TABLE)
    .select("id")
    .eq("studente_id", studentId)
    .eq("stato", "approvata")
    .limit(1);
  if (error) throw error;
  return (data ?? []).length > 0;
}

/** File signature check: PDF, JPEG or PNG only (the Content-Type alone can lie). */
export function guaranteeFileType(file: Buffer): "application/pdf" | "image/jpeg" | "image/png" | null {
  if (file.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff) return "image/jpeg";
  if (file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  return null;
}
