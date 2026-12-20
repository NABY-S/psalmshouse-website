import { config, database, fetchPaystackTransaction } from "./registration.ts";

type Payment = {
  id: string;
  provider_reference: string;
  provider_transaction_id: string | null;
  environment: string;
  currency: string;
  amount: number;
};

type Refund = {
  payment_id: string;
  provider_reference: string;
  amount: number;
  status: string;
};

const referencePattern = /^[A-Za-z0-9_-]{8,64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validRefundReference(value: unknown): value is string {
  return typeof value === "string" && referencePattern.test(value);
}

export function validPaymentId(value: unknown): value is string {
  return typeof value === "string" && uuidPattern.test(value);
}

export async function paymentForRefund(paymentId: string): Promise<Payment> {
  const rows = await database(
    `event_payments?id=eq.${encodeURIComponent(paymentId)}&select=id,provider_reference,provider_transaction_id,environment,currency,amount`,
  );
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("Payment unavailable.");
  const payment: Payment = rows[0];
  const keyEnvironment = /^sk_(test|live)_/.exec(config().paystackKey)?.[1];
  if (!payment.provider_transaction_id || !keyEnvironment || payment.environment !== keyEnvironment ||
    !Number.isSafeInteger(payment.amount) || payment.amount <= 0) {
    throw new Error("Payment provider environment or transaction is unavailable.");
  }
  return payment;
}

export async function refundForPayment(paymentId: string, reference: string): Promise<Refund> {
  const rows = await database(
    `event_refunds?payment_id=eq.${encodeURIComponent(paymentId)}&provider_reference=eq.${encodeURIComponent(reference)}&select=payment_id,provider_reference,amount,status`,
  );
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("Refund unavailable.");
  const refund: Refund = rows[0];
  if (!Number.isSafeInteger(refund.amount) || refund.amount <= 0) throw new Error("Invalid refund amount.");
  return refund;
}

function providerId(value: unknown): string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) return value;
  return null;
}

async function findProviderRefund(reference: string): Promise<Record<string, unknown> | null> {
  const cfg = config();
  const query = new URLSearchParams({ reference });
  const response = await fetch(`https://api.paystack.co/refund?${query}`, {
    headers: { Authorization: `Bearer ${cfg.paystackKey}`, "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Refund provider lookup failed.");
  const result = await response.json();
  if (result?.status !== true || !Array.isArray(result.data) || result.data.length > 1 ||
    (result.meta?.total !== undefined && result.meta.total !== result.data.length) ||
    (result.data.length === 1 && (!result.data[0] || typeof result.data[0] !== "object" || Array.isArray(result.data[0])))) {
    throw new Error("Refund provider lookup was ambiguous.");
  }
  return result.data[0] || null;
}

export async function reconcileRefund(
  payment: Payment,
  refund: Refund,
  source: "webhook" | "reconciliation",
  createIfMissing: boolean,
) {
  let provider = await findProviderRefund(refund.provider_reference);
  if (!provider && createIfMissing && refund.status === "requested") {
    const cfg = config();
    const transaction = await fetchPaystackTransaction(payment.provider_reference, AbortSignal.timeout(10000));
    if (!transaction || transaction.reference !== payment.provider_reference ||
      providerId(transaction.id) !== payment.provider_transaction_id ||
      transaction.domain !== payment.environment || transaction.currency !== payment.currency ||
      transaction.amount !== payment.amount) {
      throw new Error("Provider transaction does not match the recorded payment.");
    }
    try {
      const response = await fetch("https://api.paystack.co/refund", {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: `Bearer ${cfg.paystackKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          transaction: payment.provider_reference,
          amount: refund.amount,
          currency: payment.currency,
          reference: refund.provider_reference,
        }),
      });
      await response.body?.cancel();
    } catch {
      console.error("Refund submission outcome is unknown; checking the provider.");
    }
    provider = await findProviderRefund(refund.provider_reference);
  }
  if (!provider) throw new Error("Refund outcome is not yet available.");

  const transaction = provider.transaction;
  const transactionId = typeof transaction === "object" && transaction !== null
    ? providerId((transaction as Record<string, unknown>).id)
    : providerId(transaction);
  const transactionReference = typeof transaction === "object" && transaction !== null
    ? (transaction as Record<string, unknown>).reference
    : undefined;
  const id = providerId(provider.id);
  const statuses: Record<string, string> = {
    pending: "pending",
    processing: "processing",
    "needs-attention": "needs_attention",
    processed: "processed",
    failed: "failed",
  };
  const status = typeof provider.status === "string" ? statuses[provider.status] : undefined;
  if (
    provider.reference !== refund.provider_reference ||
    provider.domain !== payment.environment ||
    provider.currency !== payment.currency ||
    provider.amount !== refund.amount ||
    transactionId !== payment.provider_transaction_id ||
    (transactionReference !== undefined && transactionReference !== payment.provider_reference) ||
    !id || !status
  ) {
    throw new Error("Provider refund details do not match the recorded payment.");
  }
  return database("rpc/record_event_refund_status", {
    method: "POST",
    body: JSON.stringify({
      p_reference: refund.provider_reference,
      p_provider_refund_id: id,
      p_amount: refund.amount,
      p_currency: payment.currency,
      p_transaction_reference: payment.provider_reference,
      p_status: status,
      p_source: source,
    }),
  });
}

export async function reconcileRefundWebhook(data: unknown) {
  if (!data || typeof data !== "object") throw new Error("Invalid refund notification.");
  const event = data as Record<string, unknown>;
  if (typeof event.transaction_reference !== "string" || !event.transaction_reference) {
    throw new Error("Refund notification has no transaction reference.");
  }
  const payments = await database(
    `event_payments?provider_reference=eq.${encodeURIComponent(event.transaction_reference)}&select=id`,
  );
  if (!Array.isArray(payments) || payments.length > 1) throw new Error("Ambiguous refund payment.");
  if (!payments.length) return;
  const payment = await paymentForRefund(payments[0].id);
  const refunds = await database(
    `event_refunds?payment_id=eq.${encodeURIComponent(payment.id)}&status=in.(requested,pending,processing,needs_attention)&select=payment_id,provider_reference,amount,status`,
  );
  if (!Array.isArray(refunds) || refunds.length > 1) throw new Error("Ambiguous pending refund.");
  if (!refunds.length) return;
  const refund: Refund = refunds[0];
  if (!validRefundReference(refund.provider_reference) || !Number.isSafeInteger(refund.amount) || refund.amount <= 0) {
    throw new Error("Invalid recorded refund.");
  }
  await reconcileRefund(payment, refund, "webhook", false);
}
