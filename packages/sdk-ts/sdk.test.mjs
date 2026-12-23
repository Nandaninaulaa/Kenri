import test from 'node:test';
import assert from 'node:assert/strict';
import { KenriClient, KenriLocalClient, KenriApiError, KenriWasmError } from './index.mjs';

function recordingClient() {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => ({ data: { outcome: 'eligible' } }) };
  };
  return { calls, client: new KenriClient('http://localhost:8080/', mockFetch) };
}

test('KenriClient listSchemes and evaluate', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: { outcome: 'eligible' } }),
    };
  };
  const client = new KenriClient('http://localhost:8080/', mockFetch);
  await client.listSchemes({ jurisdiction: 'IN', page: 1 });
  assert.equal(calls[0].url, 'http://localhost:8080/v1/schemes?jurisdiction=IN&page=1');

  const res = await client.evaluate({ id: 's1' }, { enrolled: true }, '2026-06-01');
  assert.equal(res.data.outcome, 'eligible');
});

test('custom headers keep the default Content-Type and the rest of the request', async () => {
  const { calls, client } = recordingClient();
  await client._request('/v1/evaluate', {
    method: 'POST',
    body: '{"as_of":"2026-06-01"}',
    headers: { 'X-Request-Id': 'synthetic-trace' },
  });
  assert.deepEqual(calls[0].opts.headers, {
    'Content-Type': 'application/json',
    'X-Request-Id': 'synthetic-trace',
  });
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.body, '{"as_of":"2026-06-01"}');
});

test('an explicit Content-Type overrides the default', async () => {
  const { calls, client } = recordingClient();
  await client._request('/v1/schemes', { headers: { 'Content-Type': 'application/vnd.kenri+json' } });
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/vnd.kenri+json');
});

test('KenriClient throws KenriApiError on non-2xx', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 404,
    statusText: 'Not Found',
    json: async () => ({ error: { code: 'scheme_not_found', message: 'scheme not found' } }),
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  await assert.rejects(
    () => client.getSchemeVersions('missing'),
    (err) => err instanceof KenriApiError && err.status === 404 && err.code === 'scheme_not_found',
  );
});

test('generatePacket posts the documented PacketRequest body', async () => {
  const { calls, client } = recordingClient();
  await client.generatePacket('pm-kisan', '2026.1', { land_holding: 1.5 }, '2026-06-01', true);
  assert.equal(calls[0].url, 'http://localhost:8080/v1/packets');
  assert.equal(calls[0].opts.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].opts.body), {
    scheme_id: 'pm-kisan',
    version: '2026.1',
    inputs: { land_holding: 1.5 },
    as_of: '2026-06-01',
    consent: true,
  });
});

test('generatePacket surfaces the documented 501 as KenriApiError', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 501,
    statusText: 'Not Implemented',
    json: async () => ({
      error: {
        code: 'packet_generation_unavailable',
        message: 'application packet generation is not yet available',
      },
    }),
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  await assert.rejects(
    () => client.generatePacket('pm-kisan', '2026.1', {}, '2026-06-01', true),
    (err) => err instanceof KenriApiError && err.status === 501 && err.code === 'packet_generation_unavailable',
  );
});

test('a non-JSON error body is still a KenriApiError, not a SyntaxError', async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 502,
    statusText: 'Bad Gateway',
    json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  await assert.rejects(
    () => client.listSchemes(),
    (err) => err instanceof KenriApiError && err.status === 502 && err.code === 'unknown_error',
  );
});

test('requests abort after timeoutMs', async () => {
  const mockFetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const client = new KenriClient('http://localhost:8080', mockFetch, { timeoutMs: 10 });
  await assert.rejects(() => client.listSchemes(), /aborted/);
});

test('a caller AbortSignal still aborts the request', async () => {
  const mockFetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const client = new KenriClient('http://localhost:8080', mockFetch);
  const controller = new AbortController();
  const pending = client._request('/v1/schemes', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /aborted/);
});

test('KenriLocalClient evaluate and screen match the HTTP client contract without network calls', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', () => {
    assert.fail('KenriLocalClient must not make HTTP requests');
  });

  let initCount = 0;
  const local = new KenriLocalClient({
    loadEngine: async () => {
      initCount++;
      return (rulepackJson, inputsJson, asOf) => {
        const rp = JSON.parse(rulepackJson);
        const inp = JSON.parse(inputsJson);
        return JSON.stringify({
          scheme_id: rp.id,
          as_of: asOf,
          outcome: inp.enrolled ? 'eligible' : 'ineligible',
          criteria: [],
          missing_inputs: [],
        });
      };
    },
  });

  const [single, batch] = await Promise.all([
    local.evaluate({ id: 's1' }, { enrolled: true }, '2026-12-20'),
    local.screen([{ id: 's1' }, { id: 's2' }], { enrolled: false }, '2026-12-20'),
  ]);

  assert.equal(initCount, 1, 'concurrent calls must share one initialization');
  assert.equal(single.data.scheme_id, 's1');
  assert.equal(single.data.outcome, 'eligible');
  assert.equal(batch.data.length, 2);
  assert.equal(batch.data[0].outcome, 'ineligible');
  assert.equal(batch.data[1].scheme_id, 's2');
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('KenriLocalClient clears failed initialization so later calls can retry', async () => {
  let attempts = 0;
  const local = new KenriLocalClient({
    loadEngine: async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error('wasm load failed');
      }
      return () => JSON.stringify({ outcome: 'needs_info', criteria: [], missing_inputs: [] });
    },
  });

  await assert.rejects(() => local.evaluate({ id: 's1' }, {}, '2026-12-20'), /wasm load failed/);
  const recovered = await local.evaluate({ id: 's1' }, {}, '2026-12-20');
  assert.equal(recovered.data.outcome, 'needs_info');
  assert.equal(attempts, 2);
});

test('KenriLocalClient rejects invalid arguments cleanly', async () => {
  const local = new KenriLocalClient({
    evaluator: () => JSON.stringify({ outcome: 'eligible' }),
  });

  await assert.rejects(() => local.evaluate(null, {}, '2026-12-20'), TypeError);
  await assert.rejects(() => local.evaluate({ id: 's1' }, null, '2026-12-20'), TypeError);
  await assert.rejects(() => local.evaluate({ id: 's1' }, {}, ''), TypeError);
  await assert.rejects(() => local.screen('not-an-array', {}, '2026-12-20'), TypeError);
});

test('KenriLocalClient throws KenriWasmError when WASM returns an error payload', async () => {
  const local = new KenriLocalClient({
    evaluator: () => JSON.stringify({ error: 'bad rulepack' }),
  });

  await assert.rejects(
    () => local.evaluate({ id: 's1' }, {}, '2026-12-20'),
    (err) => err instanceof KenriWasmError && err.message === 'bad rulepack',
  );
  await assert.rejects(
    () => local.screen([{ id: 's1' }], {}, '2026-12-20'),
    (err) => err instanceof KenriWasmError && err.message === 'bad rulepack',
  );
});

test('KenriClient retries on 429 and 503 with Retry-After and stops on non-retryable errors', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: new Headers({ 'Retry-After': '0' }),
        json: async () => ({ error: { code: 'rate_limited', message: 'slow down' } }),
      };
    }
    if (calls === 2) {
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        headers: new Headers(),
        json: async () => ({ error: { code: 'unavailable', message: 'retry me' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ data: { outcome: 'eligible' } }),
    };
  };

  const client = new KenriClient('http://localhost:8080', mockFetch, {
    maxRetries: 2,
    retryBaseDelayMs: 1,
    maxRetryDelayMs: 5,
  });
  const res = await client.evaluate({ id: 's1' }, {}, '2026-12-20');
  assert.equal(res.data.outcome, 'eligible');
  assert.equal(calls, 3);

  let nonRetryCalls = 0;
  const badFetch = async () => {
    nonRetryCalls++;
    return {
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: new Headers(),
      json: async () => ({ error: { code: 'bad_request', message: 'no retry' } }),
    };
  };
  const badClient = new KenriClient('http://localhost:8080', badFetch, { maxRetries: 2, retryBaseDelayMs: 1 });
  await assert.rejects(() => badClient.listSchemes(), (err) => err instanceof KenriApiError && err.status === 400);
  assert.equal(nonRetryCalls, 1);
});

test('KenriClient respects already-aborted per-call signal', async () => {
  const { client } = recordingClient();
  const controller = new AbortController();
  controller.abort(new Error('pre-aborted'));
  await assert.rejects(() => client.listSchemes({}, { signal: controller.signal }), /pre-aborted/);
});

test('KenriClient validates maxRetries in constructor and per-call options', async () => {
  const { client } = recordingClient();
  for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new KenriClient('http://localhost:8080', undefined, { maxRetries: bad }), RangeError);
    await assert.rejects(() => client.listSchemes({}, { maxRetries: bad }), RangeError);
  }
});

test('KenriClient cancels discarded retry response body and preserves mid-body abort', async () => {
  let cancelled = false;
  let calls = 0;
  const mockFetch = async () => {
    calls++;
    if (calls === 1) {
      return {
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: new Headers({ 'Retry-After': '0' }),
        body: { cancel: async () => { cancelled = true; } },
        json: async () => ({ error: { code: 'rate_limited', message: 'retry' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ data: { outcome: 'eligible' } }),
    };
  };
  const client = new KenriClient('http://localhost:8080', mockFetch, { maxRetries: 1, retryBaseDelayMs: 1 });
  const res = await client.evaluate({ id: 's1' }, {}, '2026-12-20');
  assert.equal(res.data.outcome, 'eligible');
  assert.equal(cancelled, true);

  const controller = new AbortController();
  const abortFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => {
      controller.abort(new Error('mid-body-abort'));
      throw new Error('aborted');
    },
  });
  const abortClient = new KenriClient('http://localhost:8080', abortFetch);
  await assert.rejects(() => abortClient.listSchemes({}, { signal: controller.signal }), /mid-body-abort/);
});

test('loadWasmEngine shares promise identity and enforces expectedSha256 on reuse', async () => {
  const { loadWasmEngine } = await import('./widget/wasm-loader.mjs');
  const prevEval = globalThis.kenriEvaluate;
  globalThis.kenriEvaluate = () => '{}';
  try {
    const first = loadWasmEngine();
    const second = loadWasmEngine();
    assert.equal(first, second, 'calls without expectedSha256 must return the exact same Promise');
    assert.equal(typeof (await first), 'function');

    await assert.rejects(
      () => loadWasmEngine({ expectedSha256: '0'.repeat(64) }),
      /integrity check failed/i,
    );
    await assert.rejects(
      () => loadWasmEngine({ expectedSha256: 'not-a-hex-digest' }),
      /Invalid expectedSha256/i,
    );
  } finally {
    if (prevEval === undefined) {
      delete globalThis.kenriEvaluate;
    } else {
      globalThis.kenriEvaluate = prevEval;
    }
  }
});
