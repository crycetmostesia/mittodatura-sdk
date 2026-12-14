import crypto from "node:crypto";

export class MittodaturaError extends Error {
  constructor(code, message, statusCode) {
    super(`${code}: ${message} (${statusCode})`);
    this.code = code;
    this.message = message;
    this.statusCode = statusCode;
  }
}

export class MittodaturaClient {
  constructor(baseUrl, apiKey, timeoutMs = 15000) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  async getCatalog() {
    return this.#request("GET", `${this.baseUrl}/api/v1/catalog`);
  }

  /** Баланс организации по API-ключу. */
  async getBalance() {
    return this.#request("GET", `${this.baseUrl}/api/v1/balance`);
  }

  async createOrder({ externalOrderId, productSku, customerPayload }) {
    const idempotencyKey = String(externalOrderId ?? "");
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new RangeError("externalOrderId must be 1..128 characters (Idempotency-Key)");
    }

    return this.#request(
      "POST",
      `${this.baseUrl}/api/v1/orders`,
      { productSku, customerPayload },
      { "Idempotency-Key": idempotencyKey }
    );
  }

  async getOrder(orderId) {
    return this.#request("GET", `${this.baseUrl}/api/v1/orders/${encodeURIComponent(orderId)}`);
  }

  async fulfillAndWait({
    externalOrderId,
    productSku,
    customerPayload,
    pollIntervalMs = 1500,
    timeoutMs = 180000,
  }) {
    const created = await this.createOrder({ externalOrderId, productSku, customerPayload });
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const state = await this.getOrder(created.orderId);
      if (["COMPLETED", "FAILED", "REFUNDED"].includes(state.status)) {
        return state;
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    throw new Error(`order ${created.orderId} did not finish within ${timeoutMs}ms`);
  }

  static verifyWebhook(secret, rawBody, timestamp, signature, maxSkewSec = 300) {
    const ts = Number.parseInt(timestamp, 10);
    if (!Number.isFinite(ts)) return false;
    if (Math.abs(Math.floor(Date.now() / 1000) - ts) > maxSkewSec) return false;

    const expected =
      "sha256=" +
      crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");

    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(String(signature).trim().toLowerCase(), "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async #request(method, url, body = null, extraHeaders = {}) {
    const res = await fetch(url, {
      method,
      headers: {
        "X-Api-Key": this.apiKey,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await res.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = {};
      }
    }

    if (res.ok) return data;

    // {"error":{"code","message"}} или старый {"error":"текст"}
    const error = data?.error;
    const code = (error && typeof error === "object" && error.code) || `HTTP_${res.status}`;
    const message =
      (error && typeof error === "object" && error.message) ||
      (typeof error === "string" ? error : text);

    throw new MittodaturaError(code, message, res.status);
  }
}
