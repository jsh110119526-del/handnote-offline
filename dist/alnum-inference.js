'use strict';

(() => {
  // Zhi Mang Xing (OFL 1.1) supplies the base paths for all 62 ASCII forms.
  // Redraw their centerlines with the selected pen width. Thick joints never
  // inherit the size of the brush outline that supplied the glyph.
  const EM = 112;
  const FONT = EM + 'px "Handnote"';
  const isChar = value => typeof value === 'string' && /^[A-Za-z0-9]$/.test(value);
  const clip = (value, min, max) => Math.max(min, Math.min(max, value));
  const bases = new Map();
  const diagnostics = {painted: 0, fallback: 0, weightKeptOriginal: 0, fromPage: 0};
  let fontReady = false;
  let loading;

  function supportsStyle(style) {
    return !!style && Number.isInteger(style.samples) && style.samples >= 4 && style.samples <= 48 &&
      [[style.weight, .72, 1.28], [style.slant, -.11, .11], [style.width, .86, 1.14]].every(
        ([value, lo, hi]) => Number.isFinite(value) && value >= lo && value <= hi
      );
  }

  async function ready() {
    if (fontReady) return true;
    if (loading) return loading;
    if (!document.fonts) return false;
    loading = document.fonts.load(FONT, 'AaGgjqQ0123456789').then(faces => {
      fontReady = faces.some(face => face.family.replaceAll('"', '').replaceAll("'", '') === 'Handnote' &&
        face.status === 'loaded');
      return fontReady;
    }, () => false).finally(() => { loading = undefined; });
    return loading;
  }

  function workCanvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas.getContext('2d', {willReadFrequently: true});
  }

  // Topology-preserving thinning (Zhang–Suen), like the separate Han fine pen.
  // The raster has a blank margin, so each ink point has eight neighbors.
  function thin(mask, width, height) {
    const compass = [-width, 1-width, 1, 1+width, width, width-1, -1, -1-width];
    const pending = [];
    let changed;
    do {
      changed = false;
      for (const pass of [0, 1]) {
        pending.length = 0;
        for (let y = 1; y < height - 1; y++) {
          for (let x = 1; x < width - 1; x++) {
            const i = y * width + x;
            if (!mask[i]) continue;
            const n = mask[i-width], e = mask[i+1], s = mask[i+width], w = mask[i-1];
            if (pass === 0 ? (n*e*s || e*s*w) : (n*e*w || n*s*w)) continue;
            let count = 0, rises = 0, previous = mask[i + compass[7]];
            for (const offset of compass) {
              const next = mask[i + offset];
              count += next;
              rises += +(!previous && next);
              previous = next;
            }
            if (count >= 2 && count <= 6 && rises === 1) pending.push(i);
          }
        }
        for (const i of pending) mask[i] = 0;
        changed ||= pending.length > 0;
      }
    } while (changed);
  }

  // Compare 8-connected ink and 4-connected paper, including interior counters.
  function topology(mask, width) {
    const seen = new Uint8Array(mask.length);
    const queue = new Int32Array(mask.length);
    const height = mask.length / width;
    let pieces = 0, holes = 0;
    for (let root = 0; root < mask.length; root++) {
      if (seen[root]) continue;
      const ink = mask[root];
      let tail = 1, border = false;
      queue[0] = root;
      seen[root] = 1;
      for (let head = 0; head < tail; head++) {
        const i = queue[head], x = i % width, y = (i - x) / width;
        border ||= x === 0 || y === 0 || x === width-1 || y === height-1;
        for (let yy = Math.max(0,y-1); yy <= Math.min(height-1,y+1); yy++) {
          for (let xx = Math.max(0,x-1); xx <= Math.min(width-1,x+1); xx++) {
            if (!ink && xx !== x && yy !== y) continue;
            const next = yy*width + xx;
            if (seen[next] || mask[next] !== ink) continue;
            seen[next] = 1;
            queue[tail++] = next;
          }
        }
      }
      if (ink) pieces++;
      else if (!border) holes++;
    }
    return pieces + '/' + holes;
  }

  function trace(mask, width, bx, by) {
    const links = new Map();
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const next = [];
      for (const dy of [-width, 0, width]) {
        for (const dx of [-1, 0, 1]) {
          if ((!dx && !dy) || !mask[i+dx+dy]) continue;
          // An orthogonal route already links the corners. Adding the
          // diagonal would draw an extra stroke across small joins.
          if (dx && dy && (mask[i+dx] || mask[i+dy])) continue;
          next.push(i + dx + dy);
        }
      }
      links.set(i, next);
    }

    const seen = new Set();
    const paths = [];
    const edge = (i, j) => Math.min(i,j)*mask.length + Math.max(i,j);
    const point = i => [i % width - bx + .5, Math.floor(i / width) - by + .5];
    const visit = (start, next) => {
      const run = [point(start)];
      let i = start, j = next;
      while (j !== undefined && !seen.has(edge(i,j))) {
        seen.add(edge(i,j));
        run.push(point(j));
        const follow = links.get(j);
        if (follow.length !== 2) break;
        const previous = i;
        i = j;
        j = follow.find(k => k !== previous);
      }
      if (run.length > 1) paths.push(run);
    };
    for (const [i, next] of links) {
      if (next.length === 0) paths.push([point(i)]);
      else if (next.length !== 2) for (const j of next) visit(i, j);
    }
    for (const [i, next] of links) {
      for (const j of next) visit(i, j);
    }
    return paths;
  }

  function buildBase(char) {
    const probe = workCanvas(1, 1);
    if (!probe) return null;
    probe.font = FONT;
    probe.textBaseline = 'alphabetic';
    const {actualBoundingBoxLeft: left, actualBoundingBoxRight: right,
      actualBoundingBoxAscent: up, actualBoundingBoxDescent: down} = probe.measureText(char);
    if (![left, right, up, down].every(Number.isFinite) || left + right <= 0 || up + down <= 0) return null;
    const pad = 6;
    const minX = Math.floor(-left), maxX = Math.ceil(right);
    const minY = Math.floor(-up), maxY = Math.ceil(down);
    const width = maxX - minX + pad*2, height = maxY - minY + pad*2;
    if (width < 8 || height < 8 || width > 192 || height > 192) return null;
    const context = workCanvas(width, height);
    if (!context) return null;
    const bx = pad - minX, by = pad - minY;
    context.font = FONT;
    context.textBaseline = 'alphabetic';
    context.fillText(char, bx, by);
    const {data} = context.getImageData(0, 0, width, height);
    const mask = new Uint8Array(width * height);
    for (let i = 0, p = 3; i < mask.length; i++, p += 4) mask[i] = +(data[p] >= 128);
    const original = topology(mask, width);
    thin(mask, width, height);
    if (topology(mask, width) !== original) return null;
    const paths = trace(mask, width, bx, by);
    return paths.length ? {paths, minX, maxX, minY, maxY} : null;
  }

  function drawAttempt(context, char, advance, size, style, ink) {
    if (!fontReady || !isChar(char) || !supportsStyle(style) ||
        !Number.isFinite(advance) || advance <= 0 || !Number.isFinite(size) || size <= 0 ||
        !Array.isArray(ink) || ink.length !== 3 ||
        !ink.every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255)) return false;
    if (!bases.has(char)) bases.set(char, buildBase(char));
    const base = bases.get(char);
    if (!base) return false;

    const fromPage = Number.isFinite(style.penWidthAt42) && style.penWidthAt42 > 0;
    const lineWidth = size / 42 * (fromPage ? clip(style.penWidthAt42, .65, 2) : 1.42 * style.weight);
    const unit = size / EM;
    const horizontal = (x, y) => unit * (style.width*x + style.slant*y);
    const corners = [base.minX, base.maxX].flatMap(x => [base.minY, base.maxY].map(y => horizontal(x,y)));
    const first = Math.min(...corners), span = Math.max(...corners) - first;
    if (!(span > 0)) return false;
    const squeeze = Math.min(1, advance * .98 / span);
    const left = (advance - span*squeeze)/2 - first*squeeze;
    const points = new Path2D(), lines = new Path2D();

    for (const path of base.paths) {
      const placeX = ([x,y]) => horizontal(x,y)*squeeze + left;
      const placeY = ([,y]) => unit*y;
      const x = placeX(path[0]), y = placeY(path[0]);
      if (path.length === 1) {
        points.moveTo(x + lineWidth/2, y);
        points.arc(x, y, lineWidth/2, 0, 2*Math.PI);
        continue;
      }
      lines.moveTo(x,y);
      // Interpolate over the subpixel raster stair-steps while keeping each
      // branch anchored at its junction and preserving the basis glyph's case.
      for (let i = 1; i < path.length - 1; i++) {
        const a = path[i], b = path[i+1];
        lines.quadraticCurveTo(placeX(a), placeY(a), (placeX(a)+placeX(b))/2, (placeY(a)+placeY(b))/2);
      }
      lines.lineTo(placeX(path.at(-1)), placeY(path.at(-1)));
    }

    context.save();
    try {
      context.lineWidth = lineWidth;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.setLineDash([]);
      context.fillStyle = context.strokeStyle = 'rgb(' + ink.join(',') + ')';
      context.stroke(lines);
      context.fill(points);
    } finally { context.restore(); }
    diagnostics.painted++;
    diagnostics.fromPage += +fromPage;
    return true;
  }

  function draw(context, char, advance, size, style, ink) {
    try {
      if (drawAttempt(context, char, advance, size, style, ink)) return true;
    } catch {
      // A failure stays on the ordinary layout path and remains visible in
      // the app's fallback report.
    }
    diagnostics.fallback++;
    return false;
  }

  window.handnoteAlnumInference = Object.freeze({
    ready, supportsStyle, draw,
    getDiagnostics: () => ({...diagnostics}),
    resetDiagnostics: () => { for (const key of Object.keys(diagnostics)) diagnostics[key] = 0; },
  });
})();
