// SECURITY-PLACEHOLDER: local demo device registration uses a Keystore-protected random fingerprint,
// not a hardware-attested signing key; replace with the reviewed enrollment ceremony before production. See TODO_SECURITY_DEBT.md
// Backend client boundary for the authenticated mobile flow. The base URL comes from config/localDemo.js.

import {MOBILE_PUBLIC_ORIGIN} from '../config/localDemo';
import {createAccessLockApi as createClient} from './apiClient';

export function createAccessLockApi({baseUrl = MOBILE_PUBLIC_ORIGIN, ...options}) {
  return createClient({baseUrl, ...options});
}
