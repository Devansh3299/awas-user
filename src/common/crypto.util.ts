import * as crypto from 'crypto';

const ENC_PREFIX = 'enc:v1:';

function deriveKey(raw: string): Buffer {
  return crypto.createHash('sha256').update(raw).digest();
}

function getEncryptionKey(): Buffer {
  const configured =
    process.env.VAULT_ENCRYPTION_KEY?.trim() ||
    process.env.ENCRYPTION_KEY?.trim() ||
    process.env.JWT_SECRET?.trim();
  if (!configured) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'VAULT_ENCRYPTION_KEY (or ENCRYPTION_KEY) must be configured in production.',
      );
    }
    return deriveKey('awas-dev-vault-encryption-key-change-me');
  }
  return deriveKey(configured);
}

/**
 * Returns ordered candidate decryption keys to support zero-downtime rotation
 * from JWT_SECRET to a dedicated VAULT_ENCRYPTION_KEY.
 */
function getCandidateDecryptionKeys(): Buffer[] {
  const rawCandidates = [
    process.env.VAULT_ENCRYPTION_KEY,
    process.env.ENCRYPTION_KEY,
    process.env.JWT_SECRET,
    ...(process.env.NODE_ENV === 'production' ? [] : ['awas-dev-vault-encryption-key-change-me']),
  ].filter((v): v is string => Boolean(v && v.trim()));

  const unique = Array.from(new Set(rawCandidates));
  return unique.map(deriveKey);
}

/**
 * Encrypts a plaintext secret using AES-256-GCM.
 * Format: enc:v1:<iv_base64>:<authTag_base64>:<ciphertext_base64>
 */
export function encryptSecret(plaintext: string): string {
  if (!plaintext) return '';
  if (plaintext.startsWith(ENC_PREFIX)) return plaintext;

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${ENC_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts an AES-256-GCM secret produced by encryptSecret().
 * Supports seamless key-rotation fallback across VAULT_ENCRYPTION_KEY / ENCRYPTION_KEY / JWT_SECRET,
 * and falls back to decoding legacy base64-encoded secrets so existing records remain readable.
 */
export function decryptSecret(stored: string | null | undefined): string {
  if (!stored) return '';

  if (stored.startsWith(ENC_PREFIX)) {
    const parts = stored.slice(ENC_PREFIX.length).split(':');
    if (parts.length !== 3) {
      throw new Error('Malformed encrypted secret payload');
    }
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64');
    const authTag = Buffer.from(tagB64, 'base64');
    const ciphertext = Buffer.from(dataB64, 'base64');

    let lastErr: unknown;
    for (const key of getCandidateDecryptionKeys()) {
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(authTag);
        const decrypted = Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]);
        return decrypted.toString('utf8');
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Failed to decrypt secret payload');
  }

  // Legacy base64 compatibility for records written before AES-256-GCM migration
  try {
    const decoded = Buffer.from(stored, 'base64').toString('utf8');
    if (decoded && Buffer.from(decoded, 'utf8').toString('base64') === stored) {
      return decoded;
    }
  } catch {
    // Fall through to raw string
  }
  return stored;
}

/**
 * Masks a decrypted secret for safe display (e.g. sk-p•••••9a2f).
 */
export function maskSecretValue(plaintext: string | null | undefined): string {
  if (!plaintext) return '';
  const trimmed = plaintext.trim();
  if (trimmed.length <= 6) return '••••••';
  return `${trimmed.slice(0, 4)}••••••••${trimmed.slice(-4)}`;
}
