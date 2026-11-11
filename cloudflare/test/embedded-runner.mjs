// For the development machine's bundled Node 24 utility process. CI uses node --test.
export async function runEmbedded(log) {
  const tests = [];
  globalThis.__usdfanRegisterTest = (name, fn) => tests.push({ name, fn });
  await import('./gate.test.mjs');
  delete globalThis.__usdfanRegisterTest;
  let failed = 0;
  for (const entry of tests) {
    try { await entry.fn(); }
    catch (error) { failed++; log({ failed: entry.name, error: error.stack }); }
  }
  log({ tests: tests.length, passed: tests.length - failed, failed, runtime: process.version, sqlite: 'node:sqlite' });
  return failed;
}
