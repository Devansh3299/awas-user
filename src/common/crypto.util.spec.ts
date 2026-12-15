import {
  encryptSecret,
  decryptSecret,
  maskSecretValue,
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
});
