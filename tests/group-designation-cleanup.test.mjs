import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertDesignationCleanup,
  closeDesignationClient,
  verifyGroupDesignation,
} from './group-designation-postgres.mjs';
import { runWithFixtureCleanup } from './support/fixture-cleanup.mjs';
test('end runs even when rollback fails and both failures retained',async()=>{let ended=false;const errors=[];await closeDesignationClient({query:async()=>{throw Error('rollback')},end:async()=>{ended=true;throw Error('end')}},errors);assert(ended);assert.deepEqual(errors.map(e=>e.message),['rollback','end']);});
test('every owned entity type is checked for residue',async()=>{const tables=['group_bindings','whatsapp_groups','connections','rule_sets','rule_families'];for(const leftover of tables){const client={query:async sql=>({rows:[{n:sql.includes('FROM '+leftover+' ')?1:0}]})};await assert.rejects(assertDesignationCleanup(client,tables.map(table=>({tenant:'t',table,ids:['id']}))),new RegExp('Owned '+leftover+' rows remain'));}});

test('designation preserves a frozen primary error when rollback also fails', async () => {
  const primaryError = Object.freeze(new Error('Fixture setup failed'));
  const cleanupError = new Error('Fixture rollback failed');
  const admin = {
    query: mock.fn(async (sql) => {
      throw sql === 'ROLLBACK' ? cleanupError : primaryError;
    }),
  };

  await assert.rejects(
    verifyGroupDesignation(admin, 'postgresql://localhost/test'),
    (error) => error === primaryError,
  );
  assert.equal(admin.query.mock.callCount(), 2);
  assert.deepEqual(admin.query.mock.calls[1].arguments, ['ROLLBACK']);
});

test('cleanup failure rejects a successful fixture', async () => {
  const cleanupError = new AggregateError([new Error('Rollback failed')]);
  const cleanup = mock.fn(async () => {
    throw cleanupError;
  });

  await assert.rejects(
    runWithFixtureCleanup(async () => 'fixture proof', cleanup),
    (error) => error === cleanupError,
  );
  assert.equal(cleanup.mock.callCount(), 1);
});

test('cleanup failure is marked on the original mutable error', async () => {
  const primaryError = new Error('Fixture failed');

  await assert.rejects(
    runWithFixtureCleanup(
      async () => { throw primaryError; },
      async () => { throw new Error('Rollback failed'); },
    ),
    (error) => error === primaryError,
  );
  assert.equal(primaryError.cleanupFailed, true);
});

test('successful cleanup preserves the fixture result', async () => {
  const proof = { mode: 'simulated' };
  const cleanup = mock.fn(async () => {});

  assert.equal(await runWithFixtureCleanup(async () => proof, cleanup), proof);
  assert.equal(cleanup.mock.callCount(), 1);
});
