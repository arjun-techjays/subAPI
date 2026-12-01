import { spawn } from 'node:child_process';
import { loadConfig } from '../src/config.js';

try {
  const config = await loadConfig();
  const target = process.argv[2];
  const remotePort = Number(process.argv[3] || config.port);
  if (!target || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(target) || !Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw new Error('Usage: npm run tunnel -- user@remote-host [remote-port]');
  if (config.apiKey.length < 24) throw new Error('Set SUBAPI_API_KEY to at least 24 random characters in .env before opening a tunnel.');
  if (!['127.0.0.1', 'localhost', '0.0.0.0'].includes(config.host)) throw new Error('This SSH helper requires an IPv4 gateway bind. Set SUBAPI_HOST=127.0.0.1.');
  console.log(`Forwarding remote 127.0.0.1:${remotePort} to this machine's gateway on port ${config.port}. Start npm start separately.`);
  console.log(`Applications on the SSH host can use http://127.0.0.1:${remotePort}/v1 with your gateway API key. Ctrl+C closes the tunnel.`);
  const child = spawn('ssh', [
    '-N', '-T', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
    '-R', `127.0.0.1:${remotePort}:127.0.0.1:${config.port}`, target,
  ], { stdio: 'inherit', shell: false });
  child.on('error', error => { console.error(`Could not start SSH: ${error.message}`); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 0; });
  process.on('SIGINT', () => child.kill('SIGINT'));
  process.on('SIGTERM', () => child.kill('SIGTERM'));
} catch (error) { console.error(error.message); process.exitCode = 1; }
