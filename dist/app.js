const byId = id => document.getElementById(id);
const notes = byId('notes');
const glyphMode = byId('glyph-mode');
const profileSelect = byId('ink-profile');
const finePenToggle = byId('fine-pen-toggle');
const alnumToggle = byId('profile-alnum-use');
const inferToggle = byId('profile-alnum-infer');
const photoProfiles = new Set();
const paper = byId('note-canvas');
const pen = paper.getContext('2d');
const sourceCanvas = byId('reference-canvas');
const sample = [
  '第八章 边际革命中的英国',
  '  兴起',
  '    1871—1874：杰文斯、门格尔、瓦尔拉斯',
  '    古典价值论受质疑，水钻悖论',
  '    主观效用＋边际分析＋理性选择',
  '    研究重心转向个体选择与资源配置',
  '  杰文斯',
  '    1871《政治经济学理论》',
  '    最后效用程度：最后一单位带来的额外满足',
  '    继续劳动的额外痛苦＝新增产品的效用时停止',
  '  威克斯蒂德',
  '    边际生产力分配论',
  '    生产要素按边际贡献取得报酬'
].join('\n');
const fontFamily = 'Handnote, "STXingkai", "华文行楷", KaiTi, "Segoe UI Emoji", serif';
const emojiFamily = '"Segoe UI Emoji", "Apple Color Emoji", sans-serif';
const han = /^(?:\p{Unified_Ideograph}|[〇\uF900-\uFA6D\uFA70-\uFAD9\u{2F800}-\u{2FA1D}])$/u;
const emoji = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u;
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const draftKey = 'handnote-draft-v1';
const profileKey = 'handnote-selected-profile-v1';
const localOrigin = 'http://127.0.0.1:18767';
const inkColors = { black: [32, 29, 25], blue: [25, 44, 61] };
const glyphKey = 'handnote-glyphs-v1';
const glyphs = new Map();
const tonedAtlases = new WeakMap();
const paperCache = new Map();
const columns = [32, 488, 732, 970, 1180, 1370];
const sizes = [54, 55, 49, 43, 39, 36];
let referenceAtlas = null;
let mxAtlas = null;
let generatedGlyphs = new Map();
let generatedAlnum = new Map();
let alnumStorageProblem = false;
let alnumAppearance = 0;
let renderedInferenceStyle = null;
let inferenceUnavailable = false;
let inferencePending = false;
let inferenceTicket = 0;
const inferenceStyles = new Map();
const inferenceFallbacks = new Set();
let renderedText = '';
let renderedMode = 'mx';
let renderedProfile = 'default';
let renderedFromPhoto = false;
let renderedRevision = -1;
let revision = 0;
let running = false;
let pages = [];
let current = 0;
let reference = null;
let photoAngle = 0;
let photoSurface = null;
let selection = null;
let pointerStart = null;
let downloadUrl = null;

function rng(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function setFont(size, character = '') {
  pen.font = size + 'px ' + (emoji.test(character) ? emojiFamily : fontFamily);
}

function resolveGlyph(character) {
  if (renderedMode !== 'legacy') {
    const base = String.fromCodePoint(character.codePointAt(0));
    const sample = alnumToggle.checked && renderedProfile === profileSelect.value && generatedAlnum.get(character);
    if (sample) return {kind: 'alnum', sample};
    if (inferToggle.checked && renderedProfile === profileSelect.value && inferenceAllowed(renderedProfile) &&
        renderedInferenceStyle && /^[A-Za-z0-9]$/.test(character)) {
      return {kind: 'alnum-inferred'};
    }
    const tile = generatedGlyphs.get(base);
    return han.test(base) && tile ? { kind: 'mx', tile } : null;
  }
  const saved = glyphs.get(character);
  if (saved) return { kind: 'saved', saved };
  const forms = referenceAtlas && sampleInk.glyphs[character];
  if (forms) return { kind: 'sample', forms };
  const tile = mxAtlas && mxInk.glyphs[character];
  return tile ? { kind: 'mx', tile } : null;
}

function measuredLines(content, size, limit) {
  const lines = [];
  let characters = [];
  let width = 0;
  for (const { segment: character } of graphemes.segment(content)) {
    setFont(size, character);
    const glyph = resolveGlyph(character);
    let advance;
    if (glyph?.kind === 'saved') {
      advance = size * .92;
    } else if (glyph?.kind === 'sample') {
      const [, , width, height] = glyph.forms[0];
      advance = Math.min(size * .93, Math.max(size * .34, width * size * .96 / height));
    } else if (glyph?.kind === 'mx') {
      advance = Math.min(.93, Math.max(.34, glyph.tile.inkWidth / 100)) * size;
    } else {
      advance = Math.max(pen.measureText(character).width, size * .24);
    }
    if (characters.length && width + advance > limit) {
      lines.push({ characters, width });
      characters = [];
      width = 0;
    }
    characters.push({ character, advance, glyph });
    width += advance + size * .065;
  }
  if (characters.length) lines.push({ characters, width });
  return lines;
}

function portraitPages(text) {
  const result = [{ rows: [], edges: [] }];
  const rows = [];
  for (const raw of text.trimEnd().split('\n')) {
    const full = raw.replace(/\t/g, '  ');
    if (!full.trim()) {
      rows.push({ empty: true, height: 31 });
      continue;
    }
    const level = Math.min(5, Math.ceil(full.match(/^[ \u3000]*/)[0].length / 2));
    const x = 95 + level * 41;
    const size = rows.length ? 42 : 51;
    for (const line of measuredLines(full.trimStart(), size, paper.width - x - 86)) {
      rows.push({ ...line, x, size, height: Math.round(size * 1.54) });
    }
  }
  let top = 94;
  for (const row of rows) {
    if (top + row.height > paper.height - 80 && !row.empty) {
      result.push({ rows: [], edges: [] });
      top = 94;
    }
    if (!row.empty) result.at(-1).rows.push({ ...row, y: top + row.size });
    top += row.height;
  }
  return result;
}

function readOutline(text) {
  const input = text.split('\n').map(raw => {
    const line = raw.replace(/\t/g, '  ');
    return {
      indent: Math.ceil(line.match(/^[ \u3000]*/)[0].length / 2),
      content: line.trim().replace(/^(?:[-*•]\s+|#{1,6}\s+)/, ''),
    };
  }).filter(row => row.content);
  if (!input.length) return null;

  const root = { text: input[0].content, depth: 0, children: [] };
  const path = [root];
  const indentBase = input.slice(1).some(row => row.indent === 0) ? 1 : 0;
  for (const { indent, content } of input.slice(1)) {
    const depth = Math.min(5, path.length, Math.max(1, indent + indentBase));
    const node = { text: content, depth, children: [] };
    path.length = depth;
    path.at(-1).children.push(node);
    path.push(node);
  }
  return root;
}

function outlineEntries(root) {
  const entries = [];

  function visit(node, parents) {
    const { depth, text, children } = node;
    let size = sizes[depth];
    const x = columns[depth];
    const limit = children.length ? columns[depth + 1] - x - 39 : paper.width - x - 47;
    if (children.length && text.length <= 15) {
      const width = measuredLines(text, size, Infinity)[0].width;
      if (width > limit) size = Math.max(Math.round(size * .73), Math.floor(size * (limit - 3) / width));
    }
    const label = { x, size, depth };
    const lines = measuredLines(text, size, limit);
    if (!children.length) {
      for (const line of lines) entries.push({ parents, label, line });
      return;
    }

    label.lines = lines.slice(0, 3);
    const ancestors = [...parents, label];
    if (lines.length > 3) {
      const continuation = { x: columns[depth + 1], size, depth: depth + 1 };
      const remaining = lines.slice(3).flatMap(line => line.characters.map(item => item.character)).join('');
      for (const line of measuredLines(remaining, size, paper.width - continuation.x - 47)) {
        entries.push({ parents: ancestors, label: continuation, line });
      }
    }
    for (const child of children) visit(child, ancestors);
  }
  visit(root, []);
  return entries;
}

function pageTree(entries) {
  const nodes = new Map();
  let root;
  for (const { parents, label, line } of entries) {
    let parent = null;
    for (const item of [...parents, label]) {
      if (!nodes.has(item)) {
        const node = { ...item, lines: item.lines || [], children: [] };
        nodes.set(item, node);
        if (parent) parent.children.push(node);
        else root = node;
      }
      parent = nodes.get(item);
    }
    parent.lines.push(line);
  }

  function measure(node) {
    node.lineHeight = Math.round(node.size * 1.31);
    node.gap = node.depth === 0 ? 45 : 6;
    node.childrenHeight = 0;
    for (const child of node.children) node.childrenHeight += measure(child) + node.gap;
    if (node.children.length) node.childrenHeight -= node.gap;
    node.height = Math.max(node.lineHeight * node.lines.length + 5, node.childrenHeight);
    return node.height;
  }
  measure(root);
  return root;
}

function placeTree(root) {
  const result = { rows: [], edges: [] };
  function place(node, top) {
    const center = top + node.height / 2;
    const labelTop = center - node.lineHeight * node.lines.length / 2;
    node.lines.forEach((line, index) => result.rows.push({
      ...line, x: node.x, y: labelTop + index * node.lineHeight + node.lineHeight * .76, size: node.size,
    }));
    const textWidth = Math.max(...node.lines.map(line => line.width));
    let childTop = center - node.childrenHeight / 2;
    for (const child of node.children) {
      const childCenter = childTop + child.height / 2;
      result.edges.push({
        x1: Math.max(node.x + textWidth + 6, Math.min(child.x - 80, node.x + (child.x - node.x) * .65)),
        x2: child.x - 13,
        y1: center + Math.max(-19, Math.min(19, (childCenter - center) * .12)),
        y2: childCenter,
      });
      place(child, childTop);
      childTop += child.height + node.gap;
    }
  }
  place(root, (paper.height - root.height) / 2);
  return result;
}

function landscapePages(text) {
  const root = readOutline(text);
  if (!root) return [{ rows: [], edges: [] }];
  const result = [];
  let entries = [];
  for (const entry of outlineEntries(root)) {
    const next = pageTree([...entries, entry]);
    if (entries.length && next.height > paper.height - 92) {
      result.push(placeTree(pageTree(entries)));
      entries = [];
    }
    entries.push(entry);
  }
  result.push(placeTree(pageTree(entries)));
  return result;
}

function render(content = renderedText) {
  renderedText = content;
  const landscape = byId('layout').value === 'tree';
  const width = landscape ? 1672 : 1240;
  const height = landscape ? 941 : 1754;
  if (paper.width !== width || paper.height !== height) {
    paper.width = width;
    paper.height = height;
  }
  paper.classList.toggle('portrait', !landscape);
  const normalized = content.replace(/\r\n?/g, '\n');
  pages = landscape ? landscapePages(normalized) : portraitPages(normalized);
  current = 0;
  drawPage();
}

const fallbackReasons = {
  'page-origin': '请用一键启动器打开本机网页',
  origin: '本机服务拒绝了请求来源，请刷新本机网页后重试',
  host: '请求未到达正确的本机地址',
  transport: '浏览器未能连接本机服务',
  timeout: '本机请求超时', redirect: '本机请求遇到跳转',
  response: '本机返回的内容格式异常', worker: '本机字形工作进程未完成', http: '本机服务请求失败',
  font: '已启用的本机结构字体都缺这个字', structure: '本机结构字体只给出了空白或缺字字形',
  model: '本机模型不可用', image: '模型未生成有效笔画', provenance: '返回的字形来源无法核验',
  service: '本机生成服务不可用', busy: '本机生成服务繁忙或达到频率上限', decode: '字形图片无法读取',
  profile: '所选笔迹档案不可用',
};

function canExport() {
  return !running && !inferencePending && renderedRevision === revision && renderedText === notes.value && renderedMode === glyphMode.value &&
    (renderedMode === 'legacy' || renderedProfile === profileSelect.value) && !!pages[current]?.rows.length;
}

function updateExport() {
  byId('download').disabled = !canExport();
}

function setDirty() {
  revision++;
  try { sessionStorage.setItem(draftKey, notes.value); } catch { /* Draft stays in the editor. */ }
  byId('mx-report').hidden = true;
  byId('alnum-report').hidden = true;
  byId('render-status').textContent = running ? '已保留修改，当前任务结束后可重新生成。' : '内容已修改，点生成更新预览。';
  updateExport();
}

function drawLegacy() {
  renderedMode = 'legacy';
  renderedFromPhoto = false;
  renderedRevision = revision;
  generatedGlyphs = new Map();
  byId('mx-report').hidden = true;
  byId('alnum-report').hidden = true;
  render(notes.value);
  byId('render-status').textContent = notes.value.trim() ? '已生成 ' + pages.length + ' 页' : '请先输入文字或识别一张图片。';
}

async function localPost(route, body, timeout = 95_000) {
  if (location.origin !== localOrigin) return { error: 'page-origin' };
  let response;
  try {
    // Preserve the exact Origin required by the loopback server in Firefox.
    // Only the loopback origin is sent as the referrer, never the page path.
    response = await fetch(route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), mode: 'same-origin', cache: 'no-store',
      referrerPolicy: 'strict-origin', redirect: 'manual', signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    return { error: error.name === 'TimeoutError' || error.name === 'AbortError' ? 'timeout' : 'transport' };
  }
  if (response.type === 'opaqueredirect' || response.redirected) return { error: 'redirect' };
  let data;
  try {
    data = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
  } catch {
    return { error: 'response', httpStatus: response.status };
  }
  return response.ok ? data : {
    error: response.status === 429 ? 'busy' : data.error || 'http',
    httpStatus: response.status,
  };
}

function localFailureText(reason, status) {
  const text = Object.hasOwn(fallbackReasons, reason) ? fallbackReasons[reason] : fallbackReasons.service;
  return Number.isInteger(status) && status >= 400 && status <= 599 ? `${text}（HTTP ${status}）` : text;
}

async function requestGlyphs(chars, profileId) {
  const data = await localPost('/api/mx-glyphs', { chars, profileId });
  if (data.error) {
    const reasons = ['busy', 'profile', 'page-origin', 'origin', 'host', 'timeout', 'transport', 'redirect', 'response', 'worker'];
    return { reason: reasons.includes(data.error) ? data.error : 'http', httpStatus: data.httpStatus };
  }
  if (data.profileId !== profileId || !data.glyphs || !Number.isFinite(data.elapsedMs)) return { reason: 'response' };
  return data;
}

const referencePolicies = { 'default-v1': '默认 v1', 'photo-v1': '照片 v1', 'photo-v2': '照片 v2' };

function validateReference(reference, profileId) {
  if (!reference || typeof reference.name !== 'string' || !reference.name.trim() ||
      !Object.hasOwn(referencePolicies, reference.policy) ||
      (reference.policy === 'default-v1') !== (profileId === 'default')) return null;
  const { name, savedSamples, usedSamples, policy, excludedSamples } = reference;
  if (![savedSamples, usedSamples, excludedSamples].every(Number.isSafeInteger) ||
      usedSamples < 1 || excludedSamples < 0 || savedSamples < usedSamples + excludedSamples) return null;
  return { name, savedSamples, usedSamples, policy, excludedSamples };
}

function showMxReport(results, elapsed, profileId, profileName, reference, strict) {
  let generated = 0;
  let cached = 0;
  let trial = 0;
  let unsaved = 0;
  const fallback = [];
  const detail = [];
  for (const [char, entry] of results) {
    const structure = Object.hasOwn(contentFaces, entry.structure) ? ` · 结构输入 ${contentFaces[entry.structure]}` : '';
    if (entry.status === 'generated') {
      generated++;
      if (entry.cacheSaved === false) unsaved++;
      detail.push(`${char}　MX-Font 本次生成${entry.cacheSaved === false ? '（缓存写入失败）' : ''}${structure}`);
    } else if (entry.status === 'cache') {
      cached++;
      if (entry.source === 'trial') trial++;
      detail.push(`${char}　MX-Font ${entry.source === 'trial' ? '试跑缓存' : '本机缓存'}${structure}`);
    } else {
      const why = localFailureText(entry.reason, entry.httpStatus);
      const entryText = `${char} U+${char.codePointAt(0).toString(16).toUpperCase()}（${why}）`;
      fallback.push(entryText);
      detail.push(`${char}　${strict ? '未生成' : '替代字体'} · ${why}`);
    }
  }
  const verified = generated + cached > 0;
  let profileReport = '';
  if (verified && reference) {
    const { name, savedSamples, usedSamples, policy, excludedSamples } = reference;
    const excluded = excludedSamples ? `，未参与 ${excludedSamples} 个` : '';
    const saved = policy === 'default-v1' ? '' : `（已保存 ${savedSamples} 个${excluded}）`;
    profileReport = ` · 实际使用「${name}」 · 参考 ${usedSamples} 个${saved} · ${referencePolicies[policy]}`;
  } else if (verified) {
    profileReport = ` · 所选档案「${profileName}」 · 当前结果无法核对参考样字数`;
  }
  byId('mx-report').hidden = false;
  byId('mx-summary').textContent = `不同汉字 ${results.size} 个 · 新生成 ${generated} · 缓存 ${cached}（试跑 ${trial}） · ${strict ? '未完成' : '替代'} ${fallback.length} · 本机处理 ${(elapsed / 1000).toFixed(2)} 秒` +
    (unsaved ? ` · ${unsaved} 个未写入缓存` : '') + profileReport;
  const help = byId('mx-reference-help');
  help.hidden = profileId === 'default' || !results.size;
  if (!help.hidden) {
    const opening = reference && reference.usedSamples < 12 ? '参与的样字较少。' : '';
    help.textContent = opening + '补样时选边界完整、笔画清楚、结构多样的单字，避开邻字、连笔断口和纸上线条。新字的笔画和结构仍可能与照片有差异。';
  }
  byId('mx-fallback').textContent = !fallback.length ? '' : strict
    ? `未生成：${fallback.join('、')}。严格版已停止预览和导出。` :
      `替代字：${fallback.join('、')}。志莽行或系统字体缺字时可能显示占位符。`;
  byId('mx-details').textContent = detail.join('\n');
}

const contentFaces = { '宋体': '宋体', '宋体扩展 G': '宋体扩展 G', '宋体扩展 B': '宋体扩展 B' };

function trustedMxGlyph(entry, profileId) {
  if (entry.status === 'generated') return entry.source === 'local';
  if (entry.status !== 'cache') return false;
  return entry.source === 'local' || (entry.source === 'trial' && profileId === 'default');
}

async function generateDraft() {
  await profilesReady;
  if (glyphMode.value === 'legacy') return drawLegacy();
  if (running) return;
  const content = notes.value;
  if (!content.trim()) {
    render('');
    byId('mx-report').hidden = true;
    byId('alnum-report').hidden = true;
    byId('render-status').textContent = '请先输入文字或识别一张图片。';
    return;
  }
  const chars = content.length <= 40_000 ? [...new Set([...content].filter(character => han.test(character)))] : [];
  if (content.length > 40_000 || chars.length > 4096) {
    byId('render-status').textContent = '内容超过单次上限（40,000 个 UTF-16 单元或 4,096 个不同汉字）。请分段生成。';
    return;
  }
  const job = ++revision;
  const mode = glyphMode.value;
  const strict = mode === 'mx';
  const profileId = profileSelect.value;
  const profileName = profileSelect.selectedOptions[0]?.textContent || '默认笔迹';
  const results = new Map();
  const images = new Map();
  let elapsed = 0;
  let reference;
  running = true;
  byId('render').disabled = true;
  byId('mx-report').hidden = true;
  byId('alnum-report').hidden = true;
  generatedGlyphs = new Map();
  render('');
  try {
    const fonts = document.fonts.load('40px Handnote', '中文手写').catch(() => {});
    for (let position = 0; position < chars.length; position += 128) {
      byId('render-status').textContent = `正在查缓存或生成汉字（${position} / ${chars.length}）…`;
      const batch = chars.slice(position, position + 128);
      const data = await requestGlyphs(batch, profileId);
      if (job !== revision) return;
      if (data.reason) {
        for (const char of chars.slice(position)) results.set(char, { reason: data.reason, httpStatus: data.httpStatus });
        break;
      }
      elapsed += data.elapsedMs;
      const decoded = await Promise.all(batch.map(async char => {
        const entry = data.glyphs[char] || { reason: 'service' };
        if (entry.status === 'cache' || entry.status === 'generated') {
          if (!trustedMxGlyph(entry, profileId)) return { reason: 'provenance' };
          try {
            if (typeof entry.png !== 'string' || !Number.isFinite(entry.inkCenterX) ||
                entry.inkCenterX < 0 || entry.inkCenterX > 128 || !Number.isInteger(entry.inkWidth) ||
                entry.inkWidth < 1 || entry.inkWidth > 128) throw Error();
            const image = await loadPicture('data:image/png;base64,' + entry.png);
            if (image.width !== 128 || image.height !== 128) throw Error();
            images.set(char, { ...entry, png: undefined, image, x: 0, y: 0 });
          } catch {
            return { reason: 'decode' };
          }
        }
        return entry;
      }));
      if (job !== revision) return;
      batch.forEach((char, index) => results.set(char, decoded[index]));
      if (batch.some(char => images.has(char))) {
        const nextReference = validateReference(data.reference, profileId);
        if (reference === undefined) reference = nextReference;
        else if (reference && (!nextReference || Object.keys(reference).some(key => reference[key] !== nextReference[key]))) reference = null;
      }
    }
    await fonts;
    if (job !== revision) return;
    showMxReport(results, elapsed, profileId, profileName, reference, strict);
    if (strict && images.size !== chars.length) {
      byId('render-status').textContent = '严格仿写未完成。草稿已保留，JPEG 导出已锁定。';
      return;
    }
    const supplements = await loadRenderedAlnum(profileId, content);
    if (job !== revision) return;
    const inferred = await readInference(profileId, content, supplements.samples);
    if (job !== revision) return;
    renderedInferenceStyle = inferred.style;
    inferenceUnavailable = inferred.problem;
    inferenceFallbacks.clear();
    generatedAlnum = supplements.samples;
    alnumStorageProblem = supplements.problem;
    renderedMode = mode;
    renderedProfile = profileId;
    renderedFromPhoto = reference?.policy === 'photo-v1' || reference?.policy === 'photo-v2';
    generatedGlyphs = images;
    render(content);
    renderedRevision = job;
    showAlnumReport(content);
    byId('render-status').textContent = '已生成 ' + pages.length + ' 页';
  } catch {
    if (job === revision) {
      generatedGlyphs = new Map();
      render('');
      byId('render-status').textContent = '预览未完成，输入已保留，JPEG 导出已锁定。';
    }
  } finally {
    running = false;
    byId('render').disabled = false;
    updateExport();
  }
}

function drawPaper() {
  const ruled = byId('paper').value === 'ruled';
  const key = [paper.width, paper.height, ruled].join(':');
  if (!paperCache.has(key)) {
    const surface = document.createElement('canvas');
    surface.width = paper.width;
    surface.height = paper.height;
    const ctx = surface.getContext('2d');
    const image = ctx.createImageData(surface.width, surface.height);
    const random = rng(1709);
    for (let y = 0; y < surface.height; y++) {
      for (let x = 0; x < surface.width; x++) {
        const index = (y * surface.width + x) * 4;
        const shade = ruled ? 226 + 9 * x / surface.width - 7 * y / surface.height : 252;
        const value = shade + (random() + random() - 1) * (ruled ? 13 : 5);
        image.data[index] = value + 2;
        image.data[index + 1] = value;
        image.data[index + 2] = value - (ruled ? 5 : 2);
        image.data[index + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
    if (ruled) {
      ctx.lineWidth = 1.05;
      const spacing = paper.width > paper.height ? 81 : 67;
      for (let y = 62; y < surface.height - 24; y += spacing) {
        ctx.strokeStyle = 'rgba(75,66,56,' + (.17 + random() * .055) + ')';
        ctx.beginPath();
        ctx.moveTo(0, y + random() * 3);
        ctx.bezierCurveTo(surface.width * .3, y - 3, surface.width * .68, y + 3, surface.width, y + 2);
        ctx.stroke();
      }
    }
    paperCache.set(key, surface);
  }
  pen.drawImage(paperCache.get(key), 0, 0);
}

function drawBranches(edges, random, ink) {
  pen.lineCap = 'round';
  for (const { x1, y1, x2, y2 } of edges) {
    if (x2 <= x1) continue;
    const width = x2 - x1;
    const rise = y2 - y1;
    const bend = .5 + random() * .2;
    pen.strokeStyle = 'rgba(' + ink.join(',') + ',' + (.79 + random() * .19) + ')';
    pen.lineWidth = 1.65 + random() * 1.05;
    pen.beginPath();
    pen.moveTo(x1, y1);
    pen.quadraticCurveTo(x1 + width * .25, y1 + rise * (.25 + random() * .22), x1 + width * bend, y2 - rise * .12);
    pen.lineTo(x2, y2);
    pen.stroke();
  }
}

function tintedAtlas(source, ink) {
  if (!source) return null;
  if (!tonedAtlases.has(source)) tonedAtlases.set(source, new Map());
  const tones = tonedAtlases.get(source);
  const key = ink.join(',');
  if (!tones.has(key)) {
    const canvas = document.createElement('canvas');
    canvas.width = source.width;
    canvas.height = source.height;
    const paint = canvas.getContext('2d');
    paint.drawImage(source, 0, 0);
    paint.globalCompositeOperation = 'source-in';
    paint.fillStyle = 'rgb(' + key + ')';
    paint.fillRect(0, 0, canvas.width, canvas.height);
    tones.set(key, canvas);
  }
  return tones.get(key);
}

function eligibleAlnumProfile() {
  return glyphMode.value !== 'legacy' && photoProfiles.has(profileSelect.value) && !!window.handnoteAlnum;
}

function syncAlnumControl(reset) {
  const available = eligibleAlnumProfile();
  if (reset || alnumToggle.disabled || !available) alnumToggle.checked = available;
  alnumToggle.disabled = !available;
  byId('profile-alnum-setting').hidden = !available;
  syncInferenceControl(reset);
}

function inferenceAllowed(id = profileSelect.value) {
  return glyphMode.value !== 'legacy' && !!window.handnoteAlnumInference &&
    (id === 'default' || (alnumToggle.checked && photoProfiles.has(id)));
}

function syncInferenceControl(reset) {
  const available = inferenceAllowed();
  inferToggle.disabled = !available;
  byId('profile-alnum-infer-setting').hidden = !available;
  if (reset || !available) {
    inferToggle.checked = false;
    inferencePending = false;
    inferenceTicket++;
  }
}

async function readInference(id, text, confirmed) {
  const renderer = window.handnoteAlnumInference;
  if (!inferToggle.checked || !renderer || !inferenceAllowed(id) ||
      !asciiSampleChars(text).some(ch => !confirmed.has(ch))) return {style:null,problem:false};
  if (id === 'default') {
    try {
      const defaults = window.handnoteDefaultAlnumFeatures;
      if (defaults?.profileId !== 'default' || !/^[0-9a-f]{64}$/.test(defaults.sourceHash) ||
          !renderer.supportsStyle(defaults.style)) return {style:null,problem:'default-samples'};
      if (!await renderer.ready()) return {style:null,problem:'template'};
      return {style:defaults.style,problem:false};
    } catch { return {style:null,problem:'default-samples'}; }
  }
  const saved = inferenceStyles.get(id);
  if (saved) return {style:saved,problem:false};
  try {
    const response = await localPost('/api/ink-profiles/alnum-style', {profileId:id}, 15_000);
    if (response.profileId !== id || !renderer.supportsStyle(response.style) || !await renderer.ready()) {
      return {style:null,problem:true};
    }
    inferenceStyles.set(id,response.style);
    return {style:response.style,problem:false};
  } catch {
    return {style:null,problem:true};
  }
}

async function refreshInference() {
  const ticket = ++inferenceTicket;
  if (!inferToggle.checked || !inferenceAllowed()) {
    inferencePending = false;
    inferenceFallbacks.clear();
    redrawAlnum();
    return;
  }
  if (running || renderedRevision !== revision || renderedProfile !== profileSelect.value) return;
  const id = renderedProfile, source = renderedText, job = revision;
  if (!asciiSampleChars(source).some(ch => !generatedAlnum.has(ch))) { redrawAlnum(); return; }
  inferencePending = true;
  updateExport();
  const report = byId('alnum-report');
  report.hidden = false;
  report.textContent = '正在本机测量该档案的汉字笔迹。';
  try {
    const result = await readInference(id,source,generatedAlnum);
    if (ticket !== inferenceTicket || revision !== job || profileSelect.value !== id) return;
    renderedInferenceStyle = result.style;
    inferenceUnavailable = result.problem;
    inferenceFallbacks.clear();
    redrawAlnum();
  } finally {
    if (ticket === inferenceTicket) { inferencePending = false; updateExport(); }
  }
}

function asciiSampleChars(text) {
  const chars = new Set();
  for (const {segment} of graphemes.segment(text)) {
    if (/^[A-Za-z0-9]$/.test(segment)) chars.add(segment);
  }
  return [...chars];
}

async function loadRenderedAlnum(profileId, text) {
  const chars = asciiSampleChars(text);
  const samples = new Map();
  if (!chars.length || !photoProfiles.has(profileId) || !window.handnoteAlnum) return {samples, problem: false};
  try {
    const stored = await window.handnoteAlnum.load(profileId);
    const mask = document.createElement('canvas');
    mask.width = mask.height = 128;
    const ctx = mask.getContext('2d', {willReadFrequently: true});
    if (!ctx) return {samples, problem: true};
    for (const char of chars) {
      const png = stored.get(char);
      if (!png) continue;
      try {
        const image = await loadPicture('data:image/png;base64,' + png);
        if (image.width !== 128 || image.height !== 128) continue;
        ctx.clearRect(0, 0, 128, 128);
        ctx.drawImage(image, 0, 0);
        const {data} = ctx.getImageData(0, 0, 128, 128);
        let x = 128, y = 128, right = -1, bottom = -1;
        for (let i = 0; i < 128*128; i++) {
          if (data[4*i+3] < 32) continue;
          const col = i % 128, row = Math.floor(i / 128);
          x = Math.min(x, col); y = Math.min(y, row);
          right = Math.max(right, col); bottom = Math.max(bottom, row);
        }
        if (right >= x && bottom >= y) samples.set(char, {image, x, y, w:right-x+1, h:bottom-y+1});
      } catch { /* An unavailable sample stays ordinary text. */ }
    }
    return {samples, problem: false};
  } catch {
    return {samples, problem: true};
  }
}

function showAlnumReport(text) {
  const report = byId('alnum-report');
  const chars = asciiSampleChars(text);
  report.hidden = !chars.length || renderedMode === 'legacy';
  if (report.hidden) return;
  const use = alnumToggle.checked && renderedProfile === profileSelect.value;
  const sampled = chars.filter(ch => use && generatedAlnum.has(ch));
  const infer = inferToggle.checked && inferenceAllowed(renderedProfile) && renderedProfile === profileSelect.value;
  const inferred = chars.filter(ch => infer && renderedInferenceStyle &&
    !generatedAlnum.has(ch) && !inferenceFallbacks.has(ch));
  const ordinary = chars.filter(ch => !sampled.includes(ch) && !inferred.includes(ch));
  const messages = [];
  if (sampled.length) messages.push('已用本人确认样张：' + sampled.join(' ') + '。');
  if (inferred.length) messages.push('推断笔迹（取自该档案的汉字风格）：' + inferred.join(' ') + '。');
  if (ordinary.length) messages.push((use ? '缺少样张，' : '') + '普通排版：' + ordinary.join(' ') + '。');
  if (infer && inferenceUnavailable === 'default-samples') messages.push('默认笔迹的汉字参考样张不足或未通过校验，暂时无法推断。');
  else if (infer && inferenceUnavailable === 'template') messages.push('本机基础字形未能加载，暂用普通排版。');
  else if (infer && inferenceUnavailable) messages.push('暂时无法读取该档案的推断特征。');
  if (alnumStorageProblem) messages.push('暂时读不到本机样张。');
  report.textContent = messages.join(' ');
}

function redrawAlnum() {
  const oldPage = current;
  alnumAppearance++;
  render(renderedText);
  if (oldPage && pages[oldPage]) { current = oldPage; drawPage(); }
  if (renderedText === notes.value && renderedRevision === revision) showAlnumReport(renderedText);
}

function hasFinePenProfile() {
  return glyphMode.value === 'mx' && photoProfiles.has(profileSelect.value) &&
    typeof window.handnoteFinePen?.draw === 'function';
}

function syncFinePenControl(reset = false) {
  syncAlnumControl(reset);
  const available = hasFinePenProfile();
  byId('fine-pen-setting').hidden = !available;
  finePenToggle.disabled = !available;
  if (reset || !available) finePenToggle.checked = false;
}

function activeFinePen() {
  return finePenToggle.checked && hasFinePenProfile() && renderedMode === 'mx' &&
    renderedFromPhoto && renderedProfile === profileSelect.value ? window.handnoteFinePen : null;
}

function drawMxGlyph(ctx, tile, surface, advance, size, finePen, trackFinePen = true) {
  const { x: sx, y: sy, inkCenterX, inkWidth } = tile;
  const side = mxInk.tileSize;
  const scale = Math.min(size / mxInk.inkSpan, advance * 1.03 / inkWidth);
  const left = advance / 2 - inkCenterX * scale;
  const top = -size * .32 - side / 2 * scale;
  const drawnFine = finePen && tile.image && tile.source === 'local' &&
    (tile.status === 'generated' || tile.status === 'cache') &&
    finePen.draw(ctx, surface, sx, sy, side, side, left, top, side * scale, side * scale, trackFinePen);
  if (!drawnFine) ctx.drawImage(surface, sx, sy, side, side, left, top, side * scale, side * scale);
}

const hanPenWidths = new WeakMap();
let hanPenProbe;

function measureHanPen(tile, finePen) {
  const surface = tile.image || mxAtlas;
  if (!surface) return null;
  if (!hanPenWidths.has(surface)) hanPenWidths.set(surface, new Map());
  const widths = hanPenWidths.get(surface);
  const key = [tile.x, tile.y, tile.inkWidth, tile.inkCenterX, Boolean(finePen)].join(',');
  if (widths.has(key)) return widths.get(key);

  const size = 42;
  const side = 84;
  if (!hanPenProbe) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = side;
    hanPenProbe = canvas.getContext('2d', {willReadFrequently: true});
  }
  const ctx = hanPenProbe;
  const advance = Math.min(.93, Math.max(.34, tile.inkWidth / 100)) * size;
  ctx.resetTransform();
  ctx.clearRect(0, 0, side, side);
  ctx.translate((side - advance) / 2, side / 2 + size * .32);
  drawMxGlyph(ctx, tile, surface, advance, size, finePen, false);
  const data = ctx.getImageData(0, 0, side, side).data;
  // A thin stroke has two long edges. Estimate its width from ink area and
  // perimeter, counting diagonal edges as well as horizontal and vertical.
  const solid = i => Number(data[i * 4 + 3] >= 56);
  let alpha = 0, straight = 0, diagonal = 0;
  for (let y = 1; y < side - 1; y++) {
    for (let x = 1; x < side - 1; x++) {
      const i = y * side + x;
      alpha += data[i * 4 + 3];
      const ink = solid(i);
      straight += Math.abs(ink - solid(i + 1)) + Math.abs(ink - solid(i + side));
      diagonal += Math.abs(ink - solid(i + side - 1)) + Math.abs(ink - solid(i + side + 1));
    }
  }
  const perimeter = Math.PI / 8 * (straight + diagonal * Math.SQRT1_2);
  const width = alpha >= 5_100 && perimeter > 0 ? 2 * alpha / (255 * perimeter) : null;
  widths.set(key, width);
  return width;
}

function pageInferenceStyle(rows, finePen) {
  if (!rows.some(row => row.characters.some(({glyph}) => glyph?.kind === 'alnum-inferred'))) return null;
  const style = renderedInferenceStyle;
  const tiles = new Set();
  for (const row of rows) {
    for (const {glyph} of row.characters) {
      if (glyph?.kind === 'mx') tiles.add(glyph.tile);
    }
  }
  const candidates = [...(tiles.size ? tiles : new Set(generatedGlyphs.values()))];
  const count = Math.min(9, candidates.length);
  const widths = [];
  try {
    for (let i = 0; i < count; i++) {
      const width = measureHanPen(candidates[Math.floor((i + .5) * candidates.length / count)], finePen);
      if (width !== null) widths.push(width);
    }
  } catch {
    // Keep profile-based inference if the browser denies a scratch readback.
  }
  widths.sort((a, b) => a - b);
  const middle = Math.floor(widths.length / 2);
  const measured = widths.length
    ? (widths[middle] + widths[Math.floor((widths.length - 1) / 2)]) / 2
    : null;
  // Disconnected Latin letters and numbers look heavier than the same width
  // among dense Han strokes. Allow a small visual correction.
  const estimated = Number.isFinite(style.strokeRatio) ? 42 * style.strokeRatio : 1.35 * style.weight;
  const penWidthAt42 = Math.max(.72, Math.min(finePen ? 1.30 : 2, (measured ?? estimated) * .88));
  return { ...style, penWidthAt42 };
}

function drawOrdinaryGlyph(character, size, ink) {
  setFont(size, character);
  pen.fillStyle = 'rgb(' + ink.join(',') + ')';
  pen.transform(.94, 0, -.08, 1.02, 0, 1);
  pen.fillText(character, 0, 0);
}

function drawPage() {
  const finePen = activeFinePen();
  const random = rng(13963 + current * 997);
  const { rows, edges } = pages[current];
  const inferenceStyle = pageInferenceStyle(rows, finePen);
  const variation = Number(byId('variation').value);
  const ink = inkColors[byId('ink').value];
  const atlas = tintedAtlas(referenceAtlas, ink);
  const generated = tintedAtlas(mxAtlas, ink);
  drawPaper();
  drawBranches(edges, random, ink);
  pen.textBaseline = 'alphabetic';
  for (const row of rows) {
    let x = row.x + (random() - .5) * variation * 8;
    const drift = (random() - .5) * variation * 8;
    setFont(row.size);
    for (const { character, advance, glyph } of row.characters) {
      const opacity = .8 + random() * .2;
      pen.save();
      pen.translate(x, row.y + drift + (random() - .5) * row.size * .12 * variation);
      pen.rotate((random() - .5) * .115 * variation);
      pen.scale(1 + (random() - .5) * .12 * variation, 1 + (random() - .5) * .17 * variation);
      pen.globalAlpha = opacity;
      if (glyph?.kind === 'saved') {
        const { saved } = glyph;
        const scale = Math.min(advance * .96 / saved.width, row.size / saved.height);
        pen.drawImage(saved, 0, -saved.height * scale * .82, saved.width * scale, saved.height * scale);
      } else if (glyph?.kind === 'sample') {
        const { forms } = glyph;
        const [sx, sy, sw, sh] = forms[Math.floor(Math.pow(random(), 2.5) * forms.length)];
        const height = Math.min(row.size * 1.18, advance * sh / sw);
        const width = sw * height / sh;
        const top = -row.size * .32 - height * .49;
        pen.drawImage(atlas, sx, sy, sw, sh, (advance - width) / 2, top, width, height);
      } else if (glyph?.kind === 'alnum-inferred') {
        if (!window.handnoteAlnumInference.draw(pen, character, advance, row.size, inferenceStyle, ink)) {
          inferenceFallbacks.add(character);
          drawOrdinaryGlyph(character, row.size, ink);
        }
      } else if (glyph?.kind === 'alnum') {
        const {image, x:sx, y:sy, w, h} = glyph.sample;
        setFont(row.size, character);
        const metric = pen.measureText(character);
        const height = Math.max(row.size * .38, Math.min(row.size, metric.actualBoundingBoxAscent + metric.actualBoundingBoxDescent));
        const scale = Math.min(advance * .94 / w, height / h);
        const top = (Number.isFinite(metric.actualBoundingBoxAscent) ? -metric.actualBoundingBoxAscent : -.7 * row.size) + (height - h * scale) * .5;
        pen.drawImage(tintedAtlas(image, ink), sx, sy, w, h, (advance - w * scale) / 2, top, w * scale, h * scale);
      } else if (glyph?.kind === 'mx') {
        const surface = glyph.tile.image ? tintedAtlas(glyph.tile.image, ink) : generated;
        drawMxGlyph(pen, glyph.tile, surface, advance, row.size, finePen);
      } else if (character.trim() && (renderedMode !== 'mx' || !han.test(String.fromCodePoint(character.codePointAt(0))))) {
        drawOrdinaryGlyph(character, row.size, ink);
      }
      pen.restore();
      x += advance + row.size * (.065 + (random() - .5) * .14 * variation);
    }
  }
  byId('page').textContent = (current + 1) + ' / ' + pages.length;
  byId('previous').disabled = current === 0;
  byId('next').disabled = current >= pages.length - 1;
  if (inferenceFallbacks.size && renderedRevision === revision && !inferencePending) showAlnumReport(renderedText);
  updateExport();
}

function download() {
  if (!canExport()) return;
  const exportRevision = revision;
  const exportFinePen = Boolean(activeFinePen());
  const exportAlnum = alnumAppearance;
  const exportPage = current;
  const filename = '手写笔记-' + (current + 1) + '.jpg';
  paper.toBlob(blob => {
    if (!blob || !canExport() || revision !== exportRevision || current !== exportPage || Boolean(activeFinePen()) !== exportFinePen || alnumAppearance !== exportAlnum) return;
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = filename;
    link.click();
  }, 'image/jpeg', exportFinePen ? 1 : .91);
}

async function recognize(file) {
  if (!file) return;
  const input = byId('source');
  const status = byId('ocr-status');
  const original = notes.value;
  if (file.size > 15 * 1024 * 1024) {
    status.textContent = '请使用 15 MB 以内的图片。';
    input.value = '';
    return;
  }
  input.disabled = true;
  status.textContent = '正在本机识别文字…';
  const url = URL.createObjectURL(file);
  try {
    const image = await loadPicture(url);
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const encoded = canvas.toDataURL('image/jpeg', .9).split(',')[1];
    const result = await localPost('/api/photo-ocr', { image: encoded, width: canvas.width, height: canvas.height }, 50_000);
    if (result.error) throw Error(result.error === 'busy' ? '本机服务繁忙' : '本机识别未完成');
    const text = (result.text || result.boxes?.map(box => box.label || '').join('') || '')
      .replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, '').trim();
    if (!text) throw new Error('没有识别到文字');
    if (notes.value !== original) {
      notes.value += '\n\n' + text;
      status.textContent = '识别结果已附在末尾，请校对。';
    } else {
      notes.value = text;
      status.textContent = '识别完成，请校对文字。';
    }
    setDirty();
    if (!running) await generateDraft();
  } catch (error) {
    status.textContent = error.message + '。请尝试清晰正向的图片。';
  } finally {
    URL.revokeObjectURL(url);
    input.disabled = false;
    input.value = '';
  }
}

function loadPicture(url) {
  const picture = new Image();
  picture.src = url;
  return picture.decode().then(() => picture);
}

function drawReference() {
  if (!reference) return;
  photoSurface = document.createElement('canvas');
  const factor = Math.min(1, 1650 / Math.max(reference.width, reference.height));
  const w = Math.round(reference.width * factor);
  const h = Math.round(reference.height * factor);
  const sideways = photoAngle % 180 !== 0;
  photoSurface.width = sourceCanvas.width = sideways ? h : w;
  photoSurface.height = sourceCanvas.height = sideways ? w : h;
  const ctx = photoSurface.getContext('2d', { willReadFrequently: true });
  ctx.translate(photoSurface.width / 2, photoSurface.height / 2);
  ctx.rotate(photoAngle * Math.PI / 180);
  ctx.drawImage(reference, -w / 2, -h / 2, w, h);
  paintSelection();
}

function paintSelection() {
  const ctx = sourceCanvas.getContext('2d');
  ctx.drawImage(photoSurface, 0, 0);
  if (!selection) return;
  ctx.strokeStyle = '#04bdb0';
  ctx.lineWidth = Math.max(2, sourceCanvas.width / 270);
  ctx.strokeRect(selection.x, selection.y, selection.w, selection.h);
}

function point(event) {
  const box = sourceCanvas.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(sourceCanvas.width, Math.round((event.clientX - box.left) * sourceCanvas.width / box.width))),
    y: Math.max(0, Math.min(sourceCanvas.height, Math.round((event.clientY - box.top) * sourceCanvas.height / box.height)))
  };
}

function saveGlyph() {
  const status = byId('glyph-status');
  const label = byId('glyph-label').value.trim();
  if (!selection || selection.w < 6 || selection.h < 6 || !/^\p{Script=Han}$/u.test(label)) {
    status.textContent = '请框出一个清晰的字，并输入对应汉字。';
    return;
  }
  const crop = document.createElement('canvas');
  const scale = Math.min(1, 100 / Math.max(selection.w, selection.h));
  crop.width = Math.round(selection.w * scale);
  crop.height = Math.round(selection.h * scale);
  const ctx = crop.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(photoSurface, selection.x, selection.y, selection.w, selection.h, 0, 0, crop.width, crop.height);
  const pixels = ctx.getImageData(0, 0, crop.width, crop.height);
  const gray = [];
  for (let i = 0; i < pixels.data.length; i += 4) gray.push(.299 * pixels.data[i] + .587 * pixels.data[i + 1] + .114 * pixels.data[i + 2]);
  const sorted = gray.slice().sort((a, b) => a - b);
  const backdrop = sorted[Math.floor(sorted.length * .75)];
  let marked = 0;
  for (let i = 0; i < gray.length; i++) {
    const alpha = Math.max(0, Math.min(255, (backdrop - 16 - gray[i]) * 4.5));
    pixels.data.set([28, 28, 27, alpha], i * 4);
    if (alpha > 80) marked++;
  }
  if (marked < gray.length * .013) {
    status.textContent = '框内几乎看不到笔画。请缩小选区或换一张更清晰的照片。';
    return;
  }
  ctx.putImageData(pixels, 0, 0);
  glyphs.set(label, crop);
  let persistent = true;
  try {
    const entries = Object.fromEntries([...glyphs].map(([key, image]) => [key, image.toDataURL('image/png')]));
    localStorage.setItem(glyphKey, JSON.stringify(entries));
  } catch {
    persistent = false;
  }
  showGlyphCount();
  status.textContent = persistent ? '已保存「' + label + '」的笔迹。' : '已加入当前页面。此浏览器无法保存到下次。';
  byId('glyph-label').value = '';
  if (glyphMode.value === 'legacy') drawLegacy();
}

async function restoreGlyphs() {
  try {
    const entries = Object.entries(JSON.parse(localStorage.getItem(glyphKey) || '{}'));
    await Promise.allSettled(entries.map(async ([key, data]) => {
      const image = await loadPicture(data);
      const crop = document.createElement('canvas');
      crop.width = image.width;
      crop.height = image.height;
      crop.getContext('2d').drawImage(image, 0, 0);
      glyphs.set(key, crop);
    }));
    showGlyphCount();
  } catch {
    // The editor remains usable even if the browser disallows storage.
  }
}

function showGlyphCount() {
  const base = referenceAtlas ? Object.keys(sampleInk.glyphs).length : 0;
  const extra = glyphs.size ? ' · 已补充 ' + glyphs.size + ' 字' : '';
  byId('glyph-count').textContent = (base ? '内置 ' + base + ' 个字形' : '') + extra;
}

function addProfileOption(profile) {
  let option = Array.from(profileSelect.options).find(item => item.value === profile.id);
  if (!option) {
    option = document.createElement('option');
    option.value = profile.id;
    profileSelect.append(option);
  }
  option.textContent = profile.id === 'default' ? '默认笔迹' : profile.name;
}

async function restoreProfiles() {
  let remembered = 'default';
  try { remembered = sessionStorage.getItem(profileKey) || 'default'; } catch { /* Use the default. */ }
  if (!/^(?:default|[0-9a-f]{64})$/.test(remembered)) remembered = 'default';
  if (remembered !== 'default') {
    addProfileOption({ id: remembered, name: '上次选中的笔迹档案' });
    profileSelect.value = remembered;
  }
  const result = await localPost('/api/ink-profiles/list', {}, 10_000);
  if (!Array.isArray(result.profiles)) {
    byId('profile-status').textContent = location.origin === localOrigin
      ? '暂时读不到笔迹档案列表。' + localFailureText(result.error, result.httpStatus) : '请使用一键启动器进入本机网页。';
    return;
  }
  for (const profile of result.profiles) {
    addProfileOption(profile);
    if (/^[0-9a-f]{64}$/.test(profile.id) && Number.isSafeInteger(profile.count) && profile.count >= 4) {
      photoProfiles.add(profile.id);
    }
  }
  syncFinePenControl();
}

function selectProfile() {
  syncFinePenControl(true);
  try { sessionStorage.setItem(profileKey, profileSelect.value); } catch { /* Selection stays in this page. */ }
  setDirty();
  generatedGlyphs = new Map();
  render('');
  byId('profile-status').textContent = `已选择「${profileSelect.selectedOptions[0]?.textContent}」。`;
}

notes.addEventListener('input', setDirty);
byId('sample').onclick = () => { notes.value = sample; setDirty(); if (glyphMode.value === 'legacy') drawLegacy(); };
byId('render').onclick = generateDraft;
profileSelect.onchange = selectProfile;
glyphMode.onchange = () => {
  syncFinePenControl(true);
  setDirty();
  const legacy = glyphMode.value === 'legacy';
  byId('mx-scope').hidden = legacy;
  byId('profile-setting').hidden = legacy;
  byId('profile-status').hidden = legacy;
  byId('mx-scope').textContent = glyphMode.value === 'mx'
    ? '汉字用所选档案的本机模型字形。标点、空格、英文、数字和表情用普通排版。缺字时保留草稿并停用导出。'
    : '兼容模式允许对未生成的汉字用替代字体，并在报告里列出。标点、空格、英文、数字和表情用普通排版。';
  if (glyphMode.value === 'legacy') drawLegacy();
  else { renderedMode = 'mx'; generatedGlyphs = new Map(); render(''); }
};
byId('previous').onclick = () => { if (current > 0) { current--; drawPage(); } };
byId('next').onclick = () => { if (current < pages.length - 1) { current++; drawPage(); } };
byId('download').onclick = download;
byId('layout').onchange = () => {
  if (glyphMode.value === 'legacy') drawLegacy();
  else render();
};
for (const setting of ['paper', 'ink', 'variation']) byId(setting).onchange = drawPage;
finePenToggle.onchange = drawPage;
alnumToggle.onchange = () => {syncInferenceControl(false); redrawAlnum();};
inferToggle.onchange = refreshInference;
window.addEventListener('handnote-alnum-saved', async event => {
  const id = event.detail?.profileId;
  const job = revision;
  const text = renderedText;
  if (id !== renderedProfile || id !== profileSelect.value || renderedRevision !== revision || running) return;
  const supplements = await loadRenderedAlnum(id, text);
  if (job !== revision || id !== profileSelect.value || running) return;
  generatedAlnum = supplements.samples;
  alnumStorageProblem = supplements.problem;
  redrawAlnum();
});
syncFinePenControl(true);
byId('source').onchange = event => recognize(event.target.files[0]);
byId('reference').onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  const url = URL.createObjectURL(file);
  try {
    reference = await loadPicture(url);
    photoAngle = 0;
    selection = null;
    byId('glyph-work').hidden = false;
    byId('glyph-status').textContent = '拖动鼠标或手指，框住一个字。';
    drawReference();
  } catch {
    byId('glyph-status').textContent = '无法读取这张样张。';
  } finally {
    URL.revokeObjectURL(url);
    event.target.value = '';
  }
};
byId('rotate').onclick = () => { photoAngle = (photoAngle + 90) % 360; selection = null; drawReference(); };
sourceCanvas.onpointerdown = event => {
  sourceCanvas.setPointerCapture(event.pointerId);
  pointerStart = point(event);
  selection = null;
  paintSelection();
};
sourceCanvas.onpointermove = event => {
  if (!pointerStart) return;
  const end = point(event);
  selection = { x: Math.min(end.x, pointerStart.x), y: Math.min(end.y, pointerStart.y), w: Math.abs(end.x - pointerStart.x), h: Math.abs(end.y - pointerStart.y) };
  paintSelection();
};
sourceCanvas.onpointerup = sourceCanvas.onpointercancel = () => { pointerStart = null; };
byId('save-glyph').onclick = saveGlyph;
try { notes.value = sessionStorage.getItem(draftKey) ?? sample; }
catch { notes.value = sample; }
render();
byId('render-status').textContent = '点生成，在本机查缓存并补齐需要的字形。';
const profilesReady = restoreProfiles();
mountPhotoProfileEditor(profile => {
  addProfileOption(profile);
  if (/^[0-9a-f]{64}$/.test(profile.id) && Number.isSafeInteger(profile.count) && profile.count >= 4) {
    photoProfiles.add(profile.id);
  }
  if (glyphMode.value !== 'mx') {
    glyphMode.value = 'mx';
    glyphMode.onchange();
  }
  profileSelect.value = profile.id;
  selectProfile();
  byId('render-status').textContent = '笔迹档案已保存。粘贴要写的新内容后点生成。';
}, () => eligibleAlnumProfile() ? {id:profileSelect.value, name:profileSelect.selectedOptions[0]?.textContent || ''} : null);
const loadReferenceAtlas = typeof sampleInk === 'undefined' ? Promise.resolve() : loadPicture(sampleInk.image).then(image => {
  referenceAtlas = image;
  showGlyphCount();
});
const loadMxAtlas = typeof mxInk === 'undefined' ? Promise.resolve() : loadPicture(mxInk.image).then(image => {
  mxAtlas = image;
});
Promise.allSettled([document.fonts.load('40px Handnote', '中文手写'), restoreGlyphs(), loadReferenceAtlas, loadMxAtlas]).then(() => {
  if (glyphMode.value === 'legacy') drawLegacy();
});
