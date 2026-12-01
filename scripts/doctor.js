import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig } from '../src/config.js';
import { childEnvironment } from '../src/providers.js';

const exec = promisify(execFile);
const config = await loadConfig();
let failures = 0;
for (const provider of ['codex', 'claude']) {
  const binary = config.binaries[provider];
  const options = { timeout: 10000, maxBuffer: 1024 * 1024, env: childEnvironment() };
  try {
    const { stdout: version } = await exec(binary, ['--version'], options);
    const { stdout: help } = await exec(binary, provider === 'codex' ? ['exec', '--help'] : ['--help'], options);
    const required = provider === 'codex' ? ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--json'] : ['--safe-mode', '--tools', '--strict-mcp-config', '--no-session-persistence'];
    const missing = required.filter(flag => !help.includes(flag));
    console.log(`${provider}: ${version.trim()}`);
    if (missing.length) { console.log(`  Update CLI: missing ${missing.join(', ')}`); failures++; }
    try {
      const result = await exec(binary, provider === 'codex' ? ['login', 'status'] : ['auth', 'status'], options);
      if (provider === 'codex') {
        const subscription = /ChatGPT/i.test(result.stdout + result.stderr);
        console.log(`  Authentication: ${subscription ? 'ChatGPT login detected' : 'No ChatGPT login detected; run codex login'}`);
        if (!subscription) failures++;
      } else {
        const state = JSON.parse(result.stdout);
        console.log(`  Authentication: ${state.loggedIn ? state.authMethod : 'not logged in; run claude auth login'}`);
        if (!state.loggedIn || !['claude.ai', 'oauth_token'].includes(state.authMethod)) failures++;
      }
    } catch { console.log(`  Authentication unavailable here. Run ${provider === 'codex' ? 'codex login status' : 'claude auth status'} in your terminal.`); failures++; }
  } catch { console.log(`${provider}: unavailable or timed out. Check binary path and installation.`); failures++; }
}
console.log(`Gateway: ${config.host}:${config.port}; auth ${config.apiKey ? 'enabled' : 'disabled'}; ${config.maxConcurrency} concurrent requests.`);
console.log('Doctor checks installation and login only; npm run smoke -- codex (or claude) makes a real model request.');
process.exitCode = failures ? 1 : 0;
