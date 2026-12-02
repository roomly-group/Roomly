import crypto from "node:crypto";

// Stripe Connect through the REST API (no SDK): Roomly is the platform, each
// owner has an Express connected account (utenti.stripe_account_id).
//
//   Signing   entry fee + first month, charged to Roomly ("separate charges and
//             transfers"): the first month stays with Roomly until the move-in,
//             then a transfer sends it to the owner minus €60/€99.
//   Monthly   after the move-in, each rent is a destination charge: it goes to
//             the owner, Roomly keeps the €25 management fee (application fee).
//   Deposit   never through Roomly: the student pays it to the owner.
//
// Everything is off (stripeEnabled() false) until STRIPE_SECRET_KEY is set.

// ===================== CONFIGURATION =====================

const STRIPE_API_BASE = "https://api.stripe.com/v1" as const;
const STRIPE_SECRET_KEY_ENV = "STRIPE_SECRET_KEY" as const;
const STRIPE_WEBHOOK_SECRET_ENV = "STRIPE_WEBHOOK_SECRET" as const;
/** Webhook events older than this are refused (replay protection, seconds). */
const WEBHOOK_TOLERANCE_SECONDS = 300 as const;
const CURRENCY = "eur" as const;
/** Country of every owner's connected account. */
const CONNECTED_ACCOUNT_COUNTRY = "IT" as const;

export class StripeError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

// ===================== HELPERS =====================

export const stripeEnabled = () => Boolean(process.env[STRIPE_SECRET_KEY_ENV]);

/** Euro to cents, rounded (Stripe amounts are integers). */
export const toCents = (euro: number) => Math.round(euro * 100);

/** Flattens { a: { b: 1 }, c: [x] } into Stripe's form keys a[b]=1&c[0]=x. */
export function toForm(value: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof item === "object") toForm(item as Record<string, unknown>, name, out);
    else out.append(name, String(item));
  }
  return out;
}

async function stripeRequest<T>(method: "GET" | "POST", path: string, body?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const key = process.env[STRIPE_SECRET_KEY_ENV];
  if (!key) throw new StripeError("Stripe is not configured", 503);
  const response = await fetch(`${STRIPE_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: body ? toForm(body).toString() : undefined,
  });
  const json = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new StripeError(json.error?.message ?? "Stripe request failed", response.status);
  return json;
}

// ===================== CHECKOUT =====================

type LineItem = { name: string; amountEuro: number };

/** A hosted Checkout page; returns its id and URL. */
export async function createCheckoutSession(input: {
  lineItems: LineItem[];
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
  customerEmail?: string | null;
  /** Separate charge: groups the later transfer to the owner. */
  transferGroup?: string;
  /** Destination charge: the money goes to this connected account... */
  destinationAccount?: string;
  /** ...minus this application fee kept by Roomly. */
  applicationFeeEuro?: number;
  idempotencyKey: string;
}) {
  const body: Record<string, unknown> = {
    mode: "payment",
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    customer_email: input.customerEmail ?? undefined,
    metadata: input.metadata,
    line_items: input.lineItems.map((item) => ({
      quantity: 1,
      price_data: { currency: CURRENCY, unit_amount: toCents(item.amountEuro), product_data: { name: item.name } },
    })),
    payment_intent_data: {
      metadata: input.metadata,
      transfer_group: input.transferGroup,
      ...(input.destinationAccount
        ? {
            application_fee_amount: toCents(input.applicationFeeEuro ?? 0),
            transfer_data: { destination: input.destinationAccount },
          }
        : {}),
    },
  };
  return stripeRequest<{ id: string; url: string }>("POST", "/checkout/sessions", body, input.idempotencyKey);
}

/** Sends the held first month to the owner (tied to the original charge). */
export async function transferToOwner(input: {
  amountEuro: number;
  destinationAccount: string;
  paymentIntentId: string;
  transferGroup: string;
  idempotencyKey: string;
}) {
  const intent = await stripeRequest<{ latest_charge: string | null }>("GET", `/payment_intents/${encodeURIComponent(input.paymentIntentId)}`);
  return stripeRequest<{ id: string }>(
    "POST",
    "/transfers",
    {
      amount: toCents(input.amountEuro),
      currency: CURRENCY,
      destination: input.destinationAccount,
      transfer_group: input.transferGroup,
      source_transaction: intent.latest_charge ?? undefined,
    },
    input.idempotencyKey,
  );
}

// ===================== CONNECTED ACCOUNTS =====================

export async function createOwnerAccount(email: string | null, ownerId: string) {
  return stripeRequest<{ id: string }>(
    "POST",
    "/accounts",
    {
      type: "express",
      country: CONNECTED_ACCOUNT_COUNTRY,
      email: email ?? undefined,
      capabilities: { transfers: { requested: true } },
      metadata: { roomly_owner_id: ownerId },
    },
    `account-${ownerId}`,
  );
}

export async function createOnboardingLink(accountId: string, returnUrl: string) {
  return stripeRequest<{ url: string }>("POST", "/account_links", {
    account: accountId,
    refresh_url: returnUrl,
    return_url: returnUrl,
    type: "account_onboarding",
  });
}

// ===================== WEBHOOK =====================

/**
 * Checks the Stripe-Signature header (v1 = HMAC-SHA256 of "<t>.<raw body>")
 * and returns the parsed event, or null when the signature is wrong or old.
 */
export function verifyWebhook(rawBody: Buffer, header: string | undefined, nowSeconds = Math.floor(Date.now() / 1000)) {
  const secret = process.env[STRIPE_WEBHOOK_SECRET_ENV];
  if (!secret || !header) return null;
  const parts = header.split(",").map((part) => part.split("=") as [string, string]);
  const timestamp = Number(parts.find(([key]) => key === "t")?.[1]);
  const signatures = parts.filter(([key]) => key === "v1").map(([, value]) => value);
  if (!Number.isFinite(timestamp) || Math.abs(nowSeconds - timestamp) > WEBHOOK_TOLERANCE_SECONDS) return null;
  const expected = crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody.toString("utf8")}`).digest();
  const valid = signatures.some((signature) => {
    const given = Buffer.from(signature, "hex");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
  if (!valid) return null;
  return JSON.parse(rawBody.toString("utf8")) as { type: string; data: { object: Record<string, unknown> } };
}
