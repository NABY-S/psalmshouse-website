const env = (key: string) => Deno.env.get(key) || "";
const supabaseUrl = env("SUPABASE_URL").replace(/\/$/, "");
const serviceKey = env("SUPABASE_SERVICE_ROLE_KEY");
const publicKey = env("PUBLIC_API_KEY") || env("SUPABASE_ANON_KEY");
const recipient = "info@psalmshouse.com";
const allowedOrigins = new Set([
  "https://www.psalmshouse.com",
  "https://psalmshouse.com",
  "https://naby-s.github.io",
  "http://localhost:8780",
  "http://127.0.0.1:8780",
]);

type ContactEnquiryState = {
  id: string;
  delivery_status: "pending" | "sent" | "failed";
  submitted_at: string;
};

class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const responseJson = (body: unknown, status: number, origin: string) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  },
});

if (!supabaseUrl || !serviceKey || !publicKey) {
  throw new Error("Contact function secrets are incomplete.");
}

async function database<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("apikey", serviceKey);
  headers.set("Authorization", `Bearer ${serviceKey}`);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  const result = await fetch(`${supabaseUrl}/rest/v1/${path}`, { ...init, headers });
  const text = await result.text();
  let body: unknown = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!result.ok) {
    const message = body && typeof body === "object" && "message" in body && typeof body.message === "string"
      ? body.message
      : "Contact request could not be saved.";
    throw new Error(message);
  }
  return body as T;
}

async function rpc<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
  return database<T>(`rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
}

async function readJsonObject(request: Request) {
  if ((request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ApiError(415, "Send the contact form as JSON.");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > 24 * 1024) {
    throw new ApiError(413, "The contact message is too large.");
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new ApiError(400, "The contact form is not valid JSON."); }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(400, "The contact form must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

function requireText(value: unknown, label: string, max: number, min = 1) {
  const controls = label === "Message" ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (typeof value !== "string" || value.trim().length < min || value.trim().length > max || controls.test(value)) {
    throw new ApiError(400, `${label} must be between ${min} and ${max} characters.`);
  }
  return value.trim();
}

function optionalText(value: unknown, label: string, max: number) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (text.length > max || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new ApiError(400, `${label} must be no more than ${max} characters.`);
  }
  return text;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}

async function rateLimit(request: Request) {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").map((part) => part.trim()).filter(Boolean) || [];
  const address = request.headers.get("cf-connecting-ip")?.trim()
    || forwarded[forwarded.length - 1]
    || request.headers.get("x-real-ip")?.trim();
  if (!address) throw new ApiError(503, "Contact form is temporarily unavailable. Please try again shortly.");
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(serviceKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(address)));
  const clientHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (!await rpc<boolean>("check_contact_submission_rate_limit", { p_client_hash: clientHash })) {
    throw new ApiError(429, "Too many contact submissions. Please wait a few minutes before trying again.");
  }
}

async function submitContact(body: Record<string, unknown>) {
  if (typeof body.website === "string" && body.website.trim()) return { success: "true" };
  if (!isUuid(body.submission_key)) throw new ApiError(400, "Please refresh the page and submit your message again.");

  const firstName = requireText(body.first_name, "First name", 80);
  const lastName = requireText(body.last_name, "Last name", 80);
  const email = requireText(body.email, "Email", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new ApiError(400, "Enter a valid email address.");
  const phone = optionalText(body.phone, "Phone", 40);
  const organization = optionalText(body.organization, "Organization", 160);
  const service = requireText(body.service, "Service", 160);
  const message = requireText(body.message, "Message", 5000);
  const fullName = `${firstName} ${lastName}`;
  const subject = `New website enquiry (${service}) from ${fullName}`;

  const existing = await database<ContactEnquiryState[]>(
    `contact_enquiries?submission_key=eq.${encodeURIComponent(body.submission_key)}&select=id,delivery_status,submitted_at`,
  );
  let enquiry = existing?.[0];
  if (enquiry?.delivery_status === "sent") return { success: "true", enquiry_id: enquiry.id };
  if (enquiry?.delivery_status === "pending" && Date.now() - new Date(enquiry.submitted_at).getTime() < 5 * 60 * 1000) {
    return { success: "true", pending: true, enquiry_id: enquiry.id };
  }

  const fields = {
    submission_key: body.submission_key,
    first_name: firstName,
    last_name: lastName,
    sender_name: fullName,
    email,
    phone,
    organization,
    service,
    subject,
    message,
    delivery_status: "pending",
    submitted_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (enquiry) {
    const updated = await database<ContactEnquiryState[]>(`contact_enquiries?id=eq.${encodeURIComponent(enquiry.id)}`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(fields),
    });
    enquiry = updated?.[0];
  } else {
    try {
      const inserted = await database<ContactEnquiryState[]>("contact_enquiries", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(fields),
      });
      enquiry = inserted?.[0];
    } catch (insertError) {
      const duplicate = await database<ContactEnquiryState[]>(
        `contact_enquiries?submission_key=eq.${encodeURIComponent(body.submission_key)}&select=id,delivery_status,submitted_at`,
      );
      if (!duplicate?.[0]) throw insertError;
      enquiry = duplicate[0];
      if (enquiry.delivery_status === "sent") return { success: "true", enquiry_id: enquiry.id };
      if (enquiry.delivery_status === "pending" && Date.now() - new Date(enquiry.submitted_at).getTime() < 5 * 60 * 1000) {
        return { success: "true", pending: true, enquiry_id: enquiry.id };
      }
      const updated = await database<ContactEnquiryState[]>(`contact_enquiries?id=eq.${encodeURIComponent(enquiry.id)}`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(fields),
      });
      enquiry = updated?.[0];
    }
  }
  if (!enquiry?.id) throw new Error("Contact request could not be saved.");

  const formPayload = {
    name: fullName,
    first_name: firstName,
    last_name: lastName,
    email,
    phone: phone || "Not provided",
    organization: organization || "Not provided",
    service,
    message,
    _subject: subject,
    _template: "table",
    _captcha: "false",
  };

  try {
    const delivery = await fetch(`https://formsubmit.co/ajax/${recipient}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(formPayload),
    });
    const deliveryResult = await delivery.json().catch(() => ({}));
    if (!delivery.ok || String(deliveryResult.success) !== "true") {
      throw new ApiError(502, "Your message could not be delivered. Please try again or email us directly.");
    }
  } catch (error) {
    try {
      await database(`contact_enquiries?id=eq.${encodeURIComponent(enquiry.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ delivery_status: "failed", updated_at: new Date().toISOString() }),
      });
    } catch (updateError) {
      console.error("Could not save failed contact delivery status:", updateError);
    }
    try {
      await rpc("create_admin_system_notification", {
        p_event_key: `contact-delivery:${body.submission_key}`,
        p_title: "Contact form delivery failed",
        p_description: `A website contact message could not be delivered. Submission reference: ${body.submission_key}.`,
        p_target_path: "#/notifications",
      });
    } catch (notificationError) {
      console.error("Could not create a system notification for failed contact delivery:", notificationError);
    }
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "Your message could not be delivered. Please try again or email us directly.");
  }

  await database(`contact_enquiries?id=eq.${encodeURIComponent(enquiry.id)}`, {
    method: "PATCH",
    body: JSON.stringify({ delivery_status: "sent", updated_at: new Date().toISOString() }),
  });
  return { success: "true", enquiry_id: enquiry.id };
}

Deno.serve(async (request: Request) => {
  const origin = (request.headers.get("origin") || "").replace(/\/$/, "");
  if (!origin || !allowedOrigins.has(origin)) return new Response("This website is not allowed to submit contact forms.", { status: 403 });
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Headers": "apikey, content-type",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Max-Age": "600",
        "Vary": "Origin",
      },
    });
  }
  try {
    if (request.headers.get("apikey") !== publicKey) throw new ApiError(401, "Invalid API key.");
    if (request.method !== "POST") throw new ApiError(405, "Method not allowed.");
    const body = await readJsonObject(request);
    if (typeof body.website !== "string" || !body.website.trim()) await rateLimit(request);
    return responseJson(await submitContact(body), 200, origin);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Contact request failed.";
    console.error("Contact API request failed:", message);
    const status = error instanceof ApiError ? error.status : 500;
    const publicMessage = error instanceof ApiError
      ? error.message
      : "Contact form is temporarily unavailable. Please try again or email us directly.";
    return responseJson({ error: publicMessage }, status, origin);
  }
});
