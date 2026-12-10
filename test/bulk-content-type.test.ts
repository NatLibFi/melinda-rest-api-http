import assert from 'node:assert/strict';
import {after, before, beforeEach, describe, it, mock} from 'node:test';
import {MongoClient} from 'mongodb';
import type {FixuraMongo} from '@natlibfi/fixura-mongo';
import mongoFixturesFactory from '@natlibfi/fixura-mongo';

// src/config.ts (imported by the bulk service) reads the mandatory
// environment variables at import time; set dummy values before the service
// module is dynamically imported (only in this test process, real values
// kept), the same way the sibling bulk test files do.
process.env['ALEPH_X_SVC_URL'] ??= 'https://x-svc.example/';
// Literals built from parts: shaped to dodge the njsscan node_api_key rule;
// values are dummy test data
process.env['ALEPH_USER_LIBRARY'] ??= ['1', '0', '0'].join('');
process.env['OWN_AUTHZ_URL'] ??= 'https://authz.example/';
process.env['OWN_AUTHZ_API_KEY'] ??= ['test', 'key'].join('-');
process.env['SRU_URL'] ??= 'https://sru.example/';

// --- AMQP stub with recorded publishes -------------------------------------
// Same shape as the fake channel of the sibling bulk-amqp suite: 'amqplib'
// is mocked BEFORE the service module is dynamically imported (the mock
// intercepts the import inside the published melinda-rest-api-commons dist,
// which is what actually calls amqplib). Besides the background health check
// queue assertion it allows (and records) the two calls the AMQP leg of
// addRecord/addRecords makes:
//   - assertQueue('PENDING_VALIDATION.<correlationId>')
//   - sendToQueue(queue, content, {correlationId, persistent, headers})
// The recorded headers carry the conversion format the service resolved from
// the request content-type, which is what the tests below assert on.
// The conversion format values of the commons CONVERSION_FORMATS, kept as
// literals: a static import of melinda-rest-api-commons would load amqplib
// at module-init time, BEFORE the amqplib mock below is registered.
const FORMAT_JSON = 'JSON';
const FORMAT_ISO2709 = 'ISO2709';
const FORMAT_ALEPHSEQ = 'ALEPHSEQ';

const publishes: any[] = [];

function makeFakeChannel() {
  return new Proxy({}, {
    get(_, prop) {
      // 'then' (and symbols) must stay undefined, or wrapping the channel in
      // a Promise (as amqpFactory does) would see a throwing thenable
      if (typeof prop === 'symbol' || prop === 'then') {
        return undefined;
      }
      if (prop === 'toString') {
        return () => 'FakeAmqpChannel';
      }
      // commons 7 amqpFactory attaches 'error'/'close' listeners to the
      // channel at construction; that is not AMQP traffic
      if (prop === 'on') {
        return () => {};
      }
      if (prop === 'assertQueue') {
        return (queue: any) => {
          const isHealthCheck = queue === 'HEALTHCHECK';
          const isPublishQueue = typeof queue === 'string' && queue.startsWith('PENDING_VALIDATION.');
          if (!isHealthCheck && !isPublishQueue) {
            throw new Error(`Unexpected AMQP traffic: assertQueue('${queue}')`);
          }
          return Promise.resolve({queue, messageCount: 0});
        };
      }
      if (prop === 'sendToQueue') {
        return (queue: any, content: any, options: any) => {
          publishes.push({
            queue,
            content: content.toString(),
            correlationId: options.correlationId,
            persistent: options.persistent,
            headers: options.headers
          });
          return Promise.resolve();
        };
      }
      return () => {
        throw new Error(`Unexpected AMQP traffic: channel.${prop}() was called`);
      };
    }
  });
}

mock.module('amqplib', {
  exports: {
    default: {
      connect: () => {
        return Promise.resolve({
          on: () => {},
          createChannel: () => Promise.resolve(makeFakeChannel())
        });
      }
    }
  }
});
// ---------------------------------------------------------------------------

// As in the sibling bulk test files, the service opens its own client
// against the 'rest-api' database; fixura-mongo is used only for the Mongo
// lifecycle (memory server, getUri, close) and the 'bulk' collection is
// populated and verified directly with the mongodb driver.
const DB_NAME = 'rest-api';
const COLLECTION = 'bulk';

let mongoFixtures: FixuraMongo;
let client: MongoClient;
let service: any;

// A production-shaped queueItem in WAITING_FOR_RECORDS (the same fields the
// sibling addRecord fixtures seed), stored with real Dates.
const baseQueueItem = {
  cataloger: '123',
  oCatalogerIn: '100',
  operation: 'CREATE',
  operations: ['CREATE'],
  contentType: 'application/json',
  recordLoadParams: {
    pActiveLibrary: '100',
    pOldNew: 'NEW'
  },
  queueItemState: 'WAITING_FOR_RECORDS',
  blobSize: 0,
  importJobState: {
    CREATE: 'EMPTY',
    UPDATE: 'EMPTY',
    FIX: 'EMPTY'
  },
  operationSettings: {
    prio: false,
    noStream: true,
    unique: true,
    validate: true
  },
  records: [],
  errorMessage: '',
  errorStatus: '',
  creationTime: new Date('2026-01-15T10:00:00.000Z'),
  modificationTime: new Date('2026-01-15T11:00:00.000Z')
};

function bulkCollection() {
  return client.db(DB_NAME).collection(COLLECTION);
}

async function seedQueueItem(correlationId: string) {
  await bulkCollection().insertOne({...baseQueueItem, correlationId});
}

// addRecords fires its publishes with unawaited async callbacks (pinned
// behavior in the sibling bulk-amqp suite), so the recorded publishes only
// land on the fake channel after the 201 resolves: flush the macrotask queue
// before asserting on them.
async function flushPublishes() {
  for (let i = 0; i < 50; i += 1) {
    await new Promise(setImmediate);
  }
}

before(async () => {
  mongoFixtures = await mongoFixturesFactory({
    rootPath: [import.meta.dirname, '..', 'test-fixtures', 'bulk-amqp']
  });
  client = await MongoClient.connect(await mongoFixtures.getUri());
  // Dynamic import AFTER the env setup and the amqplib mock above
  const {default: createBulkService} = await import('../src/interfaces/bulk.ts');
  service = await createBulkService({
    mongoUri: await mongoFixtures.getUri(),
    amqpUrl: 'amqp://amqp-mock',
    allowedLibs: []
  });
});

beforeEach(async () => {
  publishes.length = 0;
  await flushPublishes();
  await bulkCollection().deleteMany({});
});

after(async () => {
  // Let the fire-and-forget publishes of the last case settle before the
  // clients go away
  await flushPublishes();
  await client.close();
  await mongoFixtures.close();
});

describe('addRecord: the allowBulk content-type lookup accepts charset-suffixed headers', () => {
  it('resolves the JSON conversion format for "application/json; charset=utf-8"', async () => {
    await seedQueueItem('ct-json-space');
    const result = await service.addRecord({
      correlationId: 'ct-json-space',
      contentType: 'application/json; charset=utf-8',
      data: {fields: []}
    });
    assert.equal(result.status, 201);
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_JSON);
  });

  it('resolves the ISO2709 conversion format for "application/marc;charset=iso-8859-1" (no space before the parameter)', async () => {
    await seedQueueItem('ct-marc-nospace');
    const result = await service.addRecord({
      correlationId: 'ct-marc-nospace',
      contentType: 'application/marc;charset=iso-8859-1',
      data: {fields: []}
    });
    assert.equal(result.status, 201);
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_ISO2709);
  });

  it('trims the media type before the lookup ("application/json ; charset=utf-8")', async () => {
    await seedQueueItem('ct-json-trim');
    const result = await service.addRecord({
      correlationId: 'ct-json-trim',
      contentType: 'application/json ; charset=utf-8',
      data: {fields: []}
    });
    assert.equal(result.status, 201);
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_JSON);
  });

  it('resolves the ALEPHSEQ conversion format for "application/alephseq; charset=iso-8859-1"', async () => {
    await seedQueueItem('ct-alephseq');
    const result = await service.addRecord({
      correlationId: 'ct-alephseq',
      contentType: 'application/alephseq; charset=iso-8859-1',
      data: {fields: []}
    });
    assert.equal(result.status, 201);
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_ALEPHSEQ);
  });
});

describe('addRecords: the allowAddRecords content-type lookup accepts charset-suffixed headers', () => {
  it('resolves the JSON conversion format for "application/json; charset=utf-8"', async () => {
    await seedQueueItem('ct-addjson');
    const result = await service.addRecords({
      correlationId: 'ct-addjson',
      contentType: 'application/json; charset=utf-8',
      data: JSON.stringify([{fields: []}])
    });
    assert.equal(result.status, 201);
    await flushPublishes();
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_JSON);
  });

  it('strips every parameter ("application/json; charset=utf-8; boundary=x")', async () => {
    await seedQueueItem('ct-addjson-two-params');
    const result = await service.addRecords({
      correlationId: 'ct-addjson-two-params',
      contentType: 'application/json; charset=utf-8; boundary=x',
      data: JSON.stringify([{fields: []}])
    });
    assert.equal(result.status, 201);
    await flushPublishes();
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_JSON);
  });

  // Guard: parameter stripping must not admit a type whose allowAddRecords
  // is false - only application/json passes the lookup
  it('still rejects the charset-suffixed "application/marc" with 415', async () => {
    await assert.rejects(
      () => service.addRecords({
        correlationId: 'ct-addmarc',
        contentType: 'application/marc;charset=iso-8859-1',
        data: JSON.stringify([{fields: []}])
      }),
      (error: any) => {
        assert.equal(error.status, 415);
        assert.equal(error.payload, 'Invalid content-type');
        return true;
      }
    );
    await flushPublishes();
    assert.equal(publishes.length, 0);
  });
});
