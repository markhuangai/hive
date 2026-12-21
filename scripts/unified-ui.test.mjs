import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('the release contains only the embedded owner entry and no simulator', () => {
  const pkg = JSON.parse(read('web/package.json'));
  assert.equal(pkg.scripts['build:live'], undefined, 'dual UI build is still configured');
  assert.equal(pkg.dependencies.idb, undefined);
  assert.equal(pkg.devDependencies['fake-indexeddb'], undefined);
  assert.doesNotMatch(read('.github/workflows/ci.yml'), /build:live|dist-live/);
  assert.doesNotMatch(read('web/playwright.config.ts'), /npm run preview/);
  const modules = JSON.parse(read('web/.vite/modules.json'));
  assert.ok(modules.some((id) => id.endsWith('/src/live/main.tsx')));
  assert.ok(!modules.some((id) => id.includes('/web/review/')), 'local room rehearsal leaked into the owner build');
  assert.doesNotMatch(modules.join('\n'), /\/(?:idb|fake-indexeddb)\/|ActorSwitcher|\/src\/(?:App\.tsx|workspace\/(?:database|sample|store)\.ts)/);
  const dist = new URL('../web/dist/', import.meta.url);
  assert.deepEqual(readdirSync(dist).filter((name) => name.endsWith('.html')), ['index.html']);
  assert.match(read('web/dist/index.html'), /src="\/assets\//);
});
