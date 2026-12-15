const path = require('node:path');
const { spawn } = require('node:child_process');

const python = 'C:/Program Files/WindowsApps/OpenAI.CodexPrimaryRuntime.v26-1123-915-0_26.1123.915.0_x64__3k8sg7r9htsxt/dependencies/python/python.exe';
const protocolLimit = 3_000_000;
let worker;
let pending;
let serial = 0;

function startWorker() {
  const child = spawn(python, ['-I', '-B', '-X', 'utf8', '-u', path.join(__dirname, 'mx-worker.py')], {
    cwd: __dirname,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let buffer = '';
  function stop() {
    if (worker !== child) return;
    worker = undefined;
    pending?.finish(undefined);
    child.kill();
  }
  child.on('error', stop);
  child.on('exit', stop);
  child.stdin.on('error', stop);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    if (worker !== child) return;
    buffer += chunk;
    if (buffer.length > protocolLimit) return stop();
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    if (!pending || buffer.slice(newline + 1).trim()) return stop();
    try {
      const result = JSON.parse(buffer.slice(0, newline));
      buffer = '';
      if (result.id !== pending.id) return stop();
      const { id, ...payload } = result;
      pending.finish(payload);
    } catch {
      stop();
    }
  });
  return child;
}

function requestMx(operation) {
  if (pending) return Promise.resolve(undefined);
  const child = worker || (worker = startWorker());
  const id = ++serial;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      worker = undefined;
      child.kill();
      pending?.finish(undefined);
    }, 90_000);
    pending = {
      id,
      finish(result) {
        clearTimeout(timer);
        pending = undefined;
        resolve(result);
      },
    };
    child.stdin.write(JSON.stringify({ ...operation, id }) + '\n');
  });
}

process.on('exit', () => worker?.kill());
module.exports = { requestMx, python };
