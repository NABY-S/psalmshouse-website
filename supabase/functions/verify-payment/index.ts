import {
  assertPublicKey,
  config,
  confirmPaystackPayment,
  corsHeaders,
  json,
} from "../_shared/registration.ts";

Deno.serve(async (request: Request) => {
  let headers: HeadersInit = {};
  try {
    const cfg = config();
    headers = corsHeaders(request, cfg.origin);
    if (request.method === "OPTIONS") return new Response("ok", { headers });
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, headers);
    assertPublicKey(request, cfg.publicKey);
    const body = await request.json();
    const reference = String(body.reference || "");
    if (!/^PH-[0-9a-f-]{36}$/i.test(reference)) return json({ error: "Invalid payment reference." }, 400, headers);
    const result = await confirmPaystackPayment(reference);
    if (!result.confirmed) {
      return json({ error: "Your payment was received but your registration needs review. Please contact the organiser." }, 409, headers);
    }
    return json(result, 200, headers);
  } catch (error) {
    console.error("Payment verification failed.");
    const message = error instanceof Error ? error.message : "Payment could not be verified.";
    return json({ error: message }, 400, headers);
  }
});
