import { loadWasmEngine } from './widget/wasm-loader.mjs';

export class KenriApiError extends Error {
  constructor(status, code, message, details = []) {
    super(message);
    this.name = 'KenriApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class KenriWasmError extends Error {
  constructor(message, code = 'wasm_error') {
    super(message);
    this.name = 'KenriWasmError';
    this.code = code;
  }
}

const RETRYABLE_STATUSES = new Set([429, 503]);

function parseRetryAfterMs(header) {
  if (!header) return null;
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, 10000);
}

function sleepWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeMaxRetries(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError('maxRetries must be a non-negative integer.');
  }
  return value;
}

export class KenriClient {
  constructor(baseUrl, fetchImpl = globalThis.fetch, options = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetch = fetchImpl;
    // Requests time out after 10s by default, same as the Python SDK;
    // pass timeoutMs: 0 (or null) to disable.
    this.timeoutMs = options.timeoutMs === undefined ? 10000 : options.timeoutMs;
    this.maxRetries = options.maxRetries === undefined ? 2 : normalizeMaxRetries(options.maxRetries);
    this.retryBaseDelayMs = options.retryBaseDelayMs === undefined ? 100 : Math.max(0, options.retryBaseDelayMs);
    this.maxRetryDelayMs = options.maxRetryDelayMs === undefined ? 2000 : Math.max(0, options.maxRetryDelayMs);
  }

  async _request(path, options = {}) {
    const { timeoutMs = this.timeoutMs, signal, maxRetries = this.maxRetries, ...rest } = options;
    const retries = normalizeMaxRetries(maxRetries);

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) {
        throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
      }
      let timer;
      let fetchSignal = signal;
      if (timeoutMs) {
        const controller = new AbortController();
        timer = setTimeout(() => controller.abort(), timeoutMs);
        // Honour a caller-provided signal alongside the timeout.
        fetchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      }
      let res;
      try {
        res = await this.fetch(`${this.baseUrl}${path}`, {
          ...rest,
          signal: fetchSignal,
          headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        });
      } finally {
        clearTimeout(timer);
      }

      if (RETRYABLE_STATUSES.has(res.status) && attempt < retries) {
        await res.body?.cancel?.().catch(() => {});
        const retryAfter = parseRetryAfterMs(res.headers?.get?.('Retry-After'));
        const expDelay = Math.min(this.retryBaseDelayMs * 2 ** attempt, this.maxRetryDelayMs);
        await sleepWithSignal(retryAfter ?? expDelay, signal);
        continue;
      }

      // A proxy or gateway can answer with plain text or HTML, so a body that
      // is not JSON must still become a KenriApiError, not a SyntaxError.
      // Preserve caller cancellation if the signal aborts mid-body.
      let body = null;
      try {
        body = await res.json();
      } catch (err) {
        if (signal?.aborted) {
          throw signal.reason || err;
        }
        if (fetchSignal?.aborted) {
          throw fetchSignal.reason || err;
        }
        body = null;
      }
      if (!res.ok) {
        const err = body?.error || {};
        throw new KenriApiError(res.status, err.code || 'unknown_error', err.message || res.statusText, err.details);
      }
      return body;
    }
  }

  listSchemes(params = {}, options = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    }
    const qs = q.toString();
    return this._request(`/v1/schemes${qs ? `?${qs}` : ''}`, options);
  }

  getSchemeVersions(id, options = {}) {
    return this._request(`/v1/schemes/${encodeURIComponent(id)}/versions`, options);
  }

  evaluate(rulepack, inputs, asOf, options = {}) {
    return this._request('/v1/evaluate', {
      ...options,
      method: 'POST',
      body: JSON.stringify({ rulepack, inputs, as_of: asOf }),
    });
  }

  screen(rulepacks, inputs, asOf, options = {}) {
    return this._request('/v1/screen', {
      ...options,
      method: 'POST',
      body: JSON.stringify({ rulepacks, inputs, as_of: asOf }),
    });
  }

  generatePacket(schemeId, version, inputs, asOf, consent, options = {}) {
    return this._request('/v1/packets', {
      ...options,
      method: 'POST',
      body: JSON.stringify({ scheme_id: schemeId, version, inputs, as_of: asOf, consent }),
    });
  }
}

export class KenriLocalClient {
  constructor(options = {}) {
    this._loadEngine =
      typeof options.loadEngine === 'function' ? options.loadEngine : loadWasmEngine;
    this._evaluator =
      typeof options.evaluator === 'function' ? options.evaluator : null;
    this._initPromise = null;
  }

  async _ensureEvaluator() {
    if (this._evaluator) {
      return this._evaluator;
    }
    if (!this._initPromise) {
      this._initPromise = Promise.resolve()
        .then(() => this._loadEngine())
        .then((fn) => {
          if (typeof fn !== 'function') {
            throw new Error('Eligibility engine initialization failed.');
          }
          this._evaluator = fn;
          return fn;
        })
        .catch((err) => {
          this._initPromise = null;
          throw err;
        });
    }
    return this._initPromise;
  }

  async evaluate(rulepack, inputs, asOf) {
    if (!rulepack || typeof rulepack !== 'object' || Array.isArray(rulepack)) {
      throw new TypeError('rulepack must be a non-null object.');
    }
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
      throw new TypeError('inputs must be a non-null object.');
    }
    if (typeof asOf !== 'string' || asOf.trim() === '') {
      throw new TypeError('asOf must be a non-empty ISO date string.');
    }

    const evaluator = await this._ensureEvaluator();
    const raw = evaluator(
      JSON.stringify(rulepack),
      JSON.stringify(inputs),
      asOf,
    );
    const decision = JSON.parse(raw);
    if (decision && typeof decision === 'object' && 'error' in decision && decision.error) {
      throw new KenriWasmError(String(decision.error));
    }
    return { data: decision };
  }

  async screen(rulepacks, inputs, asOf) {
    if (!Array.isArray(rulepacks)) {
      throw new TypeError('rulepacks must be an array.');
    }
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
      throw new TypeError('inputs must be a non-null object.');
    }
    if (typeof asOf !== 'string' || asOf.trim() === '') {
      throw new TypeError('asOf must be a non-empty ISO date string.');
    }

    const evaluator = await this._ensureEvaluator();
    const inputsJson = JSON.stringify(inputs);
    const data = rulepacks.map((rulepack) => {
      if (!rulepack || typeof rulepack !== 'object' || Array.isArray(rulepack)) {
        throw new TypeError('Each rulepack must be a non-null object.');
      }
      const raw = evaluator(JSON.stringify(rulepack), inputsJson, asOf);
      const decision = JSON.parse(raw);
      if (decision && typeof decision === 'object' && 'error' in decision && decision.error) {
        throw new KenriWasmError(String(decision.error));
      }
      return decision;
    });
    return { data };
  }
}
