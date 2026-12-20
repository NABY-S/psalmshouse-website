const env = (name: string) => Deno.env.get(name) || "";

export function config() {
  const value = {
    url: env("SUPABASE_URL").replace(/\/$/, ""),
    serviceKey: env("SUPABASE_SERVICE_ROLE_KEY"),
    publicKey: env("PUBLIC_API_KEY"),
    origin: env("ALLOWED_ORIGIN").replace(/\/$/, ""),
    paystackKey: env("PAYSTACK_SECRET_KEY"),
    resendKey: env("RESEND_API_KEY") || env("RESEND_KEY"),
    emailFrom: env("EMAIL_FROM"),
  };
  if (!value.url || !value.serviceKey || !value.publicKey || !value.origin) {
    throw new Error("Supabase function secrets are incomplete.");
  }
  return value;
}

function configuredOrigins(allowedOrigin: string) {
  return [
    allowedOrigin,
    "https://naby-s.github.io",
    ...env("ALLOWED_ORIGINS").split(",").filter((value) => value.trim()),
  ].map((value) => {
    const candidate = value.trim().replace(/\/$/, "");
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error("ALLOWED_ORIGINS must contain exact HTTP or HTTPS origins only.");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.origin !== candidate ||
        parsed.username || parsed.password || candidate.includes("*")) {
      throw new Error("ALLOWED_ORIGINS must contain exact HTTP or HTTPS origins only.");
    }
    return parsed.origin;
  });
}

export function corsHeaders(request: Request, allowedOrigin: string) {
  const origin = request.headers.get("origin");
  if (!origin || !configuredOrigins(allowedOrigin).includes(origin)) {
    throw new Error("This website is not allowed to use event registration.");
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

export function paymentCallbackUrl(allowedOrigin: string) {
  const candidate = env("PAYMENT_CALLBACK_ORIGIN").replace(/\/$/, "");
  let origin: URL;
  try {
    origin = new URL(candidate);
  } catch {
    throw new Error("Secure payment callback is not configured.");
  }
  if (origin.protocol !== "https:" || origin.origin !== candidate ||
      origin.username || origin.password || origin.hostname.endsWith(".github.io") ||
      !configuredOrigins(allowedOrigin).includes(origin.origin)) {
    throw new Error("Secure payment callback is not configured.");
  }
  return new URL("/api/payment-callback", origin).toString();
}

export function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json");
  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders,
  });
}

export function assertPublicKey(request: Request, publicKey: string) {
  if (request.headers.get("apikey") !== publicKey) {
    throw new Error("Invalid API key.");
  }
}

export async function database(path: string, init: RequestInit = {}) {
  const cfg = config();
  const headers = new Headers(init.headers);
  headers.set("apikey", cfg.serviceKey);
  headers.set("Authorization", `Bearer ${cfg.serviceKey}`);
  headers.set("Content-Type", "application/json");
  const response = await fetch(`${cfg.url}/rest/v1/${path}`, {
    ...init,
    headers,
  });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) {
    throw new Error(typeof body?.message === "string" ? body.message : "Database request failed.");
  }
  return body;
}

export function paystackCurrencies() {
  return ["GHS", "NGN", "USD", "ZAR", "KES", "XOF", "EGP", "RWF"];
}

export async function withinRegistrationRateLimit(request: Request) {
  const cfg = config();
  const address = request.headers.get("x-forwarded-for")?.split(",")[0].trim()
    || request.headers.get("x-real-ip")?.trim();
  if (!address) {
    console.error("Could not apply registration rate limit: client address is missing.");
    throw new Error("Registration is temporarily unavailable. Please try again shortly.");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(cfg.serviceKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(address)));
  const clientHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return database("rpc/check_event_registration_rate_limit", {
    method: "POST",
    body: JSON.stringify({ p_client_hash: clientHash }),
  });
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]!);
}

export async function sendRegistrationEmail(registration: any, event: any, paid: boolean) {
  const cfg = config();
  if (!cfg.resendKey || !cfg.emailFrom) {
    throw new Error("Registration email is not configured. Set RESEND_API_KEY and EMAIL_FROM in Supabase.");
  }
  const date = new Intl.DateTimeFormat("en-GH", {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: event.timezone || "Africa/Accra",
  }).format(new Date(event.start_datetime));
  const venue = event.event_type === "online"
    ? `Online${event.meeting_platform ? ` · ${event.meeting_platform}` : ""}`
    : event.event_type === "hybrid"
    ? `${event.venue || "Venue to be announced"} · Online`
    : event.venue || "Venue to be announced";
  const safeTitle = escapeHtml(event.title);
  const meetingLink = event.event_type !== "physical" && event.meeting_url
    ? `<p><b>Online meeting:</b> <a href="${escapeHtml(event.meeting_url)}">${escapeHtml(event.meeting_platform || "Join event")}</a></p>`
    : "";
  const paymentText = paid
    ? `<p>Your Paystack payment has been confirmed. Payment: ${escapeHtml(registration.payment_currency || event.currency)} ${(Number(registration.payment_amount) / 100).toFixed(2)}.</p>`
    : "<p>Your place is confirmed. No payment is required.</p>";
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.resendKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: cfg.emailFrom,
      to: [registration.email],
      subject: `Registration confirmed: ${event.title}`,
      html: `<p>Hello ${escapeHtml(registration.participant_name)},</p><p>Your registration for <b>${safeTitle}</b> is confirmed.</p>${paymentText}<p><b>When:</b> ${escapeHtml(date)}<br><b>Where:</b> ${escapeHtml(venue)}</p>${meetingLink}<p>We look forward to seeing you.</p><p>${escapeHtml(event.organiser || "PsalmsHouse Consultancy")}</p>`,
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("Resend email delivery failed:", response.status);
    if (/domain is not verified/i.test(detail)) {
      throw new Error("RESEND_DOMAIN_NOT_VERIFIED");
    }
    throw new Error("Registration was saved, but the confirmation email could not be sent.");
  }
  return true;
}

export async function fetchPaystackTransaction(reference: string, signal?: AbortSignal) {
  const cfg = config();
  if (!cfg.paystackKey) throw new Error("Paystack is not configured. Set PAYSTACK_SECRET_KEY in Supabase.");
  const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${cfg.paystackKey}` },
    signal,
  });
  const verification = await response.json();
  if (!response.ok || !verification.status) {
    throw new Error("Paystack has not confirmed this payment yet.");
  }
  return verification.data;
}

export async function confirmPaystackPayment(reference: string) {
  const cfg = config();
  if (!cfg.paystackKey) throw new Error("Paystack is not configured. Set PAYSTACK_SECRET_KEY in Supabase.");
  const matches = await database(
    `registrations?payment_reference=eq.${encodeURIComponent(reference)}&select=id,event_id,participant_name,email,phone,payment_status,registration_status,payment_amount,payment_currency,confirmation_sent_at`,
  );
  const registration = matches?.[0];
  if (!registration) throw new Error("No registration was found for this payment.");

  const transaction = await fetchPaystackTransaction(reference);
  if (transaction?.status !== "success") {
    throw new Error("Paystack has not confirmed this payment yet.");
  }
  if (
    transaction.reference !== reference ||
    Number(transaction.amount) !== Number(registration.payment_amount) ||
    transaction.currency !== registration.payment_currency ||
    String(transaction.customer?.email || "").toLowerCase() !== registration.email.toLowerCase() ||
    !["test", "live"].includes(transaction.domain) ||
    !["string", "number"].includes(typeof transaction.id) ||
    (typeof transaction.id === "number" && (!Number.isSafeInteger(transaction.id) || transaction.id <= 0)) ||
    !String(transaction.id).trim()
  ) {
    throw new Error("Payment details did not match the event registration.");
  }

  const outcome = await database("rpc/record_verified_event_payment", {
    method: "POST",
    body: JSON.stringify({
      p_reference: reference,
      p_transaction_id: String(transaction.id),
      p_amount: transaction.amount,
      p_currency: transaction.currency,
      p_email: transaction.customer.email,
      p_environment: transaction.domain,
    }),
  });
  if (!outcome.confirmed) {
    return { confirmed: false, status: outcome.status };
  }
  const events = await database(`events?id=eq.${encodeURIComponent(registration.event_id)}&select=*`);
  const event = events?.[0];
  if (!event) throw new Error("The confirmed event is no longer available. Please contact the organiser.");
  if (registration.confirmation_sent_at) {
    return { confirmed: true, email_sent: true, event_title: event.title };
  }
  const claimed = await database("rpc/claim_registration_confirmation", {
    method: "POST",
    body: JSON.stringify({ p_registration_id: registration.id }),
  });
  if (!claimed) {
    return { confirmed: true, email_sent: false, email_pending: true, event_title: event.title };
  }
  try {
    await sendRegistrationEmail(registration, event, true);
  } catch (error) {
    await database(`registrations?id=eq.${encodeURIComponent(registration.id)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ confirmation_claimed_at: null }),
    });
    throw error;
  }
  await database(`registrations?id=eq.${encodeURIComponent(registration.id)}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      confirmation_sent_at: new Date().toISOString(),
      confirmation_claimed_at: null,
    }),
  });
  return { confirmed: true, email_sent: true, event_title: event.title };
}
