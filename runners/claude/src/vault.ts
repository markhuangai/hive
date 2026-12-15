import { isDeepStrictEqual } from 'node:util';
import { createHash, createPublicKey, createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { compactDecrypt } from 'jose';
import { z } from 'zod';

export const id = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_.:-]+$/);
export const envelope = z.object({
  context: z.strictObject({
    vaultId: id,
    companyId: id,
    secretId: id,
    privateOwner: id.nullable(),
    version: z.int().positive(),
    operationId: z.uuid(),
    recoveryKeyId: z.hash('sha256'),
  }),
  ciphertext: z.string().min(1).max(32768),
});
export const environmentEnvelope = envelope.extend({
  context: envelope.shape.context.extend({
    privateOwner: z.null(),
    purpose: z.literal('session-environment'),
  }),
});
export const validate = z
  .union([envelope, environmentEnvelope])
  .and(z.object({ installationId: id }));

export function loadVault(path: string) {
  const privateKey = createPrivateKey(readFileSync(path));
  if (
    privateKey.asymmetricKeyType !== 'rsa' ||
    (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
  )
    throw new Error('invalid_recovery_key');
  const spki = createPublicKey(privateKey);
  const keyId = createHash('sha256')
    .update(spki.export({ type: 'spki', format: 'der' }))
    .digest('hex');
  return {
    keyId,
    publicKey: spki.export({ type: 'spki', format: 'pem' }).toString(),
    async open({
      ciphertext,
      context,
    }: z.infer<typeof envelope> | z.infer<typeof environmentEnvelope>) {
      const { plaintext, protectedHeader } = await compactDecrypt(ciphertext, privateKey, {
        keyManagementAlgorithms: ['RSA-OAEP-256'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      try {
        const value = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
        if (
          !isDeepStrictEqual(protectedHeader.hive, context) ||
          protectedHeader.kid !== keyId ||
          context.recoveryKeyId !== keyId ||
          !/^[!-~]{1,8192}$/.test(value)
        )
          throw new Error('invalid_envelope');
        return value;
      } finally {
        plaintext.fill(0);
      }
    },
  };
}
export type Vault = ReturnType<typeof loadVault>;
