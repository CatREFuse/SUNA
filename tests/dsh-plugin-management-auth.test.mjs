import test from 'node:test';
import assert from 'node:assert/strict';
import {createManagementSigner, createManagementVerifier, MANAGEMENT_PATH} from '../plugins/suna-dsh/plugin-management-auth.mjs';

const denied = {code: 'DSH_PLUGIN_NATIVE_REQUIRED'};
const request = (signer, body = '{"method":"dsh.snapshot","params":{}}') => ({
  method: 'POST', pathname: MANAGEMENT_PATH, headers: signer.headers(body), body,
});

test('only the Client signing key authorizes the exact request; replay and body/route tampering fail', () => {
  const signer = createManagementSigner(), verifier = createManagementVerifier(signer.publicKey);
  const signed = request(signer);
  assert.equal(verifier.verify(signed), true);
  assert.throws(() => verifier.verify(signed), denied);
  assert.throws(() => verifier.verify({...request(signer), body: '{}'}), denied);
  assert.throws(() => verifier.verify({...request(signer), method: 'GET'}), denied);
  assert.throws(() => verifier.verify({...request(signer), pathname: '/runs'}), denied);
  assert.throws(() => verifier.verify(request(createManagementSigner())), denied);
  assert.throws(() => verifier.verify({...signed, headers: {authorization: 'Bearer discovery-only'}}), denied);
  assert.deepEqual(Object.keys(signer).sort(), ['headers', 'publicKey']);
});

test('old generations and stale or malformed signatures are rejected without consuming nonce capacity', () => {
  let now = 1_794_137_200_000;
  const signer = createManagementSigner({clock: () => now});
  const verifier = createManagementVerifier(signer.publicKey, {clock: () => now, maximumNonces: 1});
  const valid = request(signer);
  assert.throws(() => verifier.verify({...valid, headers: {...valid.headers, 'x-suna-management-signature': 'a'.repeat(86)}}), denied);
  assert.equal(verifier.verify(valid), true);
  assert.throws(() => verifier.verify(request(signer)), denied);
  now += 30_001;
  assert.throws(() => verifier.verify(valid), denied);
  assert.equal(verifier.verify(request(signer)), true);
  assert.throws(() => createManagementVerifier('invalid public key'), denied);
  assert.throws(() => verifier.verify({...request(signer), body: 'x'.repeat(256 * 1024 + 1)}), denied);
});
