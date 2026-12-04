export async function postRunControl(fetchImpl, endpoint, token, operation, binding) {
  const signal = AbortSignal.timeout(5000);
  let response;
  try {
    response = await fetchImpl(new URL('/control/' + operation, endpoint), {
      method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json'},
      body: JSON.stringify(binding), signal
    });
    await response.body?.cancel();
    if (response.ok) return;
  } catch (error) {
    const reason = signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'transport';
    throw Object.assign(new Error('Ephemeral run binding failed'), {reason});
  }
  throw Object.assign(new Error('Ephemeral run binding failed'), {reason: 'http', status: response.status});
}

export function cleanupDiagnostic(error) {
  if (error?.reason === 'http' && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599)
    return {operation: 'end', reason: 'http', status: error.status};
  return {operation: 'end', reason: ['timeout', 'transport'].includes(error?.reason) ? error.reason : 'unknown'};
}
