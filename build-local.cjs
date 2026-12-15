const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const dist = path.join(__dirname, 'dist');
const read = name => fs.readFileSync(path.join(dist, name), 'utf8');
const font = fs.readFileSync(path.join(dist, 'handwriting.ttf')).toString('base64');
const css = read('style.css').replace('url(handwriting.ttf)', `url(data:font/ttf;base64,${font})`) + '\n' + read('profile-editor.css');
const inline = name => `<script>${read(name).replace(/<\/script/gi, '<\\/script')}</script>`;
const referenceHash = createHash('sha256').update(fs.readFileSync(path.join(dist, 'reference-ink.js'))).digest('hex');
const declaredAtlas = read('default-alnum-style.js').match(/["']?atlasSha256["']?\s*:\s*["']([0-9a-f]{64})["']/)?.[1];
if (declaredAtlas !== referenceHash) throw new Error('Regenerate the default inference from the current reference atlas.');
const scripts = ['reference-ink.js', 'mx-ink.js', 'alnum-store.js', 'default-alnum-style.js', 'alnum-inference.js', 'profile-editor.js', 'fine-pen.js', 'app.js'];
const page = read('index.html')
  .replace('<link rel="stylesheet" href="style.css">', () => `<style>${css}</style>\n<!-- ${read('OFL.txt')} -->`)
  .replace(/  <link rel="stylesheet" href="profile-editor\.css">\r?\n/, '')
  .replace(/  <script src="(?:reference-ink|mx-ink|alnum-store|default-alnum-style|alnum-inference|profile-editor|fine-pen|app)\.js" defer><\/script>\r?\n/g, '')
  .replace('</body>', () => `${scripts.map(inline).join('\n')}\n</body>`);

const output = path.join(__dirname, '../../outputs/手写笔记网页.html');
const temporary = `${output}.tmp`;
fs.writeFileSync(temporary, page);
fs.renameSync(temporary, output);
