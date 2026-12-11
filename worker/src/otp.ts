/** One-time codes for the second party.
 *
 * Stored: a keyed hash (HMAC-SHA256 with a per-challenge salt and a server-side pepper that is
 * never in the database) and an AES-256-GCM envelope bound to the challenge ID, which only the
 * authenticated second-party device can have decrypted. The raw OTP is never stored or logged
 * and never reaches the dashboard. Scrypt is not available in WebCrypto; the pepper is what stops
 * a database copy from being brute-forced over the million possible codes.
 */
import {constantTimeEqual, fromBase64, randomBytes, toBase64Url, toHex, utf8} from './encoding.ts';

const OTP_SPACE = 1_000_000;
const UINT32_LIMIT = Math.floor(0x1_0000_0000 / OTP_SPACE) * OTP_SPACE;
export const OTP_MAX_ATTEMPTS = 2;
const ENVELOPE_VERSION = 'v1';

export class OtpCrypto {
  private constructor(private readonly hashKey: CryptoKey, private readonly envelopeKey: CryptoKey) {}

  static async create(pepperBase64: string | undefined, encryptionKeyBase64: string | undefined): Promise<OtpCrypto> {
    if (!pepperBase64 || !encryptionKeyBase64) {
      throw new Error('OTP_HASH_PEPPER and OTP_ENCRYPTION_KEY must be configured');
    }
    const pepper = fromBase64(pepperBase64);
    const encryptionKey = fromBase64(encryptionKeyBase64);
    if (pepper.length < 32) throw new Error('OTP_HASH_PEPPER must decode to at least 32 bytes');
    if (encryptionKey.length !== 32) throw new Error('OTP_ENCRYPTION_KEY must decode to exactly 32 bytes');
    const hashKey = await crypto.subtle.importKey('raw', pepper, {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
    const envelopeKey = await crypto.subtle.importKey('raw', encryptionKey, {name: 'AES-GCM'}, false, ['encrypt', 'decrypt']);
    return new OtpCrypto(hashKey, envelopeKey);
  }

  /** A uniformly random six-digit code (rejection sampling avoids modulo bias). */
  generate(): string {
    const buffer = new Uint32Array(1);
    for (;;) {
      crypto.getRandomValues(buffer);
      const value = buffer[0] as number;
      if (value < UINT32_LIMIT) return String(value % OTP_SPACE).padStart(6, '0');
    }
  }

  newSalt(): string {
    return toHex(randomBytes(16));
  }

  async hash(otp: string, saltHex: string): Promise<string> {
    const mac = await crypto.subtle.sign('HMAC', this.hashKey, utf8(`${saltHex}:${otp}`));
    return toHex(new Uint8Array(mac));
  }

  async matches(otp: string, saltHex: string, expectedHash: string): Promise<boolean> {
    return constantTimeEqual(await this.hash(otp, saltHex), expectedHash);
  }

  async seal(otp: string, challengeId: string): Promise<string> {
    const iv = randomBytes(12);
    const ciphertext = await crypto.subtle.encrypt(
      {name: 'AES-GCM', iv, additionalData: aad(challengeId)}, this.envelopeKey, utf8(otp),
    );
    return `${ENVELOPE_VERSION}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ciphertext))}`;
  }

  async open(envelope: string, challengeId: string): Promise<string> {
    const [version, ivText, cipherText] = envelope.split('.');
    if (version !== ENVELOPE_VERSION || !ivText || !cipherText) throw new Error('unsupported OTP envelope');
    const plaintext = await crypto.subtle.decrypt(
      {name: 'AES-GCM', iv: fromBase64(ivText), additionalData: aad(challengeId)}, this.envelopeKey, fromBase64(cipherText),
    );
    return new TextDecoder().decode(plaintext);
  }
}

function aad(challengeId: string): Uint8Array {
  return utf8(`access-lock-otp:${challengeId}`);
}

