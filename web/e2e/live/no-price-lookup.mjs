import { globalAgent } from 'node:https';
import { writeFileSync } from 'node:fs';

// Fail the fixture even if the relay catches a failed external request.
const connect = globalAgent.createConnection;
globalAgent.createConnection = function (options, callback) {
  if (options.host === 'models.dev') {
    writeFileSync(process.env.HOME + '/unexpected-catalog-request', '');
    throw new Error('Unexpected external catalog request');
  }
  return connect.call(this, options, callback);
};
