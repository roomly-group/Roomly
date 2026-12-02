// Self-check of the MVP flow logic (money, rent cap, hidden numbers, Stripe
// webhook signature). Run: npx tsx scripts/check-flow.ts
import "dotenv/config";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  coverageOptionsFor,
  exceedsTerritorialAgreement,
  italianCityName,
  monthlyRentPayment,
  ownerFirstMonthFee,
  signingPayment,
  NAPLES_STUDENT_RENT_MAX_EUR,
  STUDENT_ENTRY_FEE_EUR,
  GUARANTEE_ENABLED,
} from "@workspace/api-zod";
import { hidePhoneNumbers, HIDDEN_PHONE_TEXT } from "../src/lib/contact-masking.js";
import { toForm, verifyWebhook } from "../src/lib/stripe.js";
import { guaranteeFileType } from "../src/lib/guarantee.js";

// Money
assert.equal(ownerFirstMonthFee(400), 60);
assert.equal(ownerFirstMonthFee(401), 99);
const signing = signingPayment(450);
assert.deepEqual(signing, { entryFee: STUDENT_ENTRY_FEE_EUR, firstMonth: 450, total: STUDENT_ENTRY_FEE_EUR + 450, ownerFee: 99, ownerReceives: 351 });
assert.equal(signingPayment(50).ownerReceives, 0, "the fee never exceeds the rent");
assert.deepEqual(monthlyRentPayment(450), { rent: 450, ownerFee: 25, ownerReceives: 425 });

// Rent cap (Napoli territorial agreement)
assert.equal(exceedsTerritorialAgreement(NAPLES_STUDENT_RENT_MAX_EUR, "Napoli"), false);
assert.equal(exceedsTerritorialAgreement(NAPLES_STUDENT_RENT_MAX_EUR + 1, "Naples"), true);
assert.equal(exceedsTerritorialAgreement(900, "Salerno"), false);
assert.equal(italianCityName(" Naples "), "Napoli");
assert.equal(italianCityName("Salerno"), "Salerno");

// Deposit / guarantee
assert.deepEqual(coverageOptionsFor("solo_cauzione", true), ["cauzione"]);
if (!GUARANTEE_ENABLED) assert.deepEqual(coverageOptionsFor("solo_garanzia", true), ["cauzione"], "only the deposit while the guarantee is off");

// Phone numbers hidden before signing, dates and prices untouched
assert.equal(hidePhoneNumbers("chiamami al +39 333 123 4567"), `chiamami al ${HIDDEN_PHONE_TEXT}`);
assert.equal(hidePhoneNumbers("3331234567"), HIDDEN_PHONE_TEXT);
assert.equal(hidePhoneNumbers("dal 01/09/2027, 450 euro"), "dal 01/09/2027, 450 euro");

// Guarantee documents
assert.equal(guaranteeFileType(Buffer.from("%PDF-1.7 ...")), "application/pdf");
assert.equal(guaranteeFileType(Buffer.from("<html>")), null);

// Stripe form encoding and webhook signature
assert.equal(toForm({ a: { b: 1 }, c: [{ d: "x" }], e: undefined }).toString(), "a%5Bb%5D=1&c%5B0%5D%5Bd%5D=x");
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
const body = Buffer.from(JSON.stringify({ type: "checkout.session.completed", data: { object: {} } }));
const t = 1_800_000_000;
const sig = crypto.createHmac("sha256", "whsec_test").update(`${t}.${body.toString()}`).digest("hex");
assert.equal(verifyWebhook(body, `t=${t},v1=${sig}`, t)?.type, "checkout.session.completed");
assert.equal(verifyWebhook(body, `t=${t},v1=${"0".repeat(64)}`, t), null, "wrong signature refused");
assert.equal(verifyWebhook(body, `t=${t},v1=${sig}`, t + 3600), null, "old event refused");

console.log("flow self-check: ok");
