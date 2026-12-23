import assert from 'node:assert/strict';
import test from 'node:test';
import { BudgetExceededError, ModelClient, ModelUnavailableError, RunBudget } from '@lale/translator';

// The request layer against a scripted `fetch`: no network, no key, no spend.

const KEY = 'sk-or-secret';
const PRICING = { prompt: 8e-6, completion: 40e-6 };
const ok = (usage: Record<string, unknown> = {}) => new Response(JSON.stringify({
  id: 'r', object: 'chat.completion', created: 0, model: 'm',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hello' } }],
  usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, ...usage },
}), { status: 200, headers: { 'content-type': 'application/json' } });
const refused = (status: number, message = 'no') => new Response(JSON.stringify({ error: { message } }),
  { status, headers: { 'content-type': 'application/json' } });
const dropped = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`read ${code}`), { code }) });

function clientWith(script: Array<() => Response>, cap = 250_000) {
  let calls = 0;
  const notices: string[] = [];
  const budget = new RunBudget(cap);
  budget.pricing = PRICING;
  const client = new ModelClient({
    apiKey: KEY, baseURL: 'https://openrouter.ai/api/v1', modelId: 'm', maxTokens: 16_384, budget,
    onNotice: (m) => notices.push(m), retryDelaysMs: { connection: [1, 1, 1], credit: [1, 1] },
    fetch: (async () => script[Math.min(calls++, script.length - 1)]!()) as typeof fetch,
  });
  return { client, budget, notices, calls: () => calls };
}
const fail = (error: Error) => (): Response => { throw error; };

test('a dropped connection is waited out and retried, and the reason is logged', async () => {
  const c = clientWith([fail(dropped('ECONNRESET')), fail(dropped('ECONNRESET')), () => ok()]);
  assert.equal((await c.client.complete('s', 'u')).text, 'hello');
  assert.equal(c.calls(), 3);
  assert.equal(c.notices.length, 2);
  assert.match(c.notices[0]!, /retrying in .*ECONNRESET/);
});

test('a connection that stays down is reported as unavailable, not as a bad answer', async () => {
  const c = clientWith([fail(dropped('ENOTFOUND'))]);
  await assert.rejects(c.client.complete('s', 'u'), (e: unknown) => e instanceof ModelUnavailableError && /ENOTFOUND/.test(e.message));
  assert.equal(c.calls(), 4);
  // Nothing reached the provider, so nothing is charged to the run.
  assert.equal(c.budget.inputTokens + c.budget.outputTokens, 0);
});

test('a request lost after it was sent stays charged to the run', async () => {
  const c = clientWith([fail(dropped('ECONNRESET')), () => ok()]);
  await c.client.complete('s', 'u');
  assert.ok(c.budget.outputTokens >= 16_384 + 10);
});

test('credit refusals are retried briefly, then named; the key never reaches the log', async () => {
  const c = clientWith([() => refused(402, `insufficient credits for ${KEY}`)]);
  await assert.rejects(c.client.complete('s', 'u'), (e: unknown) => e instanceof ModelUnavailableError && e.status === 402);
  assert.equal(c.calls(), 3);
  assert.equal(c.budget.outputTokens, 0);
  assert.ok(c.notices.length > 0 && c.notices.every((n) => !n.includes(KEY)));
});

test('an auth refusal is not retried, and a bad request keeps its own error', async () => {
  const auth = clientWith([() => refused(401)]);
  await assert.rejects(auth.client.complete('s', 'u'), ModelUnavailableError);
  assert.equal(auth.calls(), 1);
  const bad = clientWith([() => refused(400)]);
  await assert.rejects(bad.client.complete('s', 'u'), (e: unknown) => !(e instanceof ModelUnavailableError) && !(e instanceof BudgetExceededError));
  assert.equal(bad.calls(), 1);
});

test("the provider's billed cost replaces the list-price estimate", async () => {
  const c = clientWith([() => ok({ cost: 0.0005 }), () => ok()]);
  assert.equal((await c.client.complete('s', 'u')).usage.costUsd, 0.0005);
  assert.ok(Math.abs(c.budget.spentUsd! - 0.0005) < 1e-12);
  // A response with no cost falls back to list price: 100 × 8e-6 + 10 × 40e-6.
  await c.client.complete('s', 'u');
  assert.ok(Math.abs(c.budget.spentUsd! - 0.0017) < 1e-12);
  const byok = clientWith([() => ok({ cost: 0.00001, is_byok: true })]);
  assert.equal((await byok.client.complete('s', 'u')).usage.costUsd, undefined);
  const agent = clientWith([() => ok({ cost: 0.0005 })]);
  assert.equal((await agent.client.chat([{ role: 'user', content: 'go' }], [])).usage.costUsd, 0.0005);
});
