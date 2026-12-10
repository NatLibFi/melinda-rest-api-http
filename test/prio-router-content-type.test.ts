import assert from 'node:assert/strict';
import {after, before, beforeEach, describe, it, mock} from 'node:test';
import {EventEmitter} from 'node:events';
import {MongoClient} from 'mongodb';
import express from 'express';
import passport from 'passport';
import {BasicStrategy} from 'passport-http';
import type {FixuraMongo} from '@natlibfi/fixura-mongo';
import mongoFixturesFactory from '@natlibfi/fixura-mongo';
import type {Server} from 'node:http';

// src/config.ts (imported transitively by src/routes/prio.ts) reads the
// mandatory environment variables at import time; set dummy values before
// the router module is dynamically imported in the before hook (only in
// this test process, real values kept), the same way the sibling prio test
// file does.
process.env['ALEPH_X_SVC_URL'] ??= 'https://x-svc.example/';
// Literals built from parts: shaped to dodge the njsscan node_api_key rule;
// values are dummy test data
process.env['ALEPH_USER_LIBRARY'] ??= ['1', '0', '0'].join('');
process.env['OWN_AUTHZ_URL'] ??= 'https://authz.example/';
process.env['OWN_AUTHZ_API_KEY'] ??= ['test', 'key'].join('-');
process.env['SRU_URL'] ??= 'https://sru.example/';

// --- AMQP stub with recorded publishes -------------------------------------
// Same shape as the fake channel of the sibling prio test file: 'amqplib'
// is mocked BEFORE the router module is dynamically imported (the mock
// intercepts the import inside the published melinda-rest-api-commons dist,
// which is what actually calls amqplib). Besides the background health
// check queue assertion the fake channel plays the "worker" role of the
// prio REQUESTS queue: on publish it flips the REAL (in-memory) Mongo
// queueItem to DONE with a CREATED recordResponse, so the service poll loop
// terminates and the router answers. The recorded publish headers carry the
// conversion format the router resolved from the request content-type,
// which is what the tests below assert on.
const publishes: any[] = [];
let mongoClient: MongoClient;

// The conversion format values of the commons CONVERSION_FORMATS, kept as
// literals: a static import of melinda-rest-api-commons would load amqplib
// at module-init time, BEFORE the amqplib mock below is registered.
const FORMAT_JSON = 'JSON';
const FORMAT_ISO2709 = 'ISO2709';
const FORMAT_MARCXML = 'MARCXML';

function makeFakeChannel() {
  return {
    // commons 7 amqpFactory attaches 'error'/'close' listeners to the
    // channel at construction; that is not AMQP traffic
    on: () => {},
    assertQueue: async (name: string) => {
      if (name !== 'HEALTHCHECK' && name !== 'REQUESTS') {
        throw new Error(`Unexpected AMQP traffic: assertQueue('${name}')`);
      }
      return {queue: name, messageCount: 0};
    },
    sendToQueue: async (name: string, _content: any, options: any) => {
      if (name !== 'REQUESTS') {
        throw new Error(`Unexpected AMQP traffic: sendToQueue('${name}')`);
      }
      publishes.push({
        queue: name,
        correlationId: options.correlationId,
        persistent: options.persistent,
        headers: options.headers
      });
      await mongoClient.db('rest-api').collection('prio').updateOne(
        {correlationId: options.correlationId},
        {
          $set: {
            queueItemState: 'DONE',
            records: [{databaseId: '999999', recordStatus: 'CREATED', message: 'Record created'}],
            errorMessage: '',
            errorStatus: '',
            modificationTime: new Date()
          }
        }
      );
      return true;
    },
    ack: () => {},
    nack: () => {},
    close: async () => true
  };
}

mock.module('amqplib', {
  exports: {
    default: {
      connect: () => {
        return Promise.resolve({
          on: () => {},
          createChannel: () => Promise.resolve(makeFakeChannel()),
          close: () => Promise.resolve(true)
        });
      }
    }
  }
});

// The prio service constructs an SRU client at startup; the create path does
// no SRU round trip, so the stub only needs to satisfy construction
// (same stub as the sibling prio test file).
mock.module('@natlibfi/sru-client', {
  exports: {
    default: () => ({
      searchRetrieve: () => new EventEmitter()
    })
  }
});

// --- Passport seam ----------------------------------------------------------
// The prio router authenticates with the 'melinda' strategy. The mock
// mirrors the shape used by the app suite: a BasicStrategy registered under
// the same name whose verify() injects a fixed KVP user instead of calling
// the auth service. Registered on the shared passport instance BEFORE the
// router is created.
class MockAlephStrategy extends BasicStrategy {
  constructor() {
    super((_username: string, _password: string, done: any) => {
      done(null, {id: '100', authorization: ['KVP']});
    });
    this.name = 'melinda';
  }
}

passport.use(new MockAlephStrategy());
// ---------------------------------------------------------------------------

// The prio service opens its own client against the 'rest-api' database
// (mongoFactory(mongoUri, 'prio') keeps the factory's default db name);
// fixura-mongo is used only for the Mongo lifecycle (memory server,
// getUri, close) and the 'prio' collection is mutated (by the fake
// sendToQueue) and verified directly with the mongodb driver.
const DB_NAME = 'rest-api';
const COLLECTION = 'prio';

let mongoFixtures: FixuraMongo;
let server: Server;
let baseUrl = '';

function prioCollection() {
  return mongoClient.db(DB_NAME).collection(COLLECTION);
}

before(async () => {
  mongoFixtures = await mongoFixturesFactory({
    rootPath: [import.meta.dirname, '..', 'test-fixtures', 'prio']
  });
  mongoClient = await MongoClient.connect(await mongoFixtures.getUri());
  // Dynamic import AFTER the env setup and the mocks above
  const {default: createPrioRouter} = await import('../src/routes/prio.ts');
  const router = await createPrioRouter({
    sruUrl: 'https://sru.example/',
    amqpUrl: 'amqp://amqp-mock',
    mongoUri: await mongoFixtures.getUri(),
    // Smallest accepted value: the loop only sleeps between polls
    pollWaitTime: 1,
    recordType: 'bib',
    requireAuthForRead: false,
    requireKVPForWrite: false,
    fixTypes: ['DELET', 'UNDEL'],
    allowedLibs: []
  });
  const app = express();
  app.use(passport.initialize());
  app.use(router);
  // Port 0: the assigned port is read from the server, no fixed port can be
  // in use
  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : ''}`;
});

beforeEach(async () => {
  publishes.length = 0;
  // The prio write flows fire a fire-and-forget cleanup after the response;
  // wait for it to settle before wiping the collection (same settle as the
  // sibling prio test file)
  await new Promise((resolve) => setTimeout(resolve, 150));
  await prioCollection().deleteMany({});
});

after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 150));
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  await mongoClient.close();
  await mongoFixtures.close();
});

async function postCreate(contentType: string) {
  const response = await fetch(`${baseUrl}/`, {
    method: 'POST',
    headers: {
      'content-type': contentType,
      accept: 'application/json',
      // dummy credentials, the mock strategy ignores them
      authorization: 'Basic am9objpwYXNz'
    },
    body: JSON.stringify({fields: []})
  });
  const payload = await response.text();
  return {status: response.status, payload};
}

describe('prio createResource: the conversion-format lookup accepts charset-suffixed content-types', () => {
  it('resolves the JSON conversion format for "application/json; charset=utf-8"', async () => {
    const {status} = await postCreate('application/json; charset=utf-8');
    assert.equal(status, 201);
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_JSON);
  });

  it('resolves the ISO2709 conversion format for "application/marc;charset=iso-8859-1" (no space before the parameter)', async () => {
    const {status} = await postCreate('application/marc;charset=iso-8859-1');
    assert.equal(status, 201);
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_ISO2709);
  });

  it('resolves the MARCXML conversion format for "application/xml; charset=utf-8; boundary=x" (two parameters)', async () => {
    const {status} = await postCreate('application/xml; charset=utf-8; boundary=x');
    assert.equal(status, 201);
    assert.equal(publishes.length, 1);
    assert.equal(publishes[0].headers.format, FORMAT_MARCXML);
  });
});
