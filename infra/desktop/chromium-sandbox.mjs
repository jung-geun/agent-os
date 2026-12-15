import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const directory = await mkdtemp('/tmp/agent-os-chromium-qualify-');
const child = spawn('/usr/bin/chromium', [
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-component-update',
  '--disable-sync', '--password-store=basic', '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0', `--user-data-dir=${directory}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
let diagnostic = '';
child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-4096); });
const closed = new Promise(resolve => child.once('close', resolve));
let spawnError;
child.once('error', error => { spawnError = error; });
function killGroup(signal) {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
let socket;
let success = false;
const pending = new Map();
let sequence = 0;
function command(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
const watchdog = setTimeout(() => { killGroup('SIGKILL'); process.stderr.write('chromium_qualification_timeout\n' + diagnostic); process.exit(1); }, 15000);
try {
  let port;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (spawnError || child.exitCode !== null || child.signalCode !== null) throw new Error('chromium_start_failed');
    try { port = Number((await readFile(join(directory, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); break; } catch {}
    await delay(50);
  }
  if (!port) throw new Error('chromium_debugging_unavailable');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((entry) => entry.type === 'page');
  if (!page) throw new Error('chromium_page_unavailable');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      if (message.error) request.reject(new Error('chromium_protocol_failed'));
      else request.resolve(message.result);
    }
  };
  await command('Page.enable');
  await command('Page.navigate', { url: 'chrome://sandbox/' });
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await command('Runtime.evaluate', {
      expression: `JSON.stringify(Array.from(document.querySelectorAll('tr')).map(r => Array.from(r.querySelectorAll('td')).map(c => c.textContent.trim())))`,
      returnByValue: true,
    });
    const rows = JSON.parse(result.result.value ?? '[]');
    const yes = (label) => rows.some(([name, value]) => name === label && value === 'Yes');
    const namespace = yes('Namespace sandbox') || rows.some(([name, value]) => name === 'Layer 1 Sandbox' && value === 'Namespace');
    if (namespace && yes('PID namespaces') && yes('Network namespaces') && yes('Seccomp-BPF sandbox')) { success = true; break; }
    await delay(50);
  }
  if (!success) throw new Error('chromium_sandbox_not_active');
} catch (error) {
  process.stderr.write(`${error.message}\n${diagnostic}`);
  process.exitCode = 1;
} finally {
  socket?.close();
  killGroup('SIGTERM');
  await Promise.race([closed, delay(1500)]);
  killGroup('SIGKILL');
  await closed;
  clearTimeout(watchdog);
  await rm(directory, { recursive: true, force: true });
}
if (!success) process.exit(1);
console.log(JSON.stringify({ sandbox: true, namespace: true, seccomp: true }));
