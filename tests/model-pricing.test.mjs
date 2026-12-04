import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {normalizePricing, officialPricingFor, estimateCall, estimateModelCost, summarizeEstimates} from '../src/models/model-pricing.mjs';
import {OPENAI_PRICE_ROWS} from '../src/models/official-model-prices.mjs';

const modelId = 'gpt-6.1-sol';
const price = () => officialPricingFor({kind: 'openai-auth'}, modelId);
const usage = extra => ({input: 2000, cacheRead: 12000, cacheWrite: 3000, output: 1000, ...extra});
const estimate = (extra = {}) => estimateCall({modelId, providerKind: 'openai-auth', pricing: price(), usage: usage(), ...extra});

test('official runtime seeds equal all eight reviewed design rows and have exact public sources', async () => {
  const evidence = JSON.parse(await readFile(new URL('../docs/design/model-pricing-presets-20261031.json', import.meta.url), 'utf8'));
  assert.equal(OPENAI_PRICE_ROWS.length, 8);
  for (const row of evidence.presets) {
    const actual = officialPricingFor({kind: 'openai-auth'}, row.modelId);
    assert.equal(actual.modelId, row.modelId);
    assert.equal(actual.currency, row.currency); assert.equal(actual.unitTokens, row.unitTokens);
    assert.deepEqual({inputPer1M: actual.inputPer1M, cacheReadPer1M: actual.cacheReadPer1M, cacheWritePer1M: actual.cacheWritePer1M, outputPer1M: actual.outputPer1M}, row.standardShort.rates);
    assert.equal(actual.source, row.source); assert.equal(actual.verifiedAt, '2026-10-31'); assert.equal(actual.effectiveFrom, null);
    assert.equal(actual.contextRule.cacheWriteMultiplier, row.standardLong.multipliers.cacheWrite);
    assert.equal(actual.userOverride, false);
  }
});

test('official default requires exact source and model, never a model prefix or provider label', () => {
  assert.ok(officialPricingFor({kind: 'api-key', api: 'openai-responses', baseURL: 'https://api.openai.com/v1'}, modelId));
  for (const provider of [
    {kind: 'api-key', name: 'OpenAI', upstreamProvider: 'openai', baseURL: 'https://proxy.invalid/v1'},
    {kind: 'api-key', api: 'openai-responses'},
    {kind: 'api-key', baseURL: 'http://api.openai.com/v1'},
    {kind: 'api-key', baseURL: 'https://api.openai.com.invalid/v1'},
    {kind: 'api-key', baseURL: 'https://api.openai.com/private-relay'},
    {kind: 'api-key', api: 'google-generative-ai', baseURL: 'https://api.openai.com/v1'},
    {kind: 'dsh', upstreamProvider: 'openai'},
  ]) assert.equal(officialPricingFor(provider, modelId), null);
  assert.equal(officialPricingFor({kind: 'openai-auth'}, modelId + '-custom'), null);
  const first = price(); first.inputPer1M = 99; assert.equal(price().inputPer1M, 2);
});

test('pricing strict schema preserves explicit zero and null and rejects secret transport fields safely', () => {
  const normalized = normalizePricing({currency: 'EUR', inputPer1M: 0, cacheReadPer1M: null, cacheWritePer1M: {'30m': 0}, outputPer1M: 0, serviceTier: 'standard'});
  assert.equal(normalized.inputPer1M, 0); assert.equal(normalized.cacheReadPer1M, null);
  assert.deepEqual(normalized.cacheWritePer1M, {'30m': 0, '12h': null});
  assert.equal(normalizePricing(null), null);
  for (const value of [
    {inputPer1M: -1}, {outputPer1M: NaN}, {outputPer1M: Infinity}, {inputPer1M: '0'}, {inputPer1M: false},
    {currency: 'usd'}, {unitTokens: 1000}, {schemaVersion: 2}, {apiKey: 'fixture-private'},
    {source: 'https://user:fixture-private@vendor.invalid/pricing'}, {source: 'https://vendor.invalid?token=fixture-private'},
    {verifiedAt: '2026-02-30'}, {verifiedAt: '2026-99-99'}, {contextRule: {inputTokensAbove: 100, appliesTo: 'overage-only'}},
    {cacheWritePer1M: {'1h': 2}}, {supportingSources: ['https://vendor.invalid/#fixture-private']},
  ]) assert.throws(() => normalizePricing(value), error => error.code === 'MODEL_PRICING_INVALID' && !error.message.includes('fixture-private'));
});

test('pi exclusive categories include writes exactly once and output already contains reasoning', () => {
  const result = estimate({usage: usage({reasoning: 900})});
  assert.equal(estimateModelCost, estimateCall);
  assert.equal(result.amount, .0227); assert.equal(result.knownSubtotal, .0227);
  assert.equal(result.status, 'complete'); assert.equal(result.contextTier, 'short');
  assert.equal(result.usage.totalInput, 17000);
  assert.equal(result.components.input, .004); assert.equal(result.components.cacheRead, .0012);
  assert.equal(result.components.cacheWrite, .0075); assert.equal(result.components.output, .01);
  assert.equal(result.billingMode, 'subscription-reference'); assert.equal(result.basisLabel, 'API 参考估算');
  assert.equal(result.kind, 'api-equivalent');
});

test('OpenAI raw usage and mixed 30m/12h writes normalize to mutually exclusive buckets', () => {
  const result = estimate({usageFormat: 'openai', usage: {input_tokens: 17000, input_tokens_details: {cached_tokens: 12000, cache_write_tokens: 3000, cache_write_tokens_details: {ttl_30m_tokens: 1000, ttl_12h_tokens: 2000}}, output_tokens: 1000, output_tokens_details: {reasoning_tokens: 900}}});
  assert.equal(result.usage.input, 2000); assert.equal(result.amount, .0277);
  assert.equal(result.components.cacheWrite, .0125);
  assert.equal(estimate({cacheWriteTTL: '12h'}).amount, .0302);
});

test('long-context threshold applies to full single request including cache tokens', () => {
  const at = estimate({usage: usage({input: 257000, cacheRead: 12000, cacheWrite: 3000})});
  const over = estimate({usage: usage({input: 257001, cacheRead: 12000, cacheWrite: 3000})});
  assert.equal(at.contextTier, 'short'); assert.equal(at.amount, .5327);
  assert.equal(over.contextTier, 'long'); assert.equal(over.amount, 1.060404);
  assert.equal(over.components.output, .015);
  // Two short requests are not one long request for price selection.
  const short = () => estimate({usage: usage({input: 140000, cacheRead: 0, cacheWrite: 0})});
  assert.equal(summarizeEstimates([short(), short()]).amount, .58);
});

test('5.6 long cache price remains unknown and reports a known subtotal instead of a fake total', () => {
  const id = 'gpt-5.6-sol';
  const result = estimateCall({pricing: officialPricingFor({kind: 'openai-auth'}, id), modelId: id, usage: usage({input: 300000})});
  assert.equal(result.status, 'partial'); assert.equal(result.amount, null);
  assert.equal(result.knownSubtotal, 2.43); assert.equal(result.components.cacheRead, null); assert.equal(result.components.cacheWrite, null);
  assert.ok(result.missingFields.includes('pricing.cacheRead'));
  assert.equal(result.pricingSnapshot.contextRule.cacheWriteMultiplier, null);
});

test('unknown counts and missing observations are not zero; unknown TTL excludes only unpriced components', () => {
  const unknown = estimate({usage: {input: 2000, cacheRead: 0, cacheWrite: 0, output: 1000, observedFields: ['input', 'output']}});
  assert.equal(unknown.status, 'partial'); assert.equal(unknown.amount, null);
  assert.equal(unknown.usage.cacheRead, null); assert.equal(unknown.usage.cacheWrite, null);
  const unknownTTL = estimate({cacheWriteTTL: null});
  assert.equal(unknownTTL.status, 'partial'); assert.equal(unknownTTL.knownSubtotal, .0152);
  assert.deepEqual(unknownTTL.missingFields, ['usage.cacheWriteTTL']);
  const absent = estimate({usage: null});
  assert.equal(absent.status, 'partial'); assert.equal(absent.knownSubtotal, null);
  const zero = estimate({usage: usage({input: 0, cacheRead: 0, cacheWrite: 0, output: 0})});
  assert.equal(zero.amount, 0); assert.equal(zero.status, 'complete');
});

test('nonterminal coverage never becomes a complete price even when every numeric counter exists', () => {
  for (const coverage of ['partial', 'unknown']) {
    const result = estimate({usage: usage({coverage})});
    assert.equal(result.status, 'partial'); assert.equal(result.coverage, 'partial'); assert.equal(result.amount, null);
    assert.equal(result.knownSubtotal, .0227); assert.ok(result.missingFields.includes('usage.final'));
  }
  const initial = estimate({usage: usage({input: 10, cacheRead: 0, cacheWrite: 0, output: 0, coverage: 'partial'})});
  assert.equal(initial.amount, null); assert.equal(initial.knownSubtotal, .00002);
  assert.equal(estimate({usage: usage({coverage: 'complete'})}).amount, .0227);
});

test('bad counts and contradictory cache breakdown cannot become a complete estimate', () => {
  for (const change of [{input: -1}, {input: 1.5}, {cacheWrite30m: 4000}, {cacheWrite30m: 2000, cacheWrite12h: 2000}, {totalInput: 1}]) {
    const result = estimate({usage: usage(change)});
    assert.equal(result.status, 'partial'); assert.equal(result.amount, null);
  }
  const badRaw = estimate({usageFormat: 'openai', usage: {input_tokens: 10, input_tokens_details: {cached_tokens: 20, cache_write_tokens: 0}, output_tokens: 100}});
  assert.equal(badRaw.status, 'partial'); assert.ok(badRaw.missingFields.includes('usage.inputCategories'));
  const writeZero = estimate({usage: usage({cacheWrite: 0, cacheWrite30m: 1})});
  assert.equal(writeZero.status, 'partial');
});

test('unconfigured price and wrong exact model remain unknown; snapshots are independent and sanitized', () => {
  for (const pricing of [null, {}, {apiKey: 'fixture-private'}]) {
    const result = estimate({pricing});
    assert.equal(result.status, 'unconfigured'); assert.equal(result.amount, null);
    assert.equal(JSON.stringify(result).includes('fixture-private'), false);
  }
  assert.equal(estimate({modelId: 'another'}).status, 'unconfigured');
  const p = price(), result = estimate({pricing: p}); p.inputPer1M = 100;
  assert.equal(result.pricingSnapshot.inputPer1M, 2);
  assert.equal(result.pricingRevision.length, 64);
  assert.notEqual(estimate({pricing: {...price(), inputPer1M: 10}}).pricingRevision, result.pricingRevision);
});

test('a deliberate zero fee is complete while unlisted prices are partial; currencies stay separate', () => {
  const free = normalizePricing({currency: 'EUR', inputPer1M: 0, cacheReadPer1M: 0, cacheWritePer1M: {'30m': 0, '12h': 0}, outputPer1M: 0, serviceTier: 'standard'});
  const zero = estimateCall({pricing: free, usage: {}});
  assert.equal(zero.status, 'complete'); assert.equal(zero.amount, 0);
  const mixed = summarizeEstimates([estimate(), zero]);
  assert.equal(mixed.amount, null); assert.equal(mixed.currency, null);
  assert.deepEqual(mixed.byCurrency, [{currency: 'USD', knownSubtotal: .0227, callCount: 1}, {currency: 'EUR', knownSubtotal: 0, callCount: 1}]);
  const partial = summarizeEstimates([estimate(), estimate({pricing: null, usage: null}), estimate({cacheWriteTTL: null})]);
  assert.equal(partial.status, 'partial'); assert.equal(partial.amount, null); assert.equal(partial.unpricedCallCount, 1);
  assert.equal(partial.partialCallCount, 1); assert.equal(partial.missingUsageCallCount, 2);
  assert.equal(partial.byCurrency[0].knownSubtotal, .0379);
});
