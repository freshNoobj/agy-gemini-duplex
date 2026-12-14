// SPDX-License-Identifier: GPL-3.0-or-later
// @ts-check

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  WorkspaceLockBroker,
  ConcurrencyQueue,
  canonicalizeProjectPath
} from '../mcp/src/core/lock-broker.js';

test('canonicalizes Windows paths case-insensitively and detects nested conflicts', () => {
  let clock = 1000;
  const broker = new WorkspaceLockBroker({ defaultTtlMs: 10_000, now: () => clock });

  assert.equal(canonicalizeProjectPath('D:\\Work\\MyApp\\'), 'd:/work/myapp');

  const first = broker.acquire({
    projectPath: 'D:\\Work\\MyApp',
    owner: 'agy',
    channel: 'outbound-edit'
  });
  assert.equal(first.ok, true);

  // Inbound trying to write to a nested subfolder must be blocked
  const conflict = broker.acquire({
    projectPath: 'd:/work/myapp/src/components',
    owner: 'inbound',
    channel: 'inbound-mcp'
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.equal(conflict.conflict.owner, 'agy');
  }

  // Unrelated directory succeeds
  const other = broker.acquire({
    projectPath: 'D:\\Work\\OtherRepo',
    owner: 'inbound',
    channel: 'inbound-mcp'
  });
  assert.equal(other.ok, true);

  // After TTL expiry, inbound can acquire D:\Work\MyApp
  clock += 11_000;
  const afterExpiry = broker.acquire({
    projectPath: 'D:\\Work\\MyApp',
    owner: 'inbound',
    channel: 'inbound-mcp'
  });
  assert.equal(afterExpiry.ok, true);
});

test('enforces concurrency cap and 20-slot FIFO queue limit', async () => {
  const queue = new ConcurrencyQueue({ maxConcurrent: 3, maxQueueSize: 20 });
  /** @type {Array<() => void>} */
  const resolvers = [];
  /** @type {number[]} */
  const order = [];

  const tasks = [];
  for (let i = 0; i < 23; i++) {
    tasks.push(
      queue.enqueue(
        () =>
          new Promise((resolve) => {
            order.push(i);
            resolvers.push(() => resolve(i));
          })
      )
    );
  }

  assert.equal(queue.stats().activeCount, 3);
  assert.equal(queue.stats().queuedCount, 20);

  // 24th task exceeds 3 active + 20 queued and must reject immediately
  await assert.rejects(() => queue.enqueue(async () => 'overflow'), /QUEUE_FULL/);

  // Drain all tasks and verify FIFO execution order
  while (resolvers.length > 0) {
    const fn = resolvers.shift();
    if (fn) fn();
    await new Promise((r) => setImmediate(r));
  }

  const results = await Promise.all(tasks);
  assert.equal(results.length, 23);
  assert.deepEqual(
    order,
    Array.from({ length: 23 }, (_, i) => i)
  );
  assert.equal(queue.stats().activeCount, 0);
  assert.equal(queue.stats().queuedCount, 0);
});

test('shares persisted leases across broker instances via storePath', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-lock-broker-'));
  const storePath = path.join(tmpDir, 'nested', 'workspace-locks.json');
  try {
    const brokerA = new WorkspaceLockBroker({ defaultTtlMs: 60_000, storePath });
    const brokerB = new WorkspaceLockBroker({ defaultTtlMs: 60_000, storePath });

    const held = brokerA.acquire({
      projectPath: 'D:\\Work\\SharedRepo',
      owner: 'agy',
      channel: 'outbound-edit'
    });
    assert.equal(held.ok, true);
    assert.ok(fs.existsSync(storePath));

    // Instance B must observe A's lease from disk and refuse the overlapping write.
    const blocked = brokerB.acquire({
      projectPath: 'd:/work/sharedrepo',
      owner: 'inbound',
      channel: 'inbound-mcp'
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.conflict.owner, 'agy');
      assert.equal(blocked.conflict.leaseId, held.ok ? held.lease.leaseId : '');
    }
    assert.equal(brokerB.listActive().length, 1);

    // A's release is persisted; B can then acquire successfully.
    assert.equal(brokerA.release(held.ok ? held.lease.leaseId : ''), true);
    const acquired = brokerB.acquire({
      projectPath: 'D:\\Work\\SharedRepo',
      owner: 'inbound',
      channel: 'inbound-mcp'
    });
    assert.equal(acquired.ok, true);
    if (acquired.ok) assert.equal(acquired.lease.owner, 'inbound');
    assert.equal(brokerA.listActive().length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fails closed with LOCK_STORE_CORRUPTED and never clears the damaged store', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-lock-corrupt-'));
  const storePath = path.join(tmpDir, 'workspace-locks.json');
  // Truncated JSON: a half-written store must not be silently treated as "no leases".
  const damaged = '{ "leases": [ { "leaseId": "half-written", "owner": "agy"';
  try {
    fs.writeFileSync(storePath, damaged, 'utf8');
    const broker = new WorkspaceLockBroker({ defaultTtlMs: 60_000, storePath });

    assert.throws(
      () => broker.acquire({ projectPath: 'D:\\Work\\Corrupted', owner: 'agy', channel: 'outbound-edit' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'LOCK_STORE_CORRUPTED');
        return true;
      }
    );
    // Reading the shared table is fail-closed too: no misleading empty answer.
    assert.throws(
      () => broker.listActive(),
      (error) => /** @type {any} */ (error).code === 'LOCK_STORE_CORRUPTED'
    );
    assert.throws(
      () => broker.release('anything'),
      (error) => /** @type {any} */ (error).code === 'LOCK_STORE_CORRUPTED'
    );

    // The damaged file is preserved byte-for-byte and the advisory lock is released.
    assert.equal(fs.readFileSync(storePath, 'utf8'), damaged);
    assert.equal(fs.existsSync(`${storePath}.lock`), false);
    assert.equal(/** @type {any} */ (broker.lastStoreError)?.code, 'LOCK_STORE_CORRUPTED');

    // A structurally valid JSON document that is not a lease table is corrupt as well.
    fs.writeFileSync(storePath, '{"unexpected":true}', 'utf8');
    assert.throws(
      () => broker.acquire({ projectPath: 'D:\\Work\\Corrupted', owner: 'agy', channel: 'outbound-edit' }),
      (error) => /** @type {any} */ (error).code === 'LOCK_STORE_CORRUPTED'
    );
    assert.equal(fs.readFileSync(storePath, 'utf8'), '{"unexpected":true}');

    // An empty file (first initialization) is still a valid empty store.
    fs.writeFileSync(storePath, '', 'utf8');
    const empty = broker.acquire({ projectPath: 'D:\\Work\\Fresh', owner: 'agy', channel: 'outbound-edit' });
    assert.equal(empty.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(storePath, 'utf8')).length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fails closed with LOCK_STORE_CONTENTION instead of running unlocked', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-lock-contend-'));
  const storePath = path.join(tmpDir, 'workspace-locks.json');
  const lockPath = `${storePath}.lock`;
  try {
    // A live owner (this very pid) holds the advisory lockfile with a fresh mtime,
    // so neither pid-liveness nor the stale TTL may reclaim it.
    fs.writeFileSync(lockPath, `${process.pid}\n`, 'utf8');
    const broker = new WorkspaceLockBroker({
      defaultTtlMs: 60_000,
      storePath,
      storeLockMaxWaitMs: 30
    });

    const startedAt = Date.now();
    assert.throws(
      () => broker.acquire({ projectPath: 'D:\\Work\\Contended', owner: 'agy', channel: 'outbound-edit' }),
      (error) => {
        assert.equal(/** @type {any} */ (error).code, 'LOCK_STORE_CONTENTION');
        return true;
      }
    );
    assert.ok(Date.now() - startedAt >= 25, 'contention must wait for the bounded deadline');
    // No lease may have been written while the store was unlocked.
    assert.equal(fs.existsSync(storePath), false);
    // The foreign lockfile is left for its owner to clean up.
    assert.equal(fs.existsSync(lockPath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('self-heals an advisory lockfile whose owner pid is dead', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-lock-stale-'));
  const storePath = path.join(tmpDir, 'workspace-locks.json');
  const lockPath = `${storePath}.lock`;
  try {
    fs.writeFileSync(lockPath, '424242\n', 'utf8');
    const broker = new WorkspaceLockBroker({
      defaultTtlMs: 60_000,
      storePath,
      storeLockMaxWaitMs: 200,
      isProcessAlive: () => false
    });
    const res = broker.acquire({ projectPath: 'D:\\Work\\Reclaimed', owner: 'agy', channel: 'outbound-edit' });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(storePath), true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('release requires the exact leaseId and never deletes a newer lease', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-lock-release-'));
  const storePath = path.join(tmpDir, 'workspace-locks.json');
  try {
    const broker = new WorkspaceLockBroker({ defaultTtlMs: 60_000, storePath });
    const held = broker.acquire({ projectPath: 'D:\\Work\\Release', owner: 'agy', channel: 'outbound-edit' });
    assert.equal(held.ok, true);
    const leaseId = held.ok ? held.lease.leaseId : '';

    assert.equal(broker.release(''), false);
    assert.equal(broker.release('not-a-real-lease'), false);
    assert.equal(broker.release(`${leaseId}-stale`), false);
    assert.equal(broker.release(leaseId.slice(0, -1)), false);
    assert.equal(broker.listActive().length, 1);

    assert.equal(broker.release(leaseId), true);
    assert.equal(broker.listActive().length, 0);
    assert.equal(broker.release(leaseId), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
