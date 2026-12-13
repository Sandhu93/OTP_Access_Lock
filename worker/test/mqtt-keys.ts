/** A throwaway P-256 key for provider-selection tests. */
import {toBase64} from '../src/encoding.ts';

export async function generateKeysForTest(): Promise<{privateKeyBase64: string; keyId: string}> {
  const pair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey) as ArrayBuffer);
  return {privateKeyBase64: toBase64(pkcs8), keyId: 'access-lock-worker-v1'};
}
