import { config, confirmPaystackPayment, json } from "../_shared/registration.ts";
import { reconcileRefundWebhook } from "../_shared/refunds.ts";

async function validSignature(body: string, signature: string, secret: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (signature.length !== expected.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= signature.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

Deno.serve(async (request: Request) => {
  try {
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
    const cfg = config();
    if (!cfg.paystackKey) throw new Error("Paystack is not configured.");
    const body = await request.text();
    const signature = request.headers.get("x-paystack-signature") || "";
    if (!(await validSignature(body, signature, cfg.paystackKey))) {
      return json({ error: "Invalid webhook signature." }, 401);
    }
    const payload = JSON.parse(body);
    if (["refund.pending", "refund.processing", "refund.needs-attention", "refund.processed", "refund.failed"].includes(payload.event)) {
      await reconcileRefundWebhook(payload.data);
      return json({ received: true });
    }
    if (payload.event !== "charge.success" || typeof payload.data?.reference !== "string") {
      return json({ received: true });
    }
    await confirmPaystackPayment(payload.data.reference);
    return json({ received: true });
  } catch {
    console.error("Paystack webhook processing failed.");
    return json({ error: "Webhook processing failed." }, 500);
  }
});
