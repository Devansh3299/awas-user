import {
  encryptSecret,
  encryptTrimmedSecret,
  decryptSecret,
  tryDecryptSecret,
  resolveStoredSecret,
  maskSecretValue,
  maskStoredSecret,
} from './crypto.util';

describe('crypto.util', () => {
  it('encrypts and decrypts secrets symmetrically with AES-256-GCM', () => {
    const plaintext = 'sk-live-super-secret-token-987654321';
    const encrypted = encryptSecret(plaintext);

    expect(encrypted).toMatch(/^enc:v1:[^:]+:[^:]+:[^:]+$/);
    expect(encrypted).not.toContain(plaintext);
    expect(decryptSecret(encrypted)).toBe(plaintext);
  });

  it('produces unique ciphertexts for identical plaintexts (random IV)', () => {
    const a = encryptSecret('same-secret-value');
    const b = encryptSecret('same-secret-value');
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe('same-secret-value');
    expect(decryptSecret(b)).toBe('same-secret-value');
  });

  it('is idempotent when encrypting an already encrypted value', () => {
    const once = encryptSecret('my-api-key');
    const twice = encryptSecret(once);
    expect(twice).toBe(once);
    expect(decryptSecret(twice)).toBe('my-api-key');
  });

  it('decrypts legacy base64-encoded secrets seamlessly', () => {
    const legacy = Buffer.from('legacy-base64-key-1234', 'utf8').toString('base64');
    expect(decryptSecret(legacy)).toBe('legacy-base64-key-1234');
  });

  it('throws on tampered AES-256-GCM ciphertext', () => {
    const encrypted = encryptSecret('integrity-checked-secret');
    const parts = encrypted.split(':');
    parts[4] = Buffer.from('tampered-bytes').toString('base64');
    expect(() => decryptSecret(parts.join(':'))).toThrow();
  });

  it('masks secret values safely without exposing the middle', () => {
    expect(maskSecretValue('sk-proj-1234567890abcd')).toBe('sk-p••••••••abcd');
    expect(maskSecretValue('short')).toBe('••••••');
    expect(maskSecretValue('')).toBe('');
    expect(maskSecretValue(null)).toBe('');
  });

  it('decrypts secrets encrypted under JWT_SECRET seamlessly after VAULT_ENCRYPTION_KEY is added', () => {
    const prevVault = process.env.VAULT_ENCRYPTION_KEY;
    const prevJwt = process.env.JWT_SECRET;
    try {
      delete process.env.VAULT_ENCRYPTION_KEY;
      process.env.JWT_SECRET = 'legacy-jwt-secret-for-rotation-test';
      const encryptedUnderJwt = encryptSecret('rotated-provider-key-xyz');

      process.env.VAULT_ENCRYPTION_KEY = 'new-dedicated-vault-encryption-key';
      expect(decryptSecret(encryptedUnderJwt)).toBe('rotated-provider-key-xyz');

      const encryptedUnderVault = encryptSecret('fresh-vault-secret-abc');
      expect(decryptSecret(encryptedUnderVault)).toBe('fresh-vault-secret-abc');
    } finally {
      if (prevVault === undefined) delete process.env.VAULT_ENCRYPTION_KEY;
      else process.env.VAULT_ENCRYPTION_KEY = prevVault;
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
    }
  });

  it('trims whitespace in candidate decryption keys to match getEncryptionKey', () => {
    const prevVault = process.env.VAULT_ENCRYPTION_KEY;
    try {
      process.env.VAULT_ENCRYPTION_KEY = '  padded-vault-key-123  ';
      const encrypted = encryptSecret('trimmed-secret-value');
      expect(decryptSecret(encrypted)).toBe('trimmed-secret-value');
    } finally {
      if (prevVault === undefined) delete process.env.VAULT_ENCRYPTION_KEY;
      else process.env.VAULT_ENCRYPTION_KEY = prevVault;
    }
  });

  it('returns unreadable=true from tryDecryptSecret on tampered or mismatched ciphertext without throwing', () => {
    expect(tryDecryptSecret('')).toEqual({ value: '', unreadable: false });
    expect(tryDecryptSecret(null)).toEqual({ value: '', unreadable: false });
    const encrypted = encryptSecret('ok-secret');
    expect(tryDecryptSecret(encrypted)).toEqual({ value: 'ok-secret', unreadable: false });
    const parts = encrypted.split(':');
    parts[4] = Buffer.from('bad').toString('base64');
    expect(tryDecryptSecret(parts.join(':'))).toEqual({ value: '', unreadable: true });
  });

  it('encrypts trimmed secrets, falls back across unreadable candidates, and never masks raw ciphertext', () => {
    expect(encryptTrimmedSecret('')).toBeUndefined();
    expect(encryptTrimmedSecret('   ')).toBeUndefined();
    const trimmedCipher = encryptTrimmedSecret('  sk-live-1234567890  ');
    expect(trimmedCipher).toBeDefined();
    expect(decryptSecret(trimmedCipher)).toBe('sk-live-1234567890');

    const badParts = trimmedCipher!.split(':');
    badParts[4] = Buffer.from('corrupt').toString('base64');
    const badCipher = badParts.join(':');

    expect(resolveStoredSecret(null, undefined, '')).toEqual({ hasSecret: false, unreadable: false });
    expect(resolveStoredSecret(badCipher, trimmedCipher)).toEqual({
      hasSecret: true,
      value: 'sk-live-1234567890',
      unreadable: false,
    });
    expect(resolveStoredSecret(badCipher)).toEqual({ hasSecret: true, unreadable: true });

    expect(maskStoredSecret(badCipher)).toEqual({ hasSecret: true, masked: null, unreadable: true });
    expect(maskStoredSecret(trimmedCipher)).toEqual({
      hasSecret: true,
      masked: maskSecretValue('sk-live-1234567890'),
      unreadable: false,
    });
  });
});
