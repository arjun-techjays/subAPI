import { loadConfig } from './config.js';
import { createServer } from './server.js';
import { prepareSandbox, sandboxLogger } from './sandbox.js';

try {
  const config = await loadConfig();
  const removed = await prepareSandbox(config.sandboxDir);
  const app = createServer(config, { logger: sandboxLogger(config.sandboxDir) });
  const address = await app.listen();
  console.log(`SubAPI listening at http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${address.port}/v1`);
  console.log(`Sandbox: ${config.sandboxDir} (logs in logs/${removed ? `, removed ${removed} leftover work dir${removed === 1 ? '' : 's'}` : ''}). Slots: ${config.maxConcurrency}, queue: ${config.maxQueue}.`);
  console.log(`Gateway auth: ${config.apiKey ? 'enabled' : 'disabled (localhost only)'}. CLI authentication stays with each CLI.`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (error) {
  console.error(`SubAPI failed to start: ${error.message}`);
  process.exitCode = 1;
}
