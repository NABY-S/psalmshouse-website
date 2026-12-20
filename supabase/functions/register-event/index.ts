import {
  assertPublicKey,
  config,
  corsHeaders,
  database,
  json,
  paymentCallbackUrl,
  paystackCurrencies,
  sendRegistrationEmail,
  withinRegistrationRateLimit,
} from "../_shared/registration.ts";

Deno.serve(async (request: Request) => {
  let headers: HeadersInit = {};
  try {
    const cfg = config();
    headers = corsHeaders(request, cfg.origin);
    if (request.method === "OPTIONS") return new Response("ok", { headers });
    if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, headers);
    assertPublicKey(request, cfg.publicKey);
    if (!(await withinRegistrationRateLimit(request))) {
      return json({ error: "Too many registration attempts. Please wait a few minutes and try again." }, 429, headers);
    }

    const input = await request.json();
    const eventId = String(input.event_id || "");
    const name = String(input.name || "").trim();
    const email = String(input.email || "").trim();
    const phone = String(input.phone || "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(eventId)) return json({ error: "Invalid event." }, 400, headers);
    if (!name || name.length > 160) return json({ error: "Enter your name." }, 400, headers);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
      return json({ error: "Enter a valid email address." }, 400, headers);
    }
    if (!phone) return json({ error: "Enter your phone number." }, 400, headers);
    if (phone.length > 40) return json({ error: "Phone number is too long." }, 400, headers);

    const events = await database(`events?id=eq.${encodeURIComponent(eventId)}&select=*`);
    const event = events?.[0];
    if (!event) return json({ error: "This event is no longer available." }, 404, headers);
    const paid = Boolean(event.is_paid && Number(event.registration_fee) > 0);
    if (paid && !paystackCurrencies().includes(String(event.currency))) {
      return json({ error: "This event uses a currency not supported by Paystack. Please contact the organiser." }, 400, headers);
    }
    if (paid && !cfg.paystackKey) return json({ error: "Paystack is not configured yet." }, 503, headers);
    let callbackUrl: string | null = null;
    if (paid) {
      try {
        callbackUrl = paymentCallbackUrl(cfg.origin);
      } catch {
        console.error("Secure payment callback is not configured.");
        return json({ error: "Paid registration is temporarily unavailable. Please contact the organiser." }, 503, headers);
      }
    }
    const reference = paid ? `PH-${crypto.randomUUID()}` : null;
    const result = await database("rpc/create_event_registration", {
      method: "POST",
      body: JSON.stringify({
        p_event_id: eventId,
        p_participant_name: name,
        p_email: email,
        p_phone: phone,
        p_payment_reference: reference,
      }),
    });

    if (!paid) {
      const registration = { participant_name: name, email };
      try {
        await sendRegistrationEmail(registration, event, false);
      } catch (error) {
        console.error("Free-event confirmation email failed:", error);
        const message = error instanceof Error && error.message === "RESEND_DOMAIN_NOT_VERIFIED"
          ? "Your registration is saved, but email confirmations are waiting for psalmshouse.com to be verified in Resend."
          : error instanceof Error
          ? error.message
          : "Your registration is saved, but the confirmation email could not be sent.";
        return json({ registered: true, email_sent: false, message }, 200, headers);
      }
      try {
        await database(`registrations?id=eq.${encodeURIComponent(result.registration_id)}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ confirmation_sent_at: new Date().toISOString() }),
        });
      } catch (error) {
        console.error("Could not record free-event confirmation email delivery:", error);
      }
      return json({ registered: true, email_sent: true, message: "Your registration is confirmed. Check your email for event details." }, 200, headers);
    }

    const paystackResponse = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.paystackKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: email.toLowerCase(),
        amount: result.amount_subunits,
        currency: result.currency,
        reference,
        callback_url: callbackUrl,
        metadata: { registration_id: result.registration_id, event_id: eventId },
      }),
    });
    const payment = await paystackResponse.json();
    if (!paystackResponse.ok || !payment.status || !payment.data?.authorization_url) {
      await database("rpc/record_event_payment_initialization_failure", {
        method: "POST",
        body: JSON.stringify({ p_reference: reference }),
      });
      console.error("Paystack initialization failed:", paystackResponse.status);
      return json({ error: "We could not start the payment. Please try again or contact the organiser." }, 502, headers);
    }
    return json({ registered: true, authorization_url: payment.data.authorization_url }, 200, headers);
  } catch (error) {
    console.error("Event registration failed.");
    const message = error instanceof Error ? error.message : "Registration could not be completed.";
    return json({ error: message }, 400, headers);
  }
});
