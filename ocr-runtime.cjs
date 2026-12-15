const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { python } = require('./mx-runtime.cjs');

function paddleRuntime() {
  const directory = path.resolve(process.env.HANDNOTE_PADDLE_DIR || path.join(__dirname, '../handnote-ai-ocr-review'));
  const interpreter = path.join(directory, 'venv', 'Scripts', 'python.exe');
  const model = path.join(directory, 'model');
  const files = ['inference.json', 'inference.pdiparams', 'inference.yml'];
  if (!fs.existsSync(interpreter) || files.some(file => !fs.existsSync(path.join(model, file)))) return null;
  return { interpreter, model };
}

function recognizePhoto(input) {
  const paddle = input.engine === 'paddle';
  const runtime = paddle ? paddleRuntime() : null;
  if (paddle && !runtime) return Promise.resolve({ error: 'paddle-missing' });
  const executable = runtime?.interpreter ?? python;
  const script = paddle ? 'paddle-ocr.py' : 'local-ocr.py';
  const unavailable = paddle ? 'paddle-failed' : 'ocr-unavailable';
  const args = ['-I', '-B', '-X', 'utf8', '-u', path.join(__dirname, script)];
  if (runtime) args.push(runtime.model);
  return new Promise(resolve => {
    const child = spawn(executable, args, {
      cwd: __dirname,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    let complete = false;
    function finish(result) {
      if (complete) return;
      complete = true;
      clearTimeout(timeout);
      resolve(result);
    }
    const timeout = setTimeout(() => {
      child.kill();
      finish({ error: 'timeout' });
    }, paddle ? 75_000 : 45_000);
    child.on('error', () => finish({ error: unavailable }));
    child.stdin.on('error', () => finish({ error: unavailable }));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 180_000) {
        child.kill();
        finish({ error: unavailable });
      }
    });
    child.on('close', code => {
      if (code !== 0) return finish({ error: unavailable });
      try {
        finish(JSON.parse(output));
      } catch {
        finish({ error: unavailable });
      }
    });
    child.stdin.end(JSON.stringify(input) + '\n');
  });
}

module.exports = { recognizePhoto };
