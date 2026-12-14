import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hive } from './hive.ts';

try {
  const response = await hive(
    join(process.env.HIVE_SOCKET_DIR!, 'runner.sock'),
    readFileSync(process.env.HIVE_SERVICE_KEY_FILE!, 'utf8').trim(),
    AbortSignal.timeout(2000),
    'GET',
    '/v1/status',
  );
  response.resume();
  if (response.statusCode !== 200) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
