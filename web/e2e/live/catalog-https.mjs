import { globalAgent } from 'node:https';
import { connect } from 'node:tls';

// Only the external catalog's TCP destination changes. Verify its certificate and HTTP exchange.
const original = globalAgent.createConnection;
globalAgent.createConnection = function (options, callback) {
  if (options.host === 'models.dev') {
    return connect({
      host: '127.0.0.1',
      port: Number(process.env.CATALOG_FIXTURE_PORT),
      servername: 'models.dev',
    });
  }
  return original.call(this, options, callback);
};
