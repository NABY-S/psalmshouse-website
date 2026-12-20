import { assertPublicKey, config, corsHeaders, database, json } from "../_shared/registration.ts";
import {
  paymentForRefund,
  reconcileRefund,
  refundForPayment,
  validPaymentId,
  validRefundReference,
} from "../_shared/refunds.ts";

Deno.serve(async (request: Request) => {
  let headers: HeadersInit = {};
  try {
    const cfg = config();
    headers = corsHeaders(request, cfg.origin);
    if (request.method === "OPTIONS") return new Response("ok", { headers });
    if (request.method !== "POST") return json({ message: "Method not allowed." }, 405, headers);
    assertPublicKey(request, cfg.publicKey);
    const authorization = request.headers.get("authorization") || "";
    if (!/^Bearer\s+\S+$/i.test(authorization)) {
      return json({ message: "Sign in as a Super Admin." }, 401, headers);
    }
    const identity = await fetch(`${cfg.url}/auth/v1/user`, {
      headers: { apikey: cfg.publicKey, Authorization: authorization },
    });
    if (identity.status === 401 || identity.status === 403) {
      return json({ message: "Your administrator session has expired." }, 401, headers);
    }
    if (!identity.ok) throw new Error("Authentication service unavailable.");
    const user = await identity.json();
    if (!validPaymentId(user?.id)) return json({ message: "Invalid administrator session." }, 401, headers);
    const profiles = await database(
      `users?authentication_id=eq.${encodeURIComponent(user.id)}&active=eq.true&role=eq.super_admin&select=id`,
    );
    if (!Array.isArray(profiles) || profiles.length !== 1) {
      return json({ message: "Only an active Super Admin can manage refunds." }, 403, headers);
    }

    const body = await request.json();
    if (!validPaymentId(body?.payment_id) || !validRefundReference(body?.reference) ||
      body.reference !== body.reference.toLowerCase() || !["request", "reconcile"].includes(body.action)) {
      return json({ message: "Invalid refund request." }, 400, headers);
    }
    if (body.action === "request" && (!Number.isSafeInteger(body.amount) || body.amount <= 0 ||
      typeof body.reason !== "string" || body.reason.trim().length < 1 || body.reason.trim().length > 1000)) {
      return json({ message: "Enter a valid refund amount and reason." }, 400, headers);
    }
    const payment = await paymentForRefund(body.payment_id);
    if (body.action === "request") {
      await database("rpc/request_event_refund", {
        method: "POST",
        body: JSON.stringify({
          p_payment_id: body.payment_id,
          p_amount: body.amount,
          p_reason: body.reason,
          p_reference: body.reference,
          p_actor_auth_id: user.id,
        }),
      });
    }
    const refund = await refundForPayment(payment.id, body.reference);
    const result = await reconcileRefund(payment, refund, "reconciliation", true);
    return json(result, 200, headers);
  } catch {
    console.error("Refund operation could not be completed.");
    return json({ message: "Refund outcome could not be confirmed or the request was rejected. Check existing refunds before retrying." }, 503, headers);
  }
});
