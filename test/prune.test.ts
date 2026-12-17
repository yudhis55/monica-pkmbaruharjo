import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/core/db/store.ts';
import { openDb, type Db } from '../src/core/db/db.ts';

/**
 * Pembersihan tabel yang tumbuh tanpa batas:
 * - proxy_pool: entri yang terakhir diuji > 3 hari lalu dibuang.
 * - sync_run  : riwayat run > 7 hari lalu dibuang, kecuali run terakhir.
 */
async function freshStore(): Promise<{ store: Store; raw: Db }> {
  const dir = mkdtempSync(join(tmpdir(), 'monev-prune-'));
  const sqlitePath = join(dir, 'test.db');
  // Koneksi kedua (bukan `(store as any).db`): dipakai untuk memundurkan stempel waktu
  // yang tidak bisa diatur lewat API publik Store.
  const store = await Store.open({ sqlitePath });
  const raw = await openDb({ sqlitePath });
  return { store, raw };
}

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

async function countRows(raw: Db, table: string): Promise<number> {
  const row = await raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get<{ n: number }>();
  return Number(row?.n ?? 0);
}

test('proxy lebih tua dari 3 hari dibuang, yang baru bertahan', async () => {
  const { store, raw } = await freshStore();
  await store.saveProxyResult({ addr: '10.0.0.1:80', scheme: 'http', cryptoOk: true, dataOk: true, latencyMs: 100 });
  await store.saveProxyResult({ addr: '10.0.0.2:80', scheme: 'http', cryptoOk: true, dataOk: true, latencyMs: 200 });
  await store.saveProxyResult({ addr: '10.0.0.3:80', scheme: 'http', cryptoOk: false, dataOk: false, latencyMs: null });
  await raw.prepare('UPDATE proxy_pool SET last_checked = ? WHERE addr = ?').run([daysAgo(4), '10.0.0.1:80']);
  await raw.prepare('UPDATE proxy_pool SET last_checked = ? WHERE addr = ?').run([daysAgo(4), '10.0.0.3:80']);

  const pruned = await store.pruneProxies();
  assert.equal(pruned, 2, 'dua entri tua harus terbuang');
  const stats = await store.proxyStats();
  assert.equal(stats.total, 1);
  assert.equal(stats.dataOk, 1, 'hanya entri baru yang tersisa');
  await raw.close(); await store.close();
});

test('proxy yang dulu lolos (data_ok = 1) tetapi basi ikut dibuang', async () => {
  const { store, raw } = await freshStore();
  await store.saveProxyResult({ addr: '10.0.0.9:80', scheme: 'http', cryptoOk: true, dataOk: true, latencyMs: 90 });
  await raw.prepare('UPDATE proxy_pool SET last_checked = ? WHERE addr = ?').run([daysAgo(4), '10.0.0.9:80']);

  assert.equal(await store.pruneProxies(), 1);
  assert.equal((await store.proxyStats()).dataOk, 0);
  await raw.close(); await store.close();
});

test('proxy tanpa last_checked ikut dibuang', async () => {
  const { store, raw } = await freshStore();
  await store.saveProxyResult({ addr: '10.0.0.10:80', scheme: 'http', cryptoOk: false, dataOk: false });
  await raw.prepare('UPDATE proxy_pool SET last_checked = NULL WHERE addr = ?').run(['10.0.0.10:80']);

  assert.equal(await store.pruneProxies(), 1);
  assert.equal(await countRows(raw, 'proxy_pool'), 0);
  await raw.close(); await store.close();
});

test('riwayat run lebih tua dari 7 hari dibuang, yang baru bertahan', async () => {
  const { store, raw } = await freshStore();
  const old = await store.startRun();
  await store.finishRun(old, { status: 'ok' });
  await raw.prepare('UPDATE sync_run SET started_at = ? WHERE id = ?').run([daysAgo(10), old]);

  const recent = await store.startRun();
  await store.finishRun(recent, { status: 'ok' });

  // finishRun(recent) sudah memicu pruneRuns: run tua hilang, run baru tinggal.
  assert.equal(await countRows(raw, 'sync_run'), 1);
  assert.equal((await store.lastRun())?.id, recent);
  await raw.close(); await store.close();
});

test('run terakhir tetap disimpan walau umurnya lebih dari 7 hari', async () => {
  const { store, raw } = await freshStore();
  const older = await store.startRun();
  await store.finishRun(older, { status: 'ok' });
  await raw.prepare('UPDATE sync_run SET started_at = ? WHERE id = ?').run([daysAgo(10), older]);

  const last = await store.startRun();
  await store.finishRun(last, { status: 'ok' });
  await raw.prepare('UPDATE sync_run SET started_at = ? WHERE id = ?').run([daysAgo(9), last]);

  // Tanpa pengecualian run terakhir, "terakhir sinkron" di UI akan jadi "belum pernah".
  assert.equal(await store.pruneRuns(), 0);
  assert.equal((await store.lastRun())?.id, last);
  assert.equal(await countRows(raw, 'sync_run'), 1);
  await raw.close(); await store.close();
});
