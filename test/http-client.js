import http from 'node:http';
import { Duplex, PassThrough, Readable } from 'node:stream';

// Exercise Node's actual HTTP parser, request/response objects, and disconnects
// over an in-memory duplex pair. This also works in sandboxes that prohibit ports.
export function createHttpClient(server) {
  return (url, options = {}) => new Promise((resolve, reject) => {
    const upstream = new PassThrough();
    const downstream = new PassThrough();
    const client = Duplex.from({ readable: downstream, writable: upstream });
    const socket = Duplex.from({ readable: upstream, writable: downstream });
    for (const stream of [client, socket]) {
      stream.setTimeout = () => stream;
      stream.setNoDelay = () => stream;
      stream.setKeepAlive = () => stream;
      stream.on('error', () => {});
    }
    client.on('close', () => socket.destroy());
    socket.on('close', () => client.destroy());
    server.emit('connection', socket);
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => client;
    const req = http.request(url, {
      method: options.method || 'GET', headers: options.headers,
      signal: options.signal, agent,
    }, response => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      const noBody = [204, 304].includes(response.statusCode);
      if (noBody) response.resume();
      resolve(new Response(noBody ? null : Readable.toWeb(response), { status: response.statusCode, headers }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}
