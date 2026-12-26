import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// The Expo prebuild copies this module into the APK. Guard the Android-only
// policy even on CI jobs without a device. Conscrypt precomputes the digest
// and, for TLS 1.3, the RSA-PSS encoding before asking Keystore to sign.
it('permits Conscrypt TLS signing without granting private key decryption', () => {
  const source = readFileSync(new URL('../../plugins/phone/PhoneModule.java', import.meta.url), 'utf8');
  const policy = source.split('new KeyGenParameterSpec.Builder(')[1]!.split('.build()')[0]!;
  const options = (method: string) =>
    policy.split('.' + method + '(')[1]?.split(')')[0]?.match(/KeyProperties\.\w+/g) ?? [];
  expect(options('setDigests')).toEqual(expect.arrayContaining(['KeyProperties.DIGEST_NONE', 'KeyProperties.DIGEST_SHA256']));
  expect(options('setEncryptionPaddings')).toContain('KeyProperties.ENCRYPTION_PADDING_NONE');
  expect(policy).toContain('KeyProperties.PURPOSE_SIGN');
  expect(policy).not.toMatch(/PURPOSE_(DECRYPT|ENCRYPT|WRAP_KEY)/);
});
