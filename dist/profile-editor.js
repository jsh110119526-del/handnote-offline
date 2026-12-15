function mountPhotoProfileEditor(onSaved, getAlnumProfile) {
  const root = document.getElementById('profile-editor');
  if (!root || root.childElementCount) return;
  const localOrigin = 'http://127.0.0.1:18767';
  const validHan = /^(?:\p{Unified_Ideograph}|[〇\uF900-\uFA6D\uFA70-\uFAD9\u{2F800}-\u{2FA1D}])$/u;
  const fields = ['x', 'y', 'w', 'h'];
  root.innerHTML = `
    <button id="profile-import" type="button" class="secondary">导入笔迹照片</button>
    <dialog id="photo-profile-dialog" aria-labelledby="photo-profile-title">
      <header class="photo-profile-header">
        <h2 id="photo-profile-title">从旧笔记建立笔迹档案</h2>
        <button type="button" class="quiet" id="photo-profile-close">关闭</button>
      </header>
      <p class="photo-profile-intro">照片用于提取字形。保存后，在笔记框粘贴另一段文字，即可用这份笔迹生成。</p>
      <div class="photo-toolbar">
        <label class="photo-zoom">下次识别<select id="profile-ocr-engine" autocomplete="off">
          <option value="windows">Windows OCR（默认）</option>
          <option value="paddle">PaddleOCR（本机试用）</option>
        </select></label>
        <label for="profile-photo" class="button secondary">选择旧笔记照片</label>
        <input type="file" id="profile-photo" accept="image/jpeg,image/png,image/webp,image/bmp" class="visually-hidden">
        <button type="button" id="profile-photo-ocr" class="secondary" hidden>重新识别</button>
        <button type="button" id="profile-photo-rotate" class="quiet" hidden>顺时针旋转</button>
      </div>
      <p id="profile-photo-status" class="status" role="status" aria-live="polite">选一张正对纸面、字迹清楚、光照均匀的照片。</p>
      <p id="profile-photo-warnings" class="status" role="status" hidden></p>
      <section id="profile-photo-review" aria-label="笔迹照片校对" hidden>
        <details id="profile-transcript" hidden>
          <summary>查看识别原文</summary>
          <p id="profile-transcript-text" class="status" style="white-space: pre-wrap; overflow-wrap: anywhere; max-height: 10rem; overflow: auto;"></p>
        </details>
        <div class="photo-review-grid">
          <div>
            <div class="photo-toolbar photo-geometry-tools">
              <button type="button" id="profile-add-box" class="secondary" aria-pressed="false">拖框补字</button>
              <label class="photo-zoom">照片缩放<select id="profile-zoom"><option value="1">适合宽度</option><option value="1.5">放大 1.5 倍</option><option value="2">放大 2 倍</option></select></label>
            </div>
            <div class="photo-scroller"><canvas id="profile-photo-canvas" aria-label="笔迹照片与识别框。可拖动框或拖动边角调整。"></canvas></div>
            <fieldset class="photo-coordinates" id="profile-box-fields" hidden>
              <legend>选中字框的位置</legend>
              <label>左<input id="profile-left" type="number" min="0" step="1"></label>
              <label>上<input id="profile-top" type="number" min="0" step="1"></label>
              <label>宽<input id="profile-width" type="number" min="4" step="1"></label>
              <label>高<input id="profile-height" type="number" min="4" step="1"></label>
            </fieldset>
            <div id="profile-crop-preview" class="photo-crop-preview" hidden>
              <canvas id="profile-normalized-crop" width="72" height="72" aria-label="选中字提取后的笔画"></canvas>
              <p id="profile-crop-status" class="status">选中字提取后的笔画</p>
            </div>
          </div>
          <div class="photo-review-list">
            <div class="photo-toolbar">
              <strong>识别与校对</strong>
              <button type="button" id="profile-review-all" class="secondary">确认未标风险的字框</button>
            </div>
            <p class="status">先核对识别标签，再把字框贴近笔画，留出少量空白，保留整字，避开邻字和纸线。标红的框要逐个勾选确认。</p>
            <p class="status">如果照片斜拍、连笔或太模糊，建议正拍重试。样字尽量选同一笔迹的不同结构，比如独体字、左右结构和上下结构。</p>
            <p id="profile-review-count" class="status" role="status"></p>
            <div id="profile-boxes" class="photo-boxes" aria-label="识别框和标签"></div>
          </div>
        </div>
        <div class="photo-profile-footer">
          <label>笔迹档案名称<input id="profile-name" type="text" maxlength="32" placeholder="例如：课堂笔记"></label>
          <button type="button" id="profile-save" class="primary" disabled>保存并使用笔迹档案</button>
        </div>
        <p id="profile-save-status" class="status" role="status" aria-live="polite"></p>
      </section>
    </dialog>`;

  const get = id => root.querySelector('#' + id);
  const dialog = get('photo-profile-dialog');
  const fileInput = get('profile-photo');
  const view = get('profile-photo-canvas');
  const display = view.getContext('2d');
  const photo = document.createElement('canvas');
  const source = photo.getContext('2d', { willReadFrequently: true });
  const list = get('profile-boxes');
  const progress = get('profile-photo-status');
  const transcript = get('profile-transcript');
  const transcriptText = get('profile-transcript-text');
  const warnings = get('profile-photo-warnings');
  const saveStatus = get('profile-save-status');
  const nameField = get('profile-name');
  const saveButton = get('profile-save');
  const addButton = get('profile-add-box');
  const rerunButton = get('profile-photo-ocr');
  const engineSelect = get('profile-ocr-engine');
  const rotateButton = get('profile-photo-rotate');
  const cropPreview = get('profile-crop-preview');
  const cropStatus = get('profile-crop-status');
  const cropContext = get('profile-normalized-crop').getContext('2d');
  const boundsInputs = ['profile-left', 'profile-top', 'profile-width', 'profile-height'].map(get);
  let boxes = [];
  let selected = null;
  let adding = false;
  let gesture = null;
  let loading = false;
  let saving = false;
  let dirty = false;
  let armedRestart = false;
  let lastEngine = 'windows';
  const cards = new Map();

  const localErrors = {
    busy: '本机正处理另一项任务。稍后点重新识别。', rate: '本机处理达到频率上限，请稍后重试。',
    size: '照片太大，请裁掉多余背景，或换张尺寸较小的照片。',
    image: '本机无法读取此图片。请换一张 PNG、JPEG 或清晰的照片。',
    unavailable: '本机识别组件不可用。可以直接拖框补字，或稍后重新识别。',
  };

  const paddleErrors = {
    'paddle-missing': '本机缺少 PaddleOCR 模型或运行组件。',
    'paddle-failed': 'PaddleOCR 本机识别失败。',
    timeout: 'PaddleOCR 本机识别超时。',
  };

  async function request(endpoint, payload, timeout) {
    if (location.origin !== localOrigin) throw Error('service');
    const response = await fetch(endpoint, {
      method: 'POST', mode: 'same-origin', cache: 'no-store', referrerPolicy: 'strict-origin', redirect: 'manual',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    });
    if (response.type === 'opaqueredirect' || response.redirected) throw Error('redirect');
    const data = await response.json();
    if (!response.ok || data.error) throw Error(data.error || (response.status === 429 ? 'busy' : 'service'));
    return data;
  }

  function fit(rect) {
    const x = Math.max(0, Math.min(photo.width - 4, Math.round(rect.x)));
    const y = Math.max(0, Math.min(photo.height - 4, Math.round(rect.y)));
    return { x, y, w: Math.max(4, Math.min(photo.width - x, Math.round(rect.w))), h: Math.max(4, Math.min(photo.height - y, Math.round(rect.h))) };
  }

  function needsIndividualReview(box) {
    return box.review || (box.confidence !== null && box.confidence < .7);
  }

  function canBulkConfirm(box) {
    return !box.reviewed && validHan.test(box.label) && !needsIndividualReview(box);
  }

  function phrase(box) {
    if (box.reviewed) return '已校对';
    if (!box.label) return '标签未识别，请核对字框';
    if (needsIndividualReview(box)) return '需逐个确认字和边界';
    if (box.confidence === null) return '置信度未知';
    return '待确认';
  }

  function approvedBoxes() {
    const unique = new Map();
    for (const box of boxes) if (box.reviewed && validHan.test(box.label) && !unique.has(box.label)) unique.set(box.label, box);
    return unique;
  }

  function refreshCount() {
    const count = approvedBoxes().size;
    const pending = boxes.filter(box => !box.reviewed).length;
    const limited = count > 48 ? ' · 按列表保存前 48 个不同字' : '';
    get('profile-review-count').textContent = `${boxes.length} 个框 · ${count} 个不同字已确认 · ${pending} 个框待校对${limited}`;
    saveButton.disabled = saving || loading || count < 4 || !nameField.value.trim();
    get('profile-review-all').disabled = !boxes.some(canBulkConfirm);
  }

  function markDirty() {
    dirty = true;
    armedRestart = false;
    rerunButton.textContent = '重新识别';
  }

  function setAdding(value) {
    adding = value;
    addButton.setAttribute('aria-pressed', String(value));
    view.classList.toggle('is-drawing', value);
    addButton.textContent = value ? '取消补字' : '拖框补字';
  }

  function point(event) {
    const frame = view.getBoundingClientRect();
    return { x: Math.max(0, Math.min(photo.width, (event.clientX - frame.left) * photo.width / frame.width)),
      y: Math.max(0, Math.min(photo.height, (event.clientY - frame.top) * photo.height / frame.height)) };
  }

  function redraw() {
    display.drawImage(photo, 0, 0);
    const scale = view.width / Math.max(1, view.clientWidth);
    const drawBox = (box, active) => {
      const { x, y, w, h } = box;
      const risky = !box.reviewed && needsIndividualReview(box);
      const ink = risky ? '#a12f25' : active ? '#137c74' : box.reviewed ? '#3a7a68' : '#a35b16';
      display.fillStyle = active ? '#137c7429' : '#ffffff12';
      display.fillRect(x, y, w, h);
      display.strokeStyle = ink;
      display.lineWidth = (active ? 2.8 : 1.5) * scale;
      display.setLineDash(active || box.reviewed ? [] : [3.5 * scale, 2 * scale]);
      display.strokeRect(x, y, w, h);
      display.setLineDash([]);
      if (box.label) {
        display.font = `${13 * scale}px "Microsoft YaHei UI", sans-serif`;
        const labelWidth = display.measureText(box.label).width + 6 * scale;
        const labelY = Math.max(0, y - 15 * scale);
        display.fillStyle = ink;
        display.fillRect(x, labelY, labelWidth, 15 * scale);
        display.fillStyle = '#fff';
        display.textBaseline = 'middle';
        display.fillText(box.label, x + 3 * scale, labelY + 7 * scale);
      }
      if (active) {
        display.fillStyle = ink;
        const half = 4 * scale;
        for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
          display.fillRect(px - half, py - half, half * 2, half * 2);
        }
      }
    };
    for (const box of boxes) if (box !== selected) drawBox(box, false);
    if (selected) drawBox(selected, true);
    if (gesture?.newRect) drawBox(gesture.newRect, true);
  }

  function positionFields() {
    get('profile-box-fields').hidden = !selected;
    if (!selected) return;
    boundsInputs.forEach((input, index) => { input.value = selected[fields[index]]; });
  }

  function selectBox(box) {
    selected = box;
    for (const [candidate, card] of cards) card.element.classList.toggle('is-selected', candidate === selected);
    positionFields();
    updateCropPreview();
    redraw();
  }

  function updateCropPreview() {
    cropPreview.hidden = !selected;
    cropContext.clearRect(0, 0, 72, 72);
    if (!selected) return;
    try {
      cropContext.drawImage(cropForBox(selected), 0, 0, 72, 72);
      cropStatus.textContent = '提取后的笔画。若有漏笔或邻字，请调整字框。';
    } catch {
      cropStatus.textContent = '当前框太浅或太满，请调整字框或删除。';
    }
  }

  function revealBox(box) {
    const scroller = view.parentElement;
    const frame = view.getBoundingClientRect();
    const viewport = scroller.getBoundingClientRect();
    const x = frame.left + (box.x + box.w / 2) * frame.width / photo.width;
    const y = frame.top + (box.y + box.h / 2) * frame.height / photo.height;
    if (x < viewport.left + 20 || x > viewport.right - 20) scroller.scrollLeft += x - (viewport.left + viewport.width / 2);
    if (y < viewport.top + 20 || y > viewport.bottom - 20) scroller.scrollTop += y - (viewport.top + viewport.height / 2);
  }

  function thumbnail(box, canvas) {
    const context = canvas.getContext('2d');
    context.fillStyle = '#fbfaf6';
    context.fillRect(0, 0, 50, 50);
    const scale = Math.min(46 / box.w, 46 / box.h);
    const w = box.w * scale;
    const h = box.h * scale;
    context.drawImage(photo, box.x, box.y, box.w, box.h, (50 - w) / 2, (50 - h) / 2, w, h);
  }

  function updateCard(box, refreshPhoto = false) {
    const card = cards.get(box);
    if (!card) return;
    card.status.textContent = phrase(box);
    card.check.checked = box.reviewed;
    card.check.disabled = !validHan.test(box.label);
    card.element.classList.toggle('needs-review', !box.reviewed);
    card.element.classList.toggle('is-risk', !box.reviewed && needsIndividualReview(box));
    if (refreshPhoto) thumbnail(box, card.canvas);
  }

  function rebuildCards() {
    cards.clear();
    list.replaceChildren();
    boxes.forEach((box, index) => {
      const element = document.createElement('div');
      element.className = 'photo-box-card';
      element.innerHTML = `<button class="photo-box-select quiet" type="button"><canvas width="50" height="50" aria-hidden="true"></canvas></button>
        <div class="photo-box-edit"><div class="photo-box-label"><input type="text" maxlength="4" autocomplete="off" spellcheck="false">
        <span class="photo-box-status"></span></div><div class="photo-box-actions"><label><input type="checkbox"> 确认</label>
        <button class="quiet photo-box-delete" type="button">删除</button></div></div>`;
      const preview = element.querySelector('button');
      const canvas = element.querySelector('canvas');
      const label = element.querySelector('input[type=text]');
      const check = element.querySelector('input[type=checkbox]');
      const remove = element.querySelector('.photo-box-delete');
      const status = element.querySelector('.photo-box-status');
      preview.setAttribute('aria-label', `选择第 ${index + 1} 个字框`);
      label.setAttribute('aria-label', `第 ${index + 1} 个字的识别标签`);
      check.setAttribute('aria-label', `确认第 ${index + 1} 个字框`);
      remove.setAttribute('aria-label', `删除第 ${index + 1} 个字框`);
      label.value = box.label;
      label.placeholder = '填一字';
      preview.onclick = () => { selectBox(box); label.focus(); label.select(); };
      label.onfocus = () => { selectBox(box); revealBox(box); };
      const acceptEdit = () => {
        const changedLabel = label.value.trim();
        const stillReviewed = box.reviewed && box.label === changedLabel;
        box.label = changedLabel;
        box.reviewed = validHan.test(box.label) && (stillReviewed || !needsIndividualReview(box));
        markDirty();
        updateCard(box);
        refreshCount();
        redraw();
      };
      label.oninput = event => { if (!event.isComposing) acceptEdit(); };
      label.oncompositionend = acceptEdit;
      label.onkeydown = event => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        if (validHan.test(label.value.trim())) acceptEdit();
        cards.get(boxes[index + 1])?.label.focus();
      };
      check.onchange = () => { box.reviewed = check.checked && validHan.test(box.label); markDirty(); updateCard(box); refreshCount(); redraw(); };
      remove.onclick = () => {
        boxes.splice(boxes.indexOf(box), 1);
        if (selected === box) selected = boxes[Math.min(index, boxes.length - 1)] ?? null;
        markDirty();
        rebuildCards();
        if (selected) cards.get(selected).label.focus();
      };
      cards.set(box, { element, label, check, status, canvas });
      updateCard(box, true);
      list.append(element);
    });
    refreshCount();
    selectBox(selected);
  }

  function syncPhoto() {
    view.width = photo.width;
    view.height = photo.height;
    get('profile-photo-review').hidden = false;
    rotateButton.hidden = false;
    rerunButton.hidden = false;
    rebuildCards();
  }

  function updateBusy() {
    rotateButton.disabled = loading || saving;
    rerunButton.disabled = loading || saving;
    fileInput.disabled = loading || saving;
    engineSelect.disabled = loading || saving;
    root.querySelector('.photo-review-grid').inert = loading || saving;
    refreshCount();
  }

  function showTranscript(text) {
    const available = typeof text === 'string' && text.trim().length > 0;
    transcriptText.textContent = available ? text : '';
    transcript.hidden = !available;
    if (!available) transcript.open = false;
  }

  async function readPhoto() {
    lastEngine = engineSelect.value === 'paddle' ? 'paddle' : 'windows';
    const usePaddle = lastEngine === 'paddle';
    const engineName = usePaddle ? 'PaddleOCR' : 'Windows OCR';
    engineSelect.value = 'windows';
    loading = true;
    updateBusy();
    warnings.hidden = true;
    progress.textContent = `正在用本机 ${engineName} 定位和识别字框…`;
    let recognized = false;
    try {
      const image = photo.toDataURL('image/jpeg', .9).split(',')[1];
      if (!image || image.length > 2_800_000) throw Error('size');
      const payload = { image, width: photo.width, height: photo.height };
      if (usePaddle) payload.engine = 'paddle';
      const data = await request('/api/photo-ocr', payload, usePaddle ? 90_000 : 55_000);
      if (data.width !== photo.width || data.height !== photo.height || !Array.isArray(data.boxes)) throw Error('image');
      boxes = data.boxes.slice(0, 256).filter(box => fields.every(field => Number.isFinite(box[field])) && box.w >= 4 && box.h >= 4)
        .map(box => ({ ...fit(box), label: typeof box.label === 'string' && validHan.test(box.label) ? box.label : '',
          confidence: Number.isFinite(box.confidence) ? box.confidence : null, review: Boolean(box.review), reviewed: false }));
      selected = boxes[0] ?? null;
      dirty = false;
      recognized = true;
      showTranscript(data.text);
      const issues = Array.isArray(data.warnings) ? data.warnings.filter(warning => typeof warning === 'string').slice(0, 5) : [];
      if (data.boxes.length > 256) issues.push('只显示前 256 个框。可裁一小块较清晰的样张再试。');
      warnings.textContent = issues.join(' ');
      warnings.hidden = !issues.length;
      progress.textContent = boxes.length ? `${engineName} 已定位 ${boxes.length} 个框，请校对字和边界。` : `${engineName} 未定位到字框。可拖框补字，或换一张更清晰、字与字间隔更大的照片。`;
    } catch (error) {
      const reason = error.name === 'TimeoutError' ? 'timeout' : error.message;
      if (usePaddle) {
        const message = paddleErrors[reason] || localErrors[reason] || 'PaddleOCR 本机识别未完成。';
        progress.textContent = `${message} 可选择 Windows OCR 后点“重新识别”，也可手动拖框补字。`;
      } else {
        progress.textContent = localErrors[reason] || '本机自动识别未完成。可拖框补字，或点重新识别。';
      }
    } finally {
      loading = false;
      if (recognized) rebuildCards();
      updateBusy();
    }
  }

  function cropForBox(box, cropSource = source) {
    const { w, h } = box;
    const { data } = cropSource.getImageData(box.x, box.y, w, h);
    const levels = new Uint32Array(256);
    const luminance = new Uint8Array(w * h);
    for (let index = 0; index < luminance.length; index++) {
      const offset = index * 4;
      const gray = Math.round(.299 * data[offset] + .587 * data[offset + 1] + .114 * data[offset + 2]);
      luminance[index] = gray;
      levels[gray]++;
    }
    let backdrop = 255;
    let paperCount = 0;
    while (backdrop > 0 && (paperCount += levels[backdrop]) < .16 * luminance.length) backdrop--;
    const ink = document.createElement('canvas');
    ink.width = w;
    ink.height = h;
    const pen = ink.getContext('2d');
    const pixels = pen.createImageData(w, h);
    let left = w, right = -1, top = h, bottom = -1, darkness = 0;
    for (let index = 0; index < luminance.length; index++) {
      const alpha = Math.max(0, Math.min(255, (backdrop - luminance[index] - 17) * 4.7));
      pixels.data[index * 4 + 3] = alpha;
      if (alpha < 78) continue;
      const x = index % w;
      const y = Math.floor(index / w);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      darkness++;
    }
    if (darkness < Math.max(6, w * h * .008) || darkness > w * h * .76) throw Error('ink');
    pen.putImageData(pixels, 0, 0);
    left = Math.max(0, left - 2); top = Math.max(0, top - 2);
    right = Math.min(w - 1, right + 2); bottom = Math.min(h - 1, bottom + 2);
    const width = right - left + 1;
    const height = bottom - top + 1;
    const scale = 96 / Math.max(width, height);
    const result = document.createElement('canvas');
    result.width = result.height = 128;
    result.getContext('2d').drawImage(ink, left, top, width, height,
      (128 - width * scale) / 2, (128 - height * scale) / 2, width * scale, height * scale);
    return result;
  }

  get('profile-import').onclick = () => { dialog.showModal(); if (!get('profile-photo-review').hidden) redraw(); };
  get('photo-profile-close').onclick = () => dialog.close();
  fileInput.onchange = async event => {
    const file = event.target.files[0];
    fileInput.value = '';
    if (!file || loading || saving) return;
    if (file.size > 20 * 1024 * 1024) { progress.textContent = '请选择 20 MB 以内的图片。'; return; }
    loading = true;
    updateBusy();
    try {
      const image = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const factor = Math.min(1, 1600 / Math.max(image.width, image.height));
      const width = Math.round(image.width * factor);
      const height = Math.round(image.height * factor);
      if (width < 24 || height < 24) { image.close(); throw Error('size'); }
      photo.width = width;
      photo.height = height;
      source.fillStyle = '#fff';
      source.fillRect(0, 0, width, height);
      source.drawImage(image, 0, 0, width, height);
      image.close();
      boxes = [];
      selected = null;
      dirty = false;
      armedRestart = false;
      setAdding(false);
      saveStatus.textContent = '';
      showTranscript('');
      syncPhoto();
      await readPhoto();
    } catch {
      progress.textContent = '无法打开这张照片。请换一张能正常打开、两边至少为 24 像素的图片。';
    } finally {
      loading = false;
      updateBusy();
    }
  };
  rerunButton.onclick = () => {
    if (dirty && !armedRestart) {
      armedRestart = true;
      rerunButton.textContent = '确认重新识别';
      progress.textContent = '重新识别会替换当前字框。再次点击确认，或继续校对保留修改。';
      return;
    }
    armedRestart = false;
    rerunButton.textContent = '重新识别';
    void readPhoto();
  };
  rotateButton.onclick = () => {
    const rotated = document.createElement('canvas');
    const oldHeight = photo.height;
    rotated.width = oldHeight;
    rotated.height = photo.width;
    const context = rotated.getContext('2d');
    context.translate(oldHeight, 0);
    context.rotate(Math.PI / 2);
    context.drawImage(photo, 0, 0);
    photo.width = rotated.width;
    photo.height = rotated.height;
    source.drawImage(rotated, 0, 0);
    for (const box of boxes) Object.assign(box, { x: oldHeight - box.y - box.h, y: box.x, w: box.h, h: box.w });
    syncPhoto();
    if (!boxes.length && lastEngine === 'windows' && engineSelect.value === 'windows') void readPhoto();
    else progress.textContent = boxes.length ? '照片与现有字框已一起旋转。可继续校对或重新识别。' :
      '照片已旋转。请选择识别方式，再点“重新识别”。';
  };
  get('profile-zoom').onchange = event => { view.style.width = (100 * Number(event.target.value)) + '%'; redraw(); };
  addButton.onclick = () => {
    setAdding(!adding);
    if (adding) progress.textContent = '在照片上拖出一个字的边界，然后填写识别标签。';
  };
  get('profile-review-all').onclick = () => {
    for (const box of boxes) if (canBulkConfirm(box)) { box.reviewed = true; updateCard(box); }
    markDirty(); refreshCount(); redraw();
  };
  boundsInputs.forEach((input, index) => {
    input.onchange = () => {
      if (!selected || !Number.isFinite(input.valueAsNumber)) { positionFields(); return; }
      Object.assign(selected, fit({ ...selected, [fields[index]]: input.valueAsNumber }));
      selected.reviewed = false;
      selected.review = true;
      markDirty(); updateCard(selected, true); refreshCount(); positionFields(); updateCropPreview(); redraw();
    };
  });

  view.onpointerdown = event => {
    if (event.button !== 0 || saving) return;
    const at = point(event);
    const tolerance = 8 * view.width / Math.max(1, view.clientWidth);
    if (adding) gesture = { at, mode: 'new' };
    else {
      let handle = '';
      if (selected) {
        const horizontal = Math.abs(at.x - selected.x) < tolerance ? 'l' : Math.abs(at.x - selected.x - selected.w) < tolerance ? 'r' : '';
        const vertical = Math.abs(at.y - selected.y) < tolerance ? 't' : Math.abs(at.y - selected.y - selected.h) < tolerance ? 'b' : '';
        if (horizontal && vertical) handle = horizontal + vertical;
      }
      const hit = handle ? selected : boxes.findLast(box => at.x >= box.x && at.x <= box.x + box.w && at.y >= box.y && at.y <= box.y + box.h);
      if (!hit) return;
      selectBox(hit);
      gesture = { at, mode: handle || 'move', before: { ...hit } };
    }
    view.setPointerCapture(event.pointerId);
  };
  view.onpointermove = event => {
    if (!gesture) return;
    const at = point(event);
    const dx = at.x - gesture.at.x;
    const dy = at.y - gesture.at.y;
    if (gesture.mode === 'new') {
      gesture.newRect = { x: Math.min(at.x, gesture.at.x), y: Math.min(at.y, gesture.at.y), w: Math.abs(dx), h: Math.abs(dy) };
    } else {
      const { before, mode } = gesture;
      const rect = { ...before };
      if (mode === 'move') { rect.x += dx; rect.y += dy; }
      else {
        if (mode.includes('l')) { const shift = Math.min(before.w - 4, dx); rect.x += shift; rect.w -= shift; }
        if (mode.includes('r')) rect.w += dx;
        if (mode.includes('t')) { const shift = Math.min(before.h - 4, dy); rect.y += shift; rect.h -= shift; }
        if (mode.includes('b')) rect.h += dy;
      }
      Object.assign(selected, fit(rect));
      positionFields();
    }
    redraw();
  };
  view.onpointerup = () => {
    if (!gesture) return;
    const finished = gesture;
    gesture = null;
    if (finished.newRect?.w >= 4 && finished.newRect?.h >= 4) {
      const box = { ...fit(finished.newRect), label: '', confidence: null, review: true, reviewed: false };
      boxes.push(box); selected = box; setAdding(false); markDirty(); rebuildCards();
      cards.get(box).label.focus();
    } else if (finished.before && fields.some(field => finished.before[field] !== selected[field])) {
      selected.reviewed = false;
      selected.review = true;
      markDirty(); updateCard(selected, true); refreshCount(); updateCropPreview(); redraw();
    } else redraw();
  };
  view.onpointercancel = () => {
    if (gesture?.before) Object.assign(selected, gesture.before);
    gesture = null; positionFields(); redraw();
  };

  nameField.oninput = refreshCount;
  saveButton.onclick = async () => {
    if (saving || loading || saveButton.disabled) return;
    const name = nameField.value.trim();
    const chosen = [...approvedBoxes()].slice(0, 48);
    const samples = [];
    for (const [char, box] of chosen) {
      try { samples.push({ char, png: cropForBox(box).toDataURL('image/png').split(',')[1] }); }
      catch {
        selectBox(box);
        cards.get(box).label.focus();
        saveStatus.textContent = `「${char}」的裁字区域太浅或太满，请调框或删除该框。`;
        return;
      }
    }
    const payload = { name, samples };
    if (JSON.stringify(payload).length > 1_000_000) { saveStatus.textContent = '字形合计太大，请少选一些字，或用背景较干净的照片。'; return; }
    saving = true;
    updateBusy();
    saveStatus.textContent = '正在本机保存笔迹档案…';
    try {
      const data = await request('/api/ink-profiles/save', payload, 25_000);
      if (!data.profile || typeof data.profile.id !== 'string') throw Error('service');
      saving = false;
      progress.textContent = `已保存「${data.profile.name}」。可关闭窗口并输入另一段文字。`;
      saveStatus.textContent = `已保存 ${data.profile.count} 个参考字。`;
      boxes = []; selected = null; gesture = null; dirty = false; armedRestart = false;
      photo.width = photo.height = view.width = view.height = 1;
      updateCropPreview();
      nameField.value = '';
      warnings.hidden = true;
      showTranscript('');
      list.replaceChildren(); cards.clear();
      get('profile-photo-review').hidden = true; rotateButton.hidden = true; rerunButton.hidden = true;
      dialog.close();
      onSaved?.(data.profile);
    } catch (error) {
      saveStatus.textContent = localErrors[error.message] || '档案未保存，校对内容已保留。请检查是否至少有 4 个不同的汉字，再试一次。';
    } finally {
      saving = false;
      updateBusy();
    }
  };
  mountAlnumSampleEditor(root, getAlnumProfile, cropForBox);
}

  
function mountAlnumSampleEditor(root, getProfile, cropTile) {
  if (!window.handnoteAlnum || typeof getProfile !== 'function') return;
  root.insertAdjacentHTML('beforeend', `
    <button type="button" class="secondary" id="profile-alnum-import">补录字母和数字</button>
    <p class="status" id="profile-alnum-entry-status" role="status" hidden></p>
    <dialog id="profile-alnum-dialog" aria-labelledby="profile-alnum-title"
      style="width:min(740px,calc(100% - 2rem));max-height:calc(100dvh - 2rem);overflow:auto;border:1px solid var(--line);border-radius:16px;padding:1rem;color:var(--ink);background:var(--paper)">
      <header class="photo-profile-header">
        <h2 id="profile-alnum-title">补录字母和数字</h2>
        <button type="button" id="profile-alnum-close" class="quiet">关闭</button>
      </header>
      <p class="photo-profile-intro" id="profile-alnum-target"></p>
      <p class="photo-profile-intro">选一张本机笔迹照片，拖框圈住一个字符。输入框区分大小写。确认预览后，可先加入几张，再一起保存。</p>
      <label>选择补录照片 <input id="profile-alnum-photo" type="file" accept="image/jpeg,image/png,image/webp,image/bmp"></label>
      <div class="photo-scroller" id="profile-alnum-image-area" hidden>
        <canvas id="profile-alnum-canvas" aria-label="拖动框选单个字母或数字"
          style="display:block;width:100%;height:auto;touch-action:none;cursor:crosshair"></canvas>
      </div>
      <fieldset class="photo-coordinates" id="profile-alnum-coordinates" aria-label="调整裁框像素坐标" hidden>
        <legend>裁框位置</legend>
        <label>左 <input type="number" id="profile-alnum-x" min="0" step="1"></label>
        <label>上 <input type="number" id="profile-alnum-y" min="0" step="1"></label>
        <label>宽 <input type="number" id="profile-alnum-w" min="4" step="1"></label>
        <label>高 <input type="number" id="profile-alnum-h" min="4" step="1"></label>
      </fieldset>
      <div class="photo-crop-preview">
        <canvas id="profile-alnum-preview" width="128" height="128" aria-label="即将保存的单字符预览"></canvas>
        <label>字符 <input id="profile-alnum-label" type="text" maxlength="1" size="2" autocomplete="off" spellcheck="false" placeholder="A"></label>
        <label><input type="checkbox" id="profile-alnum-confirm" disabled> 确认字符和裁框</label>
        <button type="button" class="secondary" id="profile-alnum-add" disabled>加入待保存</button>
      </div>
      <p id="profile-alnum-status" class="status" role="status"></p>
      <p id="profile-alnum-stored" class="status"></p>
      <ul id="profile-alnum-queue" aria-label="待保存样张"></ul>
      <footer class="photo-profile-footer"><button type="button" class="primary" id="profile-alnum-save" disabled>保存补录样张</button></footer>
    </dialog>`);
  const get = id => root.querySelector('#profile-alnum-' + id);
  const store = window.handnoteAlnum;
  const dialog = get('dialog'), fileInput = get('photo'), view = get('canvas'), preview = get('preview');
  const label = get('label'), confirm = get('confirm'), add = get('add'), save = get('save');
  const status = get('status'), close = get('close'), entry = get('entry-status');
  const canvas = document.createElement('canvas');
  const source = canvas.getContext('2d', {willReadFrequently:true});
  const pen = view.getContext('2d');
  const samplePen = preview.getContext('2d');
  const keys = ['x', 'y', 'w', 'h'];
  const queue = new Map();
  let chosen, stored = new Map(), cropped = null, box = null, gesture = null;
  let readyPhoto = false, busy = false, revision = 0;
  const text = () => label.value.trim();

  function refreshControls() {
    const char = text();
    const usable = !!cropped && store.isChar(char) && !queue.has(char) && !stored.has(char);
    confirm.disabled = busy || !usable;
    add.disabled = busy || !usable || !confirm.checked;
    save.disabled = busy || !queue.size;
    close.disabled = fileInput.disabled = label.disabled = busy;
    for (const key of keys) get(key).disabled = busy;
  }

  function redraw() {
    if (!readyPhoto) return;
    pen.clearRect(0, 0, view.width, view.height);
    pen.drawImage(canvas, 0, 0);
    if (!box) return;
    pen.lineWidth = Math.max(2, view.width / 450);
    pen.strokeStyle = '#12816b';
    pen.strokeRect(box.x, box.y, box.w, box.h);
  }

  function updateCrop() {
    confirm.checked = false;
    cropped = null;
    samplePen.clearRect(0, 0, 128, 128);
    if (box && box.w >= 4 && box.h >= 4) {
      try {
        cropped = cropTile(box, source);
        samplePen.drawImage(cropped, 0, 0);
        status.textContent = '检查预览是否只有一个字符、笔画是否完整。';
      } catch { status.textContent = '这个框的笔迹无法清楚提取。请重新框选。'; }
      for (const key of keys) get(key).value = box[key];
      get('coordinates').hidden = false;
    }
    redraw();
    refreshControls();
  }

  function fitBox(x, y, w, h) {
    x = Math.max(0, Math.min(canvas.width - 4, Math.round(x)));
    y = Math.max(0, Math.min(canvas.height - 4, Math.round(y)));
    return {x, y, w:Math.max(4, Math.min(canvas.width - x, Math.round(w))),
      h:Math.max(4, Math.min(canvas.height - y, Math.round(h)))};
  }

  function point(event) {
    const r = view.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return {x: Math.max(0, Math.min(view.width, (event.clientX-r.left)*view.width/r.width)),
      y: Math.max(0, Math.min(view.height, (event.clientY-r.top)*view.height/r.height))};
  }

  function selection(a, b) {
    const x = Math.round(Math.min(a.x, b.x)), y = Math.round(Math.min(a.y, b.y));
    const width = Math.round(Math.max(a.x, b.x)) - x, height = Math.round(Math.max(a.y, b.y)) - y;
    return width < 4 || height < 4 ? null : fitBox(x, y, width, height);
  }

  function list() {
    get('stored').textContent = stored.size ? '本机已保存：' + [...stored.keys()].sort().join(' ') : '这个档案暂未补录字母或数字。';
    const items = [];
    for (const char of queue.keys()) {
      const item = document.createElement('li');
      item.append(document.createTextNode(char + ' '));
      const remove = document.createElement('button');
      remove.className = 'quiet';
      remove.type = 'button';
      remove.textContent = '移除';
      remove.setAttribute('aria-label', '移除待保存字符 ' + char);
      remove.onclick = () => { if (!busy) { queue.delete(char); list(); } };
      item.append(remove);
      items.push(item);
    }
    get('queue').replaceChildren(...items);
    refreshControls();
  }

  get('import').onclick = async () => {
    if (busy || dialog.open) return;
    const profile = getProfile();
    if (!profile) {
      entry.hidden = false;
      entry.textContent = '请先选择一个已导入的照片档案，再补录字母和数字。';
      return;
    }
    entry.hidden = true;
    if (chosen?.id !== profile.id) {
      queue.clear();
      stored = new Map();
      readyPhoto = false; cropped = box = gesture = null;
      fileInput.value = label.value = '';
      confirm.checked = false;
      get('image-area').hidden = get('coordinates').hidden = true;
      samplePen.clearRect(0, 0, 128, 128);
    }
    chosen = {id:profile.id, name:profile.name};
    get('target').textContent = '补录到档案「' + chosen.name + '」。样张保存在这个浏览器中；已保存的字符会保留。';
    status.textContent = '正在读取已保存样张。';
    dialog.showModal();
    busy = true;
    refreshControls();
    try {
      stored = await store.load(chosen.id);
      status.textContent = readyPhoto ? '圈住一个字母或数字。' : '请选择清晰的照片。';
    } catch { status.textContent = '暂时读不到本机样张。可以重新打开后重试。'; }
    finally { busy = false; list(); }
  };

  close.onclick = () => dialog.close();
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });

  fileInput.onchange = async () => {
    const file = fileInput.files[0];
    if (!file || busy) return;
    const job = ++revision;
    readyPhoto = false;
    cropped = box = gesture = null;
    get('image-area').hidden = get('coordinates').hidden = true;
    confirm.checked = false;
    samplePen.clearRect(0, 0, 128, 128);
    busy = true;
    refreshControls();
    let bitmap;
    try {
      if (file.size > 12 * 1024 * 1024) throw Error('size');
      bitmap = await createImageBitmap(file, {imageOrientation:'from-image'});
      if (job !== revision) return;
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      canvas.width = view.width = Math.max(4, Math.round(bitmap.width * scale));
      canvas.height = view.height = Math.max(4, Math.round(bitmap.height * scale));
      source.fillStyle = 'white';
      source.fillRect(0, 0, canvas.width, canvas.height);
      source.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      readyPhoto = true;
      cropped = box = gesture = null;
      confirm.checked = false;
      samplePen.clearRect(0, 0, 128, 128);
      get('image-area').hidden = false;
      get('coordinates').hidden = true;
      status.textContent = '在照片上拖框选一个字符。';
      redraw();
    } catch (error) {
      status.textContent = error.message === 'size' ? '请选择不超过 12 MB 的照片。' : '这张照片无法读取。';
    } finally {
      bitmap?.close();
      fileInput.value = '';
      busy = false;
      refreshControls();
    }
  };

  view.onpointerdown = event => {
    if (busy || !readyPhoto || event.button !== 0) return;
    const p = point(event);
    if (!p) return;
    gesture = {id:event.pointerId, from:p};
    view.setPointerCapture(event.pointerId);
    box = null;
    updateCrop();
    event.preventDefault();
  };
  view.onpointermove = event => {
    if (!gesture || gesture.id !== event.pointerId) return;
    const p = point(event);
    if (p) { box = selection(gesture.from, p); redraw(); }
  };
  view.onpointerup = event => {
    if (!gesture || gesture.id !== event.pointerId) return;
    const p = point(event);
    box = p && selection(gesture.from, p);
    gesture = null;
    get('coordinates').hidden = !box;
    if (!box) status.textContent = '请拖出一个能包住整个字符的框。';
    updateCrop();
  };
  view.onpointercancel = () => { gesture = box = null; get('coordinates').hidden = true; updateCrop(); };
  for (const key of keys) get(key).onchange = () => {
    if (!readyPhoto || busy || !box) return;
    const values = keys.map(k => get(k).valueAsNumber);
    if (!values.every(Number.isFinite)) return;
    box = fitBox(...values);
    updateCrop();
  };

  label.oninput = () => {
    confirm.checked = false;
    if (stored.has(text())) status.textContent = '这个字符已经保存，原样张会保留。';
    else if (queue.has(text())) status.textContent = '这个字符已经在待保存列表里。';
    else if (cropped) status.textContent = '检查字符和预览，并确认大小写。';
    refreshControls();
  };
  confirm.onchange = refreshControls;
  add.onclick = () => {
    refreshControls();
    if (add.disabled) return;
    const char = text();
    queue.set(char, {char, png:cropped.toDataURL('image/png').split(',')[1]});
    label.value = '';
    box = null;
    get('coordinates').hidden = true;
    updateCrop();
    status.textContent = '已加入待保存。可以再圈一个字符。';
    list();
  };

  save.onclick = async () => {
    if (busy || !chosen || !queue.size) return;
    if (getProfile()?.id !== chosen.id) {
      status.textContent = '当前档案已更改。请关闭并为正确的档案补录。';
      return;
    }
    const profileId = chosen.id;
    busy = true;
    refreshControls();
    status.textContent = '正在保存到本机。';
    try {
      const result = await store.save(profileId, [...queue.values()]);
      for (const [char, sample] of queue) if (!stored.has(char)) stored.set(char, sample.png);
      queue.clear();
      status.textContent = `已保存 ${result.added} 个新样张。` + (result.existing ? `保留 ${result.existing} 个已有样张。` : '');
      window.dispatchEvent(new CustomEvent('handnote-alnum-saved',{detail:{profileId,added:result.added}}));
    } catch {
      status.textContent = '没有保存。请检查预览中的笔画后重试，待保存样张仍在。';
    } finally { busy = false; list(); }
  };
}