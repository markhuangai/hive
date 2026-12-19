import { createInterface } from 'node:readline';
import { CompactEncrypt, importSPKI } from 'jose';
import { startRunner } from './runner.ts';

const runner = await startRunner();
try {
  console.log(JSON.stringify({ env: runner.environment, url: runner.url }));
  const value = process.argv.includes('--max-key') ? runner.key.padEnd(8192, 'x') : runner.key;
  for await (const line of createInterface({ input: process.stdin })) {
    const input = JSON.parse(line);
    if (input.testRelay === 'pause' || input.testRelay === 'start') {
      if (input.testRelay === 'pause') await runner.pause();
      else await runner.start();
      console.log(JSON.stringify({ relay: input.testRelay }));
      continue;
    }
    const { context, publicKey } = input;
    const key = await importSPKI(publicKey, 'RSA-OAEP-256');
    const ciphertext = await new CompactEncrypt(
      new TextEncoder().encode(
        context.purpose === 'session-environment' ? 'synthetic-session-fixture' : value,
      ),
    )
      .setProtectedHeader({
        alg: 'RSA-OAEP-256',
        enc: 'A256GCM',
        kid: context.recoveryKeyId,
        hive: context,
      })
      .encrypt(key);
    console.log(JSON.stringify({ ciphertext }));
  }
} finally {
  await runner.close();
}
