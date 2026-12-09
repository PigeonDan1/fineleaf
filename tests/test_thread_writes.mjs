import assert from 'node:assert/strict';
import test from 'node:test';
import { threadWrites } from '../public/thread-writes.mjs';

test('writes are immediate, independent across threads and rolled back once on failure', async () => {
  const writes = threadWrites();
  const events = [];
  const pending = Promise.withResolvers();
  const callbacks = id => ({
    start: () => events.push('start ' + id),
    request: () => id === 'a' ? pending.promise : Promise.resolve(id),
    commit: () => events.push('commit ' + id),
    rollback: () => events.push('rollback ' + id),
  });
  const a = writes.run('a', callbacks('a'));
  assert.deepEqual(events, ['start a']);
  const epoch = writes.epoch;
  await writes.run('a', callbacks('a'));
  await writes.run('b', callbacks('b'));
  assert.ok(writes.has('a'));
  assert.ok(writes.epoch > epoch);
  pending.reject(Error('offline'));
  await a;
  assert.deepEqual(events, ['start a', 'start b', 'commit b', 'rollback a']);
  assert.equal(writes.busy, false);
});

test('responses from a closed session cannot unlock, commit or undo a new write', async () => {
  for (const outcome of ['resolve', 'reject']) {
    const writes = threadWrites();
    const old = Promise.withResolvers(), current = Promise.withResolvers();
    const obsolete = () => assert.fail('stale response applied');
    const first = writes.run('thread', {start() {}, request: () => old.promise, commit: obsolete, rollback: obsolete});
    writes.reset();
    const second = writes.run('thread', {start() {}, request: () => current.promise, commit() {}, rollback: obsolete});
    old[outcome]();
    await first;
    assert.ok(writes.has('thread'));
    current.resolve();
    await second;
    assert.equal(writes.busy, false);
  }
});

test('a failed view callback releases the lock and requests recovery once', async () => {
  for (const phase of ['start', 'commit', 'rollback']) {
    const failure = new Error(phase);
    const errors = [];
    const rolledBack = [];
    const writes = threadWrites(error => errors.push(error));
    const callbacks = {
      start() {}, commit() {}, rollback(error) { rolledBack.push(error); },
      request: () => phase === 'rollback' ? Promise.reject(Error('offline')) : Promise.resolve({}),
    };
    callbacks[phase] = () => { throw failure; };
    await writes.run('thread', callbacks);
    assert.deepEqual(errors, [failure]);
    assert.deepEqual(rolledBack, phase === 'start' ? [failure] : []);
    assert.equal(writes.busy, false);
  }
});
