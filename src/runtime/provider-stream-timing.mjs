import {AsyncLocalStorage} from 'node:async_hooks';
import {channel} from 'node:diagnostics_channel';

const kinds = ['text', 'reasoning', 'toolName', 'toolArguments'];
const now = () => Number(process.hrtime.bigint()) / 1e6;
const valid = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const round = value => Math.round(value * 1000) / 1000;
const number = value => valid(value) ? round(value) : null;
const nonempty = value => typeof value === 'string' && value.length > 0;
const allowedFailureStage=stage=>stage==='dispatch'||stage==='stream'?{failureStage:stage}:{};


// Node fetch exposes the point at which the HTTP request body was written.
// Do not inspect or retain URL, headers, body, response, or socket objects.
const dispatchScope = new AsyncLocalStorage();
const outgoing = new WeakMap();
channel('undici:request:create').subscribe(({request}) => {
  const wire = dispatchScope.getStore();
  if (wire) outgoing.set(request,wire);
});
channel('undici:request:bodySent').subscribe(({request}) => {
  const wire = outgoing.get(request);
  if (wire) { wire.bodySent ??= now(); outgoing.delete(request); }
});
export const dispatchProviderFetch = (wire, fetchImpl, url, options) =>
  dispatchScope.run(wire, () => fetchImpl(url,options));

export function startProviderRequest(traces, id, imageBuffered) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return;
  const rows = traces.get(id) ?? [];
  const wire = {dispatched:now(), first:{}, imageBuffered, status:null, outcome:'failed'};
  rows.push(wire);
  traces.set(id, rows);
  return wire;
}

// Observe parsed SSE data on the existing forwarding path, retaining only clocks.
export function observeProviderDelta(wire, event) {
  if (!wire) return;
  const mark = kind => { wire.first[kind] ??= now(); };
  if (event.type === 'response.output_text.delta' && nonempty(event.delta)) mark('text');
  if (['response.reasoning_summary_text.delta', 'response.reasoning_text.delta'].includes(event.type) && nonempty(event.delta)) mark('reasoning');
  if (event.type === 'response.output_item.added' && event.item?.type === 'function_call' && nonempty(event.item.name)) mark('toolName');
  if (event.type === 'response.function_call_arguments.delta' && nonempty(event.delta)) mark('toolArguments');
  for (const choice of Array.isArray(event.choices) ? event.choices : []) {
    const delta = choice?.delta;
    if (nonempty(delta?.content)) mark('text');
    if (nonempty(delta?.reasoning_content) || nonempty(delta?.reasoning)) mark('reasoning');
    for (const call of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
      if (nonempty(call?.function?.name)) mark('toolName');
      if (nonempty(call?.function?.arguments)) mark('toolArguments');
    }
  }
}

// Both processes use the host monotonic clock. Multiple HTTP attempts that
// produced the same content kind cannot be matched to a single Harness frame.
export function summarizeProviderRequests(wires, harness = {}) {
  if (!wires?.length) return undefined;
  return wires.map((wire, index) => {
    const elapsed = stamp => valid(stamp) && stamp >= wire.dispatched ? round(stamp - wire.dispatched) : null;
    const stages = {};
    for (const kind of kinds) {
      const providerMs = elapsed(wire.first[kind]);
      if (providerMs === null) continue;
      const stamp = harness[kind];
      const distinct = valid(stamp) && stamp >= wire.first[kind] && wires.filter(other => valid(other.first[kind]) && other.first[kind] <= stamp).length === 1;
      stages[kind] = {providerMs, harnessMs:distinct ? elapsed(stamp) : null};
    }
    return {sequence:index+1, dispatchOffsetMs:round(wire.dispatched-wires[0].dispatched), bodySentOffsetMs:elapsed(wire.bodySent), status:wire.status, outcome:wire.outcome, imageBuffered:wire.imageBuffered,...allowedFailureStage(wire.failureStage),stages};
  });
}

// Allowlist only the measured fields before a row enters the diagnostics DB.
export function safeProviderRequests(rows) {
  if (!Array.isArray(rows) || !rows.length) return {};
  return {providerRequests:rows.map(row => ({
    sequence:number(row?.sequence), dispatchOffsetMs:number(row?.dispatchOffsetMs), bodySentOffsetMs:number(row?.bodySentOffsetMs), status:number(row?.status),
    outcome:['completed','failed','aborted'].includes(row?.outcome) ? row.outcome : 'unknown',
    imageBuffered:row?.imageBuffered === true,
    ...allowedFailureStage(row?.failureStage),
    stages:Object.fromEntries(kinds.filter(kind => valid(row?.stages?.[kind]?.providerMs)).map(kind => [kind,{
      providerMs:number(row.stages[kind].providerMs), harnessMs:number(row.stages[kind].harnessMs),
    }])),
  }))};
}
