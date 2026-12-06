// ===================== CONFIGURATION =====================

/** API prefix used by the backend mount and frontend request paths. */
export const API_BASE_PATH = "/api" as const;

/** API route suffixes shared by backend route registration and frontend requests. */
export const API_ROUTE_PATHS = {
  HEALTH: "/healthz",
  LISTINGS: "/listings",
  LISTING_BY_ID: "/listings/:id",
  LISTING_RELEASE: "/listings/:id/release",
  CONVERSATIONS: "/conversations",
  CONVERSATION_MESSAGES: "/conversations/:id/messages",
  CONVERSATION_ACCEPT: "/conversations/:id/accept",
  CONVERSATION_REJECT: "/conversations/:id/reject",
  CONVERSATION_CANCEL: "/conversations/:id/cancel",
  CONVERSATION_DELETE: "/conversations/:id",
  CONVERSATION_BLOCK: "/conversations/:id/block",
  REPORTS: "/reports",
  OWNER_DASHBOARD: "/dashboard/owner",
  OWNER_LISTINGS: "/owner/listings",
  OWNER_LISTING_BY_ID: "/owner/listings/:id",
  OWNER_LISTING_PHOTOS: "/owner/listings/:id/photos",
  OWNER_LISTING_PHOTO_BY_ID: "/owner/listings/:id/photos/:photoId",
  OWNER_CONTRACTS: "/owner/contracts",
  OWNER_CONTRACTS_EXPORT: "/owner/contracts/export",
  OWNER_CONTRACT_STATUS: "/owner/contracts/:id/status",
  ME_CONTRACT: "/me/contract",
  ME_ROLE: "/me/role",
  ME: "/me",
  ME_EMAIL: "/me/email",
  ME_EMAIL_CODE: "/me/email/code",
  ME_EXPORT: "/me/export",
  ME_PROFILE: "/me/profile",
  ME_LANGUAGE: "/me/language",
  ME_PREFERENCES: "/me/preferences",
  ME_ONBOARDING: "/me/onboarding",
  ME_PHOTO: "/me/photo",
  ME_INVITE: "/me/invito",
  ME_INVITE_CLAIM: "/me/invito/usa",
  ME_VERIFICATION: "/me/verification",
  ME_VERIFICATION_DOCUMENT: "/me/verification/document/:side",
  ME_VERIFICATION_VIDEO: "/me/verification/video",
  ME_VERIFICATION_SUBMIT: "/me/verification/submit",
  ME_VERIFICATION_TRAINING_CONSENT: "/me/verification/training-consent",
  ADMIN_STATS: "/admin/stats",
  ADMIN_VERIFICATIONS: "/admin/verifications",
  ADMIN_VERIFICATION_DECISION: "/admin/verifications/:id/decision",
  ADMIN_REPORTS: "/admin/reports",
  ADMIN_REPORT_MESSAGES: "/admin/reports/:id/messages",
  ADMIN_REPORT_RESOLVE: "/admin/reports/:id/resolve",
  ADMIN_USER_STATUS: "/admin/users/:id/status",
  ADMIN_LISTING_VISIBILITY: "/admin/listings/:id/visibility",
  WAITLIST_COUNT: "/waitlist/count",
  WAITLIST_ME: "/waitlist/me",
  LOGIN: "/login",
  REFRESH: "/refresh",
  VERIFY: "/verify",
  LOGOUT: "/logout",
  AUTH_CONFIG: "/config",
  REGISTER: "/register",
  OAUTH_GOOGLE: "/oauth/google",
  OAUTH_EXCHANGE: "/oauth/exchange",
  PASSWORD_FORGOT: "/password/forgot",
  PASSWORD_RESET: "/password/reset",
  CSRF: "/csrf",
  UNIVERSITIES: "/universita",
} as const;

/** Language codes accepted by backend profile settings and frontend localization (locale codes). */
export const SUPPORTED_LANGUAGE_CODES = ["en", "it", "es", "fr", "de", "pt"] as const;

/**
 * Values the listing form can save in `stanze.servizi` (text[], no Postgres enum).
 * The other feature groups use the database enums (see `room-features.ts`).
 */
export const LISTING_SERVIZI_OPTIONS = ["bagno_privato", "ascensore"] as const;

/** Values accepted by the public preference enums. */
export const USER_PREFERENCE_OPTIONS = {
  noise: ["silenzioso", "medio", "tollerante"],
  cleanliness: ["molto_ordinato", "abbastanza_ordinato", "tollerante"],
  schedule: ["notturno", "diurno", "flessibile"],
  studyHabits: ["silenzioso", "con_musica", "flessibile"],
} as const;

/** User-owned roommate preferences persisted in `public.preferenze_utenti`. */
export type UserPreferences = {
  budget_max: number | null;
  animali: boolean | null;
  fumatori: boolean | null;
  livello_rumore_preferito: (typeof USER_PREFERENCE_OPTIONS.noise)[number];
  ordine_pulizia: (typeof USER_PREFERENCE_OPTIONS.cleanliness)[number];
  orari_sosta: (typeof USER_PREFERENCE_OPTIONS.schedule)[number];
  abitudini_studio: (typeof USER_PREFERENCE_OPTIONS.studyHabits)[number];
};

/** Matches the defaults on `public.preferenze_utenti` for a new preference row. */
export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  budget_max: null,
  animali: null,
  fumatori: null,
  livello_rumore_preferito: "medio",
  ordine_pulizia: "abbastanza_ordinato",
  orari_sosta: "flessibile",
  abitudini_studio: "flessibile",
};

/** Cookie name read by the frontend CSRF header synchronizer and set by the backend (cookie key). */
export const CSRF_TOKEN_COOKIE_NAME = "csrf-token" as const;

/**
 * Request header that must echo the CSRF cookie on every state-changing /api
 * call (RMY-20). The frontend adds it automatically (frontend/src/lib/csrf-fetch.ts).
 */
export const CSRF_HEADER_NAME = "X-CSRF-Token" as const;

/**
 * Days a student waits before asking the same room again after the owner
 * REJECTED their request (RMY-18). A request the student cancelled can be
 * sent again at once.
 */
export const REQUEST_REJECTION_COOLDOWN_DAYS = 30 as const;

/** `code` of the 409 answer while that wait is running; the body also has `retryAfter` (ISO date). */
export const REQUEST_COOLDOWN_CODE = "request_cooldown" as const;

/**
 * `code` of the 403 answer when an owner account (utenti.owner) tries to
 * request a room: owners publish rooms, they cannot request them.
 */
export const OWNER_REQUEST_CODE = "owner_cannot_request" as const;

/**
 * `code` of a refused POST /api/register (RMY-14). The signup page turns each
 * into a friendly, translated text; Supabase's own wording is never shown.
 */
export const REGISTER_ERROR_CODES = {
  MISSING_FIELDS: "missing_fields",
  CONSENT_REQUIRED: "consent_required",
  CAPTCHA_FAILED: "captcha_failed",
  WEAK_PASSWORD: "weak_password",
  INVALID_EMAIL: "invalid_email",
  TOO_MANY_REQUESTS: "too_many_requests",
  SIGNUP_FAILED: "signup_failed",
} as const;

/** `code` of the 403 answer when the CSRF header is missing or does not match the cookie. */
export const CSRF_INVALID_CODE = "csrf_invalid" as const;

/**
 * Version of the Terms of Service + Privacy Policy a new user accepts at
 * signup (RMY-15), saved in `utenti.termini_versione`. It is the date of the
 * most recent of the two texts (frontend/src/lib/legal-content.ts, `updated`):
 * change it whenever either text changes.
 */
export const SIGNUP_CONSENT_VERSION = "2026-11-14" as const;

/**
 * Password character rules (regex source) checked by the signup page, the
 * reset-password page and POST /api/password/reset: at least 8 characters,
 * with a lowercase and an uppercase letter, a digit and a symbol.
 */
export const PASSWORD_REQUIREMENTS_PATTERN = `^(?=.*[a-z])(?=.*[A-Z])(?=.*\\d)(?=.*[!@#$%^&*()_+=[\\]{};':"\\\\|<>?,./\`~-])[A-Za-z\\d!@#$%^&*()_+=[\\]{};':"\\\\|<>?,./\`~-]{8,}` as const;

/** Longest password Supabase Auth accepts (characters: bcrypt only reads the first 72 bytes). */
export const PASSWORD_MAX_LENGTH = 72 as const;

/** Number of messages returned per message-history page in frontend and backend (messages). */
export const MESSAGES_PAGE_SIZE = 100 as const;

/** Maximum message body length enforced by the backend and message composer (characters). */
export const MESSAGE_MAX_LENGTH_CHARS = 2000 as const;

/** Maximum number of photos accepted per listing by frontend and backend (photos). */
export const ROOM_PHOTO_MAX_COUNT = 10 as const;

/** Maximum room-photo upload size enforced by frontend and backend (bytes). */
export const ROOM_PHOTO_MAX_SIZE_BYTES = 8388608 as const;

/** Maximum profile-photo upload size (bytes). The frontend shrinks photos well below this before uploading. */
export const PROFILE_PHOTO_MAX_SIZE_BYTES = 5242880 as const;

/** Answers saved by the signup onboarding (CHECK constraints in migrations/006_onboarding.sql). */
export const ONBOARDING_OPTIONS = {
  /** "Come ci hai scoperto?" (one or more) → `utenti.fonti_scoperta`, first answer also in `utenti.fonte_scoperta`. */
  sources: ["instagram", "tiktok", "linkedin", "amico", "google", "ai", "facebook", "altro"],
  /** "Per quanto tempo?" → `utenti.durata_permanenza`. */
  stayDurations: ["semestre", "un_anno", "piu_anni", "non_so"],
  /** Monthly budget choices (€) → `preferenze_utenti.budget_max`. */
  budgets: [300, 400, 500, 600, 800, 1000],
} as const;

/** Places a user moves up the waitlist for each invited friend who finishes the onboarding. */
export const WAITLIST_INVITE_BONUS = 5 as const;

/** Query parameter carrying an invite code in links (/register?invito=CODE). */
export const INVITE_QUERY_PARAM = "invito" as const;

/** Minimum age to sign up (years). */
export const MINIMUM_SIGNUP_AGE_YEARS = 18 as const;

/** Maximum length of the short self-introduction (`utenti.bio`, characters). */
export const PROFILE_BIO_MAX_LENGTH_CHARS = 400 as const;

/**
 * Listings returned by one GET /api/listings call (RMY-13). The search page
 * loads the next page while scrolling; a page shorter than this is the last one.
 */
export const LISTINGS_PAGE_SIZE = 100 as const;

/** Query parameter of GET /api/listings with the 0-based page to return (RMY-13). */
export const LISTINGS_PAGE_QUERY_PARAM = "page" as const;
