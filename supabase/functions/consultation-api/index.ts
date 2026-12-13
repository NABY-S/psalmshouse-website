const env = (key: string) => Deno.env.get(key) || "";
const supabaseUrl = env("SUPABASE_URL").replace(/\/$/, "");
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
const publicKey = env("PUBLIC_API_KEY") || env("SUPABASE_ANON_KEY");
function parseOrigin(value: string) {
  const candidate = value.trim().replace(/\/$/, "");
  if (!candidate || candidate === "null" || candidate.includes("*")) {
    throw new Error("ALLOWED_ORIGINS must contain exact HTTP or HTTPS origins only.");
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("ALLOWED_ORIGINS must contain exact HTTP or HTTPS origins only.");
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.origin !== candidate ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error("ALLOWED_ORIGINS must contain exact HTTP or HTTPS origins only.");
  }
  return parsed.origin;
}
const allowedOrigins = new Set([
  "https://www.psalmshouse.com",
  "https://psalmshouse.com",
  "https://naby-s.github.io",
  "http://localhost:8780",
  "http://127.0.0.1:8780",
  ...env("ALLOWED_ORIGINS").split(",").filter((origin) => origin.trim()),
  env("ALLOWED_ORIGIN"),
].filter((origin) => origin.trim()).map(parseOrigin));
class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const headersFor = (origin: string) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Max-Age": "600",
  "Vary": "Origin",
});
const json = (body: unknown, status = 200, initHeaders: HeadersInit = {}) => {
  const headers = new Headers(initHeaders);
  headers.set("Content-Type", "application/json");
  return new Response(JSON.stringify(body), { status, headers });
};

if (!supabaseUrl || !serviceKey || !publicKey) {
  throw new Error("Consultation function secrets are incomplete.");
}

async function database(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("apikey", serviceKey);
  headers.set("Authorization", `Bearer ${serviceKey}`);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  const response = await fetch(`${supabaseUrl}/rest/v1/${path}`, { ...init, headers });
  const text = await response.text();
  let result: any = null;
  try { result = text ? JSON.parse(text) : null; } catch { result = text; }
  if (!response.ok) {
    const message = typeof result?.message === "string" ? result.message : "Database request failed.";
    throw new Error(message);
  }
  return result;
}

async function rpc(name: string, args: Record<string, unknown>) {
  return database(`rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
}

async function readJsonObject(request: Request): Promise<Record<string, any>> {
  if ((request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ApiError(415, "Send the booking request as JSON.");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > 16 * 1024) {
    throw new ApiError(413, "The booking request is too large.");
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, "The booking request is not valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(400, "The booking request must be a JSON object.");
  }
  return body as Record<string, any>;
}

function isIsoDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function escapeHtml(value: unknown) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]!);
}

function dateLabel(iso: string, timezone = "Africa/Accra") {
  return new Intl.DateTimeFormat("en-GH", {
    dateStyle: "full", timeStyle: "short", timeZone: timezone,
  }).format(new Date(iso));
}

function createCancellationToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashCancellationToken(token: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function cancellationPageUrl(origin: string, token: string) {
  const path = origin === "https://naby-s.github.io"
    ? "/psalmshouse-website/cancel-consultation.html"
    : "/cancel-consultation.html";
  const url = new URL(path, origin);
  url.hash = token;
  return url.toString();
}

async function sendEmail(to: string, subject: string, heading: string, body: string) {
  const key = env("RESEND_API_KEY") || env("RESEND_KEY");
  const from = env("EMAIL_FROM");
  if (!key || !from) throw new Error("Email is not configured. Set RESEND_API_KEY and EMAIL_FROM in Supabase.");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      html: `<div style="background:#f2f4ff;padding:32px 12px;font-family:Arial,sans-serif;color:#10103a"><div style="max-width:620px;margin:auto;background:#fff;border-radius:18px;overflow:hidden"><div style="padding:24px 30px;background:#1800ac"><img src="https://www.psalmshouse.com/assets/img/logo.webp" alt="PsalmsHouse Consultancy" width="210" style="display:block;width:210px;height:auto"></div><div style="padding:30px"><p style="margin:0 0 8px;color:#4a4e7c;font-size:12px;letter-spacing:1.5px;text-transform:uppercase">PsalmsHouse Consultancy</p><h1 style="font-size:25px;margin:0 0 18px">${escapeHtml(heading)}</h1><div style="font-size:16px;line-height:1.65">${body}</div><p style="margin:26px 0 0;color:#4a4e7c">Professional insight. Practical impact.</p></div><div style="padding:16px 30px;background:#f2f4ff;color:#4a4e7c;font-size:12px">Cantonments, Accra · <a href="https://www.psalmshouse.com" style="color:#1800ac">psalmshouse.com</a></div></div></div>`,
    }),
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error("Consultation email delivery failed:", response.status, detail);
    throw new Error("The booking was saved, but an email notification could not be sent.");
  }
}

async function notifyAdmin(booking: any, subject: string, heading: string, timezone: string, intro = "A consultation booking requires your attention.") {
  const settings = await database("consultation_settings?singleton=eq.true&select=administrator_email");
  const address = settings?.[0]?.administrator_email || env("CONSULTATION_ADMIN_EMAIL");
  if (!address) throw new Error("Set the consultation administrator email in booking settings.");
  const when = dateLabel(booking.starts_at, timezone);
  await sendEmail(
    address,
    subject,
    heading,
    `<p>${escapeHtml(intro)}</p><p><b>${escapeHtml(booking.full_name)}</b><br>${escapeHtml(booking.email)} · ${escapeHtml(booking.phone)}</p><p><b>When:</b> ${escapeHtml(when)}<br><b>Topic:</b> ${escapeHtml(booking.topic)}</p><p>${escapeHtml(booking.description)}</p><p><a href="https://www.psalmshouse.com/admin/" style="display:inline-block;background:#1800ac;color:#fff;text-decoration:none;padding:12px 20px;border-radius:24px">Open admin dashboard</a></p>`,
  );
}

async function notifyClient(booking: any, subject: string, heading: string, intro: string, timezone: string, includeMeeting = true) {
  const typeName = booking.consultation_types?.name || booking.consultation_type_name || "Consultation";
  const when = dateLabel(booking.starts_at, timezone);
  const meeting = includeMeeting && booking.meeting_url
    ? `<p><b>Google Meet:</b> <a href="${escapeHtml(booking.meeting_url)}" style="color:#1800ac">${escapeHtml(booking.meeting_url)}</a></p>`
    : "";
  await sendEmail(
    booking.email,
    subject,
    heading,
    `<p>Hello ${escapeHtml(booking.full_name)},</p><p>${intro}</p><p><b>Consultation:</b> ${escapeHtml(typeName)}<br><b>When:</b> ${escapeHtml(when)} (${escapeHtml(timezone)})<br><b>Topic:</b> ${escapeHtml(booking.topic)}</p>${meeting}<p>If you need to make a change, reply to this email or contact <a href="mailto:info@psalmshouse.com">info@psalmshouse.com</a>.</p>`,
  );
}

async function cancelClientBooking(tokenValue: unknown) {
  const unavailable = "This cancellation link is invalid, expired, or no longer available.";
  if (typeof tokenValue !== "string" || !/^[0-9a-f]{64}$/.test(tokenValue)) {
    throw new ApiError(410, unavailable);
  }

  const tokenHash = await hashCancellationToken(tokenValue);
  const cancelledRows = await rpc("cancel_consultation_booking", { p_token_hash: tokenHash });
  const booking = cancelledRows?.[0];
  if (!booking?.booking_id) throw new ApiError(410, unavailable);

  const warnings: string[] = [];
  let timezone = "Africa/Accra";
  try {
    const settings = (await database("consultation_settings?singleton=eq.true&select=timezone"))?.[0] || {};
    timezone = settings.timezone || timezone;
  } catch (error) {
    console.error("Could not load the consultation timezone for cancellation emails:", error);
  }
  try {
    const type = (await database(`consultation_types?id=eq.${encodeURIComponent(booking.consultation_type_id)}&select=name`))?.[0];
    booking.consultation_type_name = type?.name || "Consultation";
  } catch (error) {
    console.error("Could not load the consultation type for cancellation emails:", error);
  }

  try {
    await notifyClient(
      booking,
      "Consultation cancelled",
      "Your consultation has been cancelled",
      "Your consultation request has been cancelled using the self-service link.",
      timezone,
      false,
    );
  } catch (error) {
    console.error("Client cancellation confirmation email failed:", error);
    warnings.push("Your consultation was cancelled, but a confirmation email could not be sent.");
  }

  try {
    await notifyAdmin(
      booking,
      "Client cancelled consultation",
      "Client cancelled consultation",
      timezone,
      "A client cancelled their consultation using the self-service link.",
    );
  } catch (error) {
    console.error("Administrator client-cancellation notification failed:", error);
    warnings.push("Your consultation was cancelled, but our team could not be notified by email.");
  }

  return { cancelled: true, warnings };
}

async function googleAccessToken() {
  const clientId = env("GOOGLE_CLIENT_ID");
  const clientSecret = env("GOOGLE_CLIENT_SECRET");
  const refreshToken = env("GOOGLE_REFRESH_TOKEN");
  if (!clientId && !clientSecret && !refreshToken) return null;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("Google Calendar is only partially configured. Set all three Google OAuth secrets or remove them to use manual links.");
  }
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const result = await response.json();
  if (!response.ok || !result.access_token) {
    console.error("Google OAuth token refresh failed:", response.status, result.error || "Unknown error");
    throw new Error("Google Calendar authentication failed. Check the configured OAuth secrets.");
  }
  return result.access_token as string;
}

function calendarId() {
  return encodeURIComponent(env("GOOGLE_CALENDAR_ID") || "primary");
}

async function calendarRequest(method: string, eventId: string | null, booking: any, typeName: string) {
  const token = await googleAccessToken();
  if (!token) return null;
  const base = `https://www.googleapis.com/calendar/v3/calendars/${calendarId()}/events`;
  const url = eventId
    ? `${base}/${encodeURIComponent(eventId)}?conferenceDataVersion=1&sendUpdates=all`
    : `${base}?conferenceDataVersion=1&sendUpdates=all`;
  const payload: Record<string, unknown> = {
    summary: `${typeName}: ${booking.full_name}`,
    description: `Topic: ${booking.topic}\nOrganization: ${booking.organization || "Not provided"}\n\n${booking.description}`,
    start: { dateTime: booking.starts_at, timeZone: "Africa/Accra" },
    end: { dateTime: booking.ends_at, timeZone: "Africa/Accra" },
    attendees: [{ email: booking.email }],
  };
  if (!eventId) {
    payload.conferenceData = {
      createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } },
    };
  }
  let response = await fetch(url, {
    method: eventId ? "PATCH" : "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  let result = await response.json();
  if (!response.ok) {
    console.error("Google Calendar event operation failed:", response.status, result.error?.message || "Unknown error");
    throw new Error("Google Calendar could not create or update the appointment.");
  }
  for (let attempt = 0; !result.hangoutLink && !result.conferenceData?.entryPoints?.some((entry: any) => entry.entryPointType === "video") && result.id && attempt < 4; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    response = await fetch(`${base}/${encodeURIComponent(result.id)}?conferenceDataVersion=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    result = await response.json();
    if (!response.ok) {
      console.error("Google Meet link lookup failed:", response.status, result.error?.message || "Unknown error");
      throw new Error("The Calendar event was created, but its Meet link could not be retrieved.");
    }
  }
  return {
    id: result.id as string,
    meetUrl: (result.hangoutLink || result.conferenceData?.entryPoints?.find((entry: any) => entry.entryPointType === "video")?.uri || "") as string,
  };
}

async function cancelCalendarEvent(eventId: string | null) {
  if (!eventId) return;
  const token = await googleAccessToken();
  if (!token) return;
  const response = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/${calendarId()}/events/${encodeURIComponent(eventId)}?sendUpdates=all`,
    { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
  );
  if (!response.ok && response.status !== 404 && response.status !== 410) {
    const detail = await response.text();
    console.error("Google Calendar cancellation failed:", response.status, detail);
    throw new Error("The booking was updated, but its Google Calendar event could not be cancelled.");
  }
}

async function authenticatedManager(request: Request) {
  const authorization = request.headers.get("authorization") || "";
  const token = authorization.replace(/^Bearer\s+/i, "");
  if (!token) throw new ApiError(401, "Sign in to manage consultation bookings.");
  const identity = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: publicKey, Authorization: `Bearer ${token}` },
  });
  if (!identity.ok) throw new ApiError(401, "Your administrator session has expired. Sign in again.");
  const user = await identity.json();
  const profiles = await database(`users?authentication_id=eq.${encodeURIComponent(user.id)}&active=eq.true&select=id,role,full_name,email`);
  const profile = profiles?.[0];
  if (!profile || !["super_admin", "event_admin"].includes(profile.role)) {
    throw new ApiError(403, "You do not have permission to manage consultation bookings.");
  }
  return profile;
}

function requireText(value: unknown, label: string, max: number, min = 1) {
  if (typeof value !== "string" || value.trim().length < min || value.trim().length > max) {
    throw new ApiError(400, `${label} must be between ${min} and ${max} characters.`);
  }
  return value.trim();
}

async function publicRequest(request: Request, url: URL) {
  if (request.method === "GET") {
    const resource = url.searchParams.get("resource");
    if (resource === "types") {
      return await database("consultation_types?active=eq.true&select=id,name,description,duration_minutes&order=sort_order.asc");
    }
    if (resource === "settings") {
      const rows = await database("consultation_settings?singleton=eq.true&select=timezone,booking_notice_hours,booking_window_days");
      return rows?.[0] || {};
    }
    if (resource === "calendar") {
      const typeId = url.searchParams.get("type_id") || "";
      const month = url.searchParams.get("month") || "";
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(typeId) || !isIsoDate(month) || !month.endsWith("-01")) {
        throw new ApiError(400, "Choose a consultation type and valid month.");
      }
      return await rpc("get_consultation_calendar", { p_type_id: typeId, p_month: month });
    }
    if (resource === "slots") {
      const typeId = url.searchParams.get("type_id") || "";
      const date = url.searchParams.get("date") || "";
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(typeId) || !isIsoDate(date)) {
        throw new ApiError(400, "Choose a consultation type and valid date.");
      }
      return await rpc("get_consultation_slots", { p_type_id: typeId, p_date: date, p_ignore_booking: null });
    }
    throw new Error("Unknown consultation resource.");
  }
  if (request.method !== "POST") throw new ApiError(405, "Method not allowed.");
  const body = await readJsonObject(request);
  if (body.action === "cancel_by_token") return await cancelClientBooking(body.token);
  if (typeof body.website === "string" && body.website.trim()) return { accepted: true };
  const forwardedAddresses = request.headers.get("x-forwarded-for")?.split(",").map((value) => value.trim()).filter(Boolean) || [];
  const address = request.headers.get("cf-connecting-ip")?.trim()
    || forwardedAddresses[forwardedAddresses.length - 1]
    || request.headers.get("x-real-ip")?.trim();
  if (!address) throw new ApiError(503, "Booking is temporarily unavailable. Please try again shortly.");
  const hmacKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(serviceKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(address)));
  const clientHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const allowed = await rpc("check_consultation_rate_limit", { p_client_hash: clientHash });
  if (!allowed) throw new ApiError(429, "Too many booking attempts. Please wait a few minutes and try again.");
  if (typeof body.starts_at !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/.test(body.starts_at) || !isIsoDate(body.starts_at.slice(0, 10))) {
    throw new ApiError(400, "Choose an available appointment time.");
  }
  const startsAt = new Date(body.starts_at);
  if (!Number.isFinite(startsAt.getTime())) throw new ApiError(400, "Choose an available appointment time.");
  const cancellationToken = createCancellationToken();
  const cancellationTokenHash = await hashCancellationToken(cancellationToken);
  const cancellationUrl = cancellationPageUrl(request.headers.get("origin") || "", cancellationToken);
  const saved = await rpc("create_consultation_booking_with_cancellation", {
    p_consultation_type_id: body.consultation_type_id,
    p_full_name: requireText(body.full_name, "Full name", 160, 2),
    p_email: requireText(body.email, "Email", 254, 5).toLowerCase(),
    p_phone: requireText(body.phone, "Phone number", 40, 3),
    p_organization: typeof body.organization === "string" ? body.organization.trim().slice(0, 160) : "",
    p_topic: requireText(body.topic, "Consultation topic", 160, 2),
    p_description: requireText(body.description, "Brief description", 3000, 10),
    p_starts_at: startsAt.toISOString(),
    p_cancellation_token_hash: cancellationTokenHash,
  });
  const settings = (await database("consultation_settings?singleton=eq.true&select=timezone,administrator_email"))?.[0] || {};
  const type = (await database(`consultation_types?id=eq.${encodeURIComponent(saved.consultation_type_id)}&select=name`))?.[0];
  const booking = { ...saved, consultation_type_name: type?.name || "Consultation" };
  const warnings: string[] = [];
  let cancellationUrlForFallback: string | undefined;
  const cancellationLink = cancellationUrl
    ? `<p>If your plans change, cancel before the consultation starts using this secure link:</p><p><a href="${escapeHtml(cancellationUrl)}" style="display:inline-block;background:#1800ac;color:#fff;text-decoration:none;padding:12px 20px;border-radius:24px">Cancel My Consultation</a></p>`
    : `<p>If you need to cancel, reply to this email or contact <a href="mailto:info@psalmshouse.com">info@psalmshouse.com</a>.</p>`;
  try {
    const when = dateLabel(booking.starts_at, settings.timezone || "Africa/Accra");
    await sendEmail(
      booking.email,
      "We received your consultation request",
      "Your request is with our team",
      `<p>Hello ${escapeHtml(booking.full_name)},</p><p>Thank you for requesting a consultation with PsalmsHouse. Your request is <b>pending review</b>; we will email you once it is approved.</p><p><b>Consultation:</b> ${escapeHtml(type?.name || "Consultation")}<br><b>Preferred time:</b> ${escapeHtml(when)} (${escapeHtml(settings.timezone || "Africa/Accra")})<br><b>Topic:</b> ${escapeHtml(booking.topic)}</p>${cancellationLink}`,
    );
  } catch (error) {
    console.error("Client booking acknowledgement failed:", error);
    warnings.push("Your request is saved, but its acknowledgement email could not be sent.");
    cancellationUrlForFallback = cancellationUrl;
  }
  try {
    await notifyAdmin(booking, "New consultation request", "New consultation request", settings.timezone || "Africa/Accra");
  } catch (error) {
    console.error("Administrator booking notification failed:", error);
    warnings.push("Our team was not notified by email; the request is saved in the admin dashboard.");
  }
  return {
    booking_id: saved.id,
    status: saved.status,
    warnings,
    ...(cancellationUrlForFallback ? { cancellation_url: cancellationUrlForFallback } : {}),
  };
}

async function adminRequest(request: Request, url: URL) {
  const actor = await authenticatedManager(request);
  const bookingSelect = "id,consultation_type_id,full_name,email,phone,organization,topic,description,starts_at,ends_at,duration_minutes,buffer_minutes,blocked_range,status,admin_notes,meeting_url,google_calendar_event_id,created_by,notification_error,created_at,updated_at,consultation_types(name,duration_minutes)";
  if (request.method === "GET") {
    const resource = url.searchParams.get("resource") || "bookings";
    if (resource === "bookings") {
      const query = new URLSearchParams({
        select: bookingSelect,
        order: "starts_at.desc",
        limit: "500",
      });
      const status = url.searchParams.get("status");
      const date = url.searchParams.get("date");
      if (status && ["pending", "confirmed", "rescheduled", "cancelled", "completed", "rejected"].includes(status)) query.set("status", `eq.${status}`);
      if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
        query.set("starts_at", `gte.${date}T00:00:00+00:00`);
      }
      return await database(`consultation_bookings?${query}`);
    }
    if (resource === "types") return await database("consultation_types?select=*&order=sort_order.asc");
    if (resource === "availability") return await database("consultation_availability?select=*&order=day_of_week.asc,specific_date.asc,start_time.asc");
    if (resource === "settings") return (await database("consultation_settings?singleton=eq.true&select=*"))?.[0] || {};
    throw new Error("Unknown admin resource.");
  }
  if (request.method !== "POST") throw new ApiError(405, "Method not allowed.");
  const body = await readJsonObject(request);
  const action = body.action;
  if (action === "save_type") {
    const existing = body.id
      ? (await database(`consultation_types?id=eq.${encodeURIComponent(body.id)}&select=sort_order`))?.[0]
      : null;
    const row = {
      name: requireText(body.name, "Consultation name", 100, 3),
      description: requireText(body.description || "", "Description", 500, 0),
      duration_minutes: Number(body.duration_minutes),
      sort_order: Math.max(0, Math.min(1000, Number(body.sort_order ?? existing?.sort_order ?? 0) || 0)),
      active: body.active !== false,
    };
    if (![15, 30, 45, 60, 90, 120, 180, 240].includes(row.duration_minutes)) throw new Error("Choose a supported consultation duration.");
    if (body.id) {
      await database(`consultation_types?id=eq.${encodeURIComponent(body.id)}`, { method: "PATCH", body: JSON.stringify(row), headers: { Prefer: "return=representation" } });
    } else {
      await database("consultation_types", { method: "POST", body: JSON.stringify(row), headers: { Prefer: "return=representation" } });
    }
    return { saved: true };
  }
  if (action === "disable_type") {
    await database(`consultation_types?id=eq.${encodeURIComponent(body.id)}`, { method: "PATCH", body: JSON.stringify({ active: false }) });
    return { saved: true };
  }
  if (action === "add_availability") {
    const row: Record<string, unknown> = {
      is_available: body.is_available !== false,
      day_of_week: body.specific_date ? null : Number(body.day_of_week),
      specific_date: body.specific_date || null,
    };
    if (row.is_available) {
      row.start_time = requireText(body.start_time, "Start time", 5, 5);
      row.end_time = requireText(body.end_time, "End time", 5, 5);
      if (!/^\d{2}:\d{2}$/.test(row.start_time) || !/^\d{2}:\d{2}$/.test(row.end_time) || row.start_time >= row.end_time) throw new Error("Enter a valid start and end time.");
    } else {
      row.start_time = null;
      row.end_time = null;
    }
    if (row.specific_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(row.specific_date))) throw new Error("Choose a valid date.");
    if (row.day_of_week !== null && (!Number.isInteger(row.day_of_week) || Number(row.day_of_week) < 0 || Number(row.day_of_week) > 6)) throw new Error("Choose a valid weekday.");
    await database("consultation_availability", { method: "POST", body: JSON.stringify(row) });
    return { saved: true };
  }
  if (action === "delete_availability") {
    await database(`consultation_availability?id=eq.${encodeURIComponent(body.id)}`, { method: "DELETE" });
    return { saved: true };
  }
  if (action === "save_settings") {
    const notice = Number(body.booking_notice_hours);
    const windowDays = Number(body.booking_window_days);
    const buffer = Number(body.buffer_minutes);
    if (!Number.isInteger(notice) || notice < 0 || notice > 720) throw new Error("Notice must be between 0 and 720 hours.");
    if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 365) throw new Error("Booking window must be between 1 and 365 days.");
    if (!Number.isInteger(buffer) || buffer < 0 || buffer > 240) throw new Error("Buffer must be between 0 and 240 minutes.");
    const email = requireText(body.administrator_email, "Administrator email", 254, 5);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid administrator email.");
    await database("consultation_settings?singleton=eq.true", {
      method: "PATCH",
      body: JSON.stringify({ booking_notice_hours: notice, booking_window_days: windowDays, buffer_minutes: buffer, administrator_email: email }),
    });
    return { saved: true };
  }
  if (action === "delete_booking") {
    const bookingId = requireText(body.booking_id, "Booking", 36, 36);
    const deleted = await database(
      `consultation_bookings?id=eq.${encodeURIComponent(bookingId)}&status=in.(cancelled,completed)&select=id`,
      { method: "DELETE", headers: { Prefer: "return=representation" } },
    );
    if (!deleted?.length) throw new ApiError(409, "This booking no longer exists or is not cancelled or completed.");
    return { deleted: true };
  }

  const bookingId = requireText(body.booking_id, "Booking", 36, 36);
  const currentRows = await database(`consultation_bookings?id=eq.${encodeURIComponent(bookingId)}&select=${bookingSelect}`);
  const current = currentRows?.[0];
  if (!current) throw new Error("Booking not found.");
  const typeName = current.consultation_types?.name || "Consultation";
  const settings = (await database("consultation_settings?singleton=eq.true&select=timezone"))?.[0] || {};
  const timezone = settings.timezone || "Africa/Accra";
  let updated: any;
  let clientMessage: [string, string, string] | null = null;
  let calendarWarning = "";

  if (action === "approve") {
    if (!["pending", "rescheduled"].includes(current.status)) throw new Error("Only pending requests can be approved.");
    let calendar: { id: string; meetUrl: string } | null = null;
    try { calendar = await calendarRequest("POST", null, current, typeName); } catch (error) { calendarWarning = error instanceof Error ? error.message : "Calendar setup failed."; }
    if (calendar?.id && !calendar.meetUrl) calendarWarning = "The Calendar event was created, but Google Meet has not provided a link yet. Add the link from the admin dashboard.";
    updated = (await database(`consultation_bookings?id=eq.${encodeURIComponent(bookingId)}`, {
      method: "PATCH",
      body: JSON.stringify({
        status: "confirmed",
        google_calendar_event_id: calendar?.id || current.google_calendar_event_id || null,
        meeting_url: calendar?.meetUrl || current.meeting_url || "",
        notification_error: calendarWarning,
      }),
      headers: { Prefer: "return=representation" },
    }))?.[0];
    clientMessage = ["Consultation confirmed", "Your consultation is confirmed", "Your consultation request has been approved."];
  } else if (action === "reject" || action === "cancel" || action === "complete") {
    const statuses: Record<string, string> = { reject: "rejected", cancel: "cancelled", complete: "completed" };
    if (["cancel", "complete"].includes(action) && !["pending", "confirmed", "rescheduled"].includes(current.status)) throw new Error("This booking can no longer be changed.");
    if (action === "reject" && current.status !== "pending") throw new Error("Only pending requests can be rejected.");
    updated = (await database(`consultation_bookings?id=eq.${encodeURIComponent(bookingId)}`, {
      method: "PATCH", body: JSON.stringify({ status: statuses[action] }), headers: { Prefer: "return=representation" },
    }))?.[0];
    if (action === "cancel") {
      try { await cancelCalendarEvent(current.google_calendar_event_id); } catch (error) { calendarWarning = error instanceof Error ? error.message : "Calendar cancellation failed."; }
      clientMessage = ["Consultation cancelled", "Your consultation has been cancelled", "Your consultation appointment has been cancelled."];
    } else if (action === "reject") {
      clientMessage = ["Consultation request update", "We are unable to confirm this request", "Please contact us if you would like to discuss another time."];
    }
  } else if (action === "reschedule") {
    const newStart = new Date(body.starts_at);
    if (!Number.isFinite(newStart.getTime())) throw new Error("Enter a valid new appointment time.");
    updated = await rpc("reschedule_consultation_booking", { p_booking_id: bookingId, p_starts_at: newStart.toISOString() });
    updated.consultation_types = current.consultation_types;
    if (current.google_calendar_event_id) {
      try {
        const calendar = await calendarRequest("PATCH", current.google_calendar_event_id, updated, typeName);
        if (calendar) updated.meeting_url = calendar.meetUrl || current.meeting_url;
      } catch (error) { calendarWarning = error instanceof Error ? error.message : "Calendar update failed."; }
    }
    const patch: Record<string, unknown> = { status: "rescheduled", notification_error: calendarWarning };
    if (updated.meeting_url) patch.meeting_url = updated.meeting_url;
    await database(`consultation_bookings?id=eq.${encodeURIComponent(bookingId)}`, { method: "PATCH", body: JSON.stringify(patch) });
    clientMessage = ["Consultation rescheduled", "Your consultation has been rescheduled", "The updated appointment time is shown below."];
  } else if (action === "notes") {
    updated = (await database(`consultation_bookings?id=eq.${encodeURIComponent(bookingId)}`, {
      method: "PATCH", body: JSON.stringify({ admin_notes: requireText(body.admin_notes || "", "Administrative notes", 4000, 0) }),
      headers: { Prefer: "return=representation" },
    }))?.[0];
  } else if (action === "meeting") {
    const meeting = requireText(body.meeting_url || "", "Meeting URL", 500, 0);
    if (meeting && !/^https:\/\/[^\s]+$/i.test(meeting)) throw new Error("Meeting links must use HTTPS.");
    updated = (await database(`consultation_bookings?id=eq.${encodeURIComponent(bookingId)}`, {
      method: "PATCH", body: JSON.stringify({ meeting_url: meeting }),
      headers: { Prefer: "return=representation" },
    }))?.[0];
    if (meeting && ["confirmed", "rescheduled"].includes(updated?.status)) {
      clientMessage = ["Meeting details", "Your consultation meeting link", "Your consultation meeting details are ready."];
    }
  } else {
    throw new Error("Unknown booking action.");
  }

  if (updated) delete updated.cancellation_token_hash;
  if (updated && !updated.consultation_types) updated.consultation_types = current.consultation_types;
  const warnings: string[] = [];
  if (calendarWarning) warnings.push(calendarWarning);
  if (clientMessage && updated) {
    try {
      await notifyClient(updated, clientMessage[0], clientMessage[1], clientMessage[2], timezone);
    } catch (error) {
      console.error("Client booking update email failed:", error);
      warnings.push("The booking was updated, but its client notification email could not be sent.");
      await database(`consultation_bookings?id=eq.${encodeURIComponent(bookingId)}`, {
        method: "PATCH", body: JSON.stringify({ notification_error: warnings.join(" ") }),
      });
    }
  }
  if (action === "reschedule" || action === "cancel") {
    try { await notifyAdmin(updated, `Consultation ${action}`, `Consultation ${action}`, timezone); }
    catch (error) { console.error("Administrator booking update email failed:", error); warnings.push("The administrator notification email could not be sent."); }
  }
  return { booking: updated, warnings, actor: actor.role };
}

Deno.serve(async (request: Request) => {
  const origin = (request.headers.get("origin") || "").replace(/\/$/, "");
  if (!origin || !allowedOrigins.has(origin)) return json({ error: "This website is not allowed to use consultation bookings." }, 403);
  const cors = headersFor(origin);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  try {
    if (request.headers.get("apikey") !== publicKey) return json({ error: "Invalid API key." }, 401, cors);
    const url = new URL(request.url);
    const result = url.searchParams.get("admin") === "1"
      ? await adminRequest(request, url)
      : await publicRequest(request, url);
    const responseHeaders = new Headers(cors);
    if (typeof result === "object" && result !== null && "cancellation_url" in result) {
      responseHeaders.set("Cache-Control", "no-store");
    }
    return json(result, 200, responseHeaders);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Request failed.";
    console.error("Consultation API request failed:", message);
    const conflict = /overlap|no longer available|already have an active|not available|exclusion constraint/i.test(message);
    const badRequest = /choose|enter|must be|too many|valid|between|only pending|cannot be|unknown consultation|unknown booking action|no longer available|not available|cannot be changed|only pending/i.test(message);
    const status = error instanceof ApiError ? error.status : conflict ? 409 : badRequest ? 400 : 500;
    return json({ error: message }, status, cors);
  }
});
