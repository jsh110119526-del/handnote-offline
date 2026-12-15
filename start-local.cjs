const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const siteUrl = 'http://127.0.0.1:18767/';

function isRunning() {
  return new Promise(resolve => {
    const request = http.get(`${siteUrl}health`, response => {
      response.setEncoding('utf8');
      let marker = '';
      response.on('data', data => { marker += data; });
      response.on('end', () => resolve(response.statusCode === 200 && marker === 'handnote-local'));
      response.on('error', () => resolve(false));
    });
    request.setTimeout(750, () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

async function start() {
  if (await isRunning()) return;

  const server = spawn(process.execPath, [path.join(__dirname, 'serve-local.cjs')], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  server.on('error', error => console.error(error.message));
  server.unref();

  const deadline = Date.now() + 8000;
  do {
    await delay(200);
    if (await isRunning()) return;
  } while (server.exitCode === null && Date.now() < deadline);

  throw new Error(`Could not start ${siteUrl}`);
}

start().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
