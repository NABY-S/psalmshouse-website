"use strict";

const { createHash, randomBytes } = require("node:crypto");

const FLOW = /^[a-f0-9]{32}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const REFERENCE = /^PH-[0-9a-f-]{36}$/i;
const COOKIE_PREFIX = "__Host-ph_payment_";

function configuration() {
  const url = new URL(process.env.SUPABASE_URL);
  const origin = new URL(process.env.PAYMENT_CALLBACK_ORIGIN);
  if (url.protocol !== "https:" || url.origin !== url.href.replace(/\/$/, "") ||
      origin.protocol !== "https:" || origin.origin !== origin.href.replace(/\/$/, "") ||
      origin.hostname.endsWith(".github.io") ||
      !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.PUBLIC_API_KEY) {
    throw new Error("Payment return configuration is incomplete.");
  }
  return {
    url: url.origin,
    origin: origin.origin,
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    publicKey: process.env.PUBLIC_API_KEY
  };
}

function protect(res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
}

function redirect(res, path) {
  res.statusCode = 303;
  res.setHeader("Location", path);
  res.end();
}

function send(res, status, value) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(value));
}

async function rpc(cfg, name, body) {
  const response = await fetch(cfg.url + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers: {
      apikey: cfg.serviceKey,
      Authorization: "Bearer " + cfg.serviceKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error("Payment return storage is unavailable.");
  return response.json();
}

function hash(token) {
  return createHash("sha256").update(token).digest("hex");
}

function cookie(req, name) {
  const pairs = String(req.headers.cookie || "").split(";");
  const values = pairs.map(part => part.trim()).filter(part => part.startsWith(name + "="));
  return values.length === 1 ? values[0].slice(name.length + 1) : "";
}

async function callback(req, res) {
  protect(res);
  if (req.method !== "GET") return send(res, 405, { error: "Method not allowed." });
  const params = new URL(req.url, "https://callback.invalid").searchParams;
  const references = [...params.getAll("reference"), ...params.getAll("trxref")];
  if (!references.length || references.some(value => value !== references[0]) || !REFERENCE.test(references[0])) {
    return redirect(res, "/payment-return.html?error=missing");
  }
  try {
    const cfg = configuration();
    const flow = randomBytes(16).toString("hex");
    const token = randomBytes(32).toString("base64url");
    const created = await rpc(cfg, "begin_event_payment_return", {
      p_reference: references[0], p_flow_id: flow, p_token_hash: hash(token)
    });
    if (created !== true) return redirect(res, "/payment-return.html?error=missing");
    res.setHeader("Set-Cookie", COOKIE_PREFIX + flow + "=" + token + "; Path=/; Max-Age=900; Secure; HttpOnly; SameSite=Lax");
    return redirect(res, "/payment-return.html?flow=" + flow);
  } catch {
    console.error("Payment return could not be initialized.");
    return redirect(res, "/payment-return.html?error=unavailable");
  }
}

async function verify(req, res) {
  protect(res);
  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed." });
  try {
    const cfg = configuration();
    if (req.headers.origin !== cfg.origin ||
        (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin") ||
        !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) {
      return send(res, 403, { error: "Request not permitted." });
    }
    const flow = req.body && typeof req.body.flow === "string" ? req.body.flow : "";
    if (!FLOW.test(flow)) return send(res, 400, { error: "Payment return is missing." });
    const token = cookie(req, COOKIE_PREFIX + flow);
    if (!TOKEN.test(token)) return send(res, 410, { error: "Payment return expired. Please contact the event organiser." });
    const session = await rpc(cfg, "read_event_payment_return", { p_flow_id: flow, p_token_hash: hash(token) });
    if (!session || !REFERENCE.test(session.reference || "")) {
      return send(res, 410, { error: "Payment return expired. Please contact the event organiser." });
    }
    const response = await fetch(cfg.url + "/functions/v1/verify-payment", {
      method: "POST",
      headers: {
        apikey: cfg.publicKey,
        Authorization: "Bearer " + cfg.publicKey,
        Origin: cfg.origin,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ reference: session.reference }),
      signal: AbortSignal.timeout(20000)
    });
    if (response.status === 409) {
      return send(res, 409, { error: "Your payment needs review. Please contact the event organiser." });
    }
    if (!response.ok) return send(res, 503, { error: "Payment could not be confirmed yet. Please retry." });
    const result = await response.json();
    if (!result || result.confirmed !== true) {
      return send(res, 503, { error: "Payment could not be confirmed yet. Please retry." });
    }
    return send(res, 200, { confirmed: true, email_sent: result.email_sent === true,
      email_pending: result.email_pending === true, event_slug: session.event_slug });
  } catch {
    console.error("Payment return verification is unavailable.");
    return send(res, 503, { error: "Payment could not be confirmed yet. Please retry." });
  }
}

module.exports = { callback, verify };
