'use strict';

(() => {
  // The cached bitmap sets the pen diameter; integrity is decided again after
  // the browser applies the real scale, subpixel translation and rotation.
  const diameter = 2.8;
  const guardCutoffs = [160, 128, 105, 80];
  const tiles = new WeakMap();
  const stats = {
    painted: 0, repaired: 0, fallback: 0, repairedPixels: 0, removedAlpha: 0, originalAlpha: 0,
    softContour: 0, locallyRetained: 0, initialRepairRejected: 0, initialJoinRejected: 0,
    initialCounterRejected: 0, initialReductionRejected: 0, initialRepairBudgetRejected: 0,
    unsupported: 0, invalidPatch: 0, missingTile: 0, failedReadback: 0, localErosion: 0,
  };
  let reader;
  let originalPatch;
  let penPatch;

  function surface(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return { canvas, ink: canvas.getContext('2d', { willReadFrequently: true }) };
  }

  function reset(reuse, width, height) {
    if (!reuse || reuse.canvas.width !== width || reuse.canvas.height !== height) return surface(width, height);
    reuse.ink.resetTransform();
    reuse.ink.clearRect(0, 0, width, height);
    return reuse;
  }

  function neighbors(index, width, height, visit) {
    const x = index % width;
    const y = (index - x) / width;
    for (let dy = Math.max(-1, -y); dy <= Math.min(1, height - 1 - y); dy++) {
      for (let dx = Math.max(-1, -x); dx <= Math.min(1, width - 1 - x); dx++) {
        if (dx || dy) visit(index + dy * width + dx);
      }
    }
  }

  function islands(alpha, width, height, cutoff, background = false) {
    const labels = new Int32Array(alpha.length);
    const parts = [null];
    for (let i = 0; i < alpha.length; i++) {
      if ((alpha[i] >= cutoff) === background || labels[i]) continue;
      const id = parts.length;
      const part = [i];
      labels[i] = id;
      for (let k = 0; k < part.length; k++) {
        neighbors(part[k], width, height, q => {
          if (background && q % width !== part[k] % width && Math.floor(q / width) !== Math.floor(part[k] / width)) return;
          if ((alpha[q] >= cutoff) === background || labels[q]) return;
          labels[q] = id;
          part.push(q);
        });
      }
      parts.push(part);
    }
    return { labels, parts };
  }

  function skeleton(alpha, width, height) {
    const stride = width + 2;
    const mask = new Uint8Array(stride * (height + 2));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) mask[(y + 1) * stride + x + 1] = +(alpha[y * width + x] >= 128);
    }
    const compass = [-stride, 1-stride, 1, 1+stride, stride, stride-1, -1, -1-stride];
    const pending = [];
    for (let iteration = 0; iteration < Math.max(width, height); iteration++) {
      let changed = false;
      for (const pass of [0, 1]) {
        pending.length = 0;
        for (let y = 1; y <= height; y++) {
          for (let x = 1; x <= width; x++) {
            const i = y * stride + x;
            if (!mask[i]) continue;
            const north = mask[i - stride], east = mask[i + 1], south = mask[i + stride], west = mask[i - 1];
            if (pass === 0 ? (north * east * south || east * south * west)
                           : (north * east * west || north * south * west)) continue;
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
        changed = changed || pending.length > 0;
      }
      if (!changed) break;
    }
    const center = new Uint8Array(alpha.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) center[y * width + x] = mask[(y + 1) * stride + x + 1];
    }
    return center;
  }

  function channel(frame) {
    const alpha = new Uint8Array(frame.width * frame.height);
    for (let i = 0, p = 3; i < alpha.length; i++, p += 4) alpha[i] = frame.data[p];
    return alpha;
  }

  function markSegment(ink, width, height, x, y, dx, dy) {
    const length = dx * dx + dy * dy;
    for (let yy = Math.max(0, Math.min(y, y + dy) - 2); yy <= Math.min(height - 1, Math.max(y, y + dy) + 2); yy++) {
      for (let xx = Math.max(0, Math.min(x, x + dx) - 2); xx <= Math.min(width - 1, Math.max(x, x + dx) + 2); xx++) {
        const projection = length ? Math.max(0, Math.min(1, ((xx - x) * dx + (yy - y) * dy) / length)) : 0;
        const dist = Math.hypot(xx - x - projection * dx, yy - y - projection * dy);
        const coverage = Math.max(0, Math.min(1, diameter / 2 + .5 - dist));
        const i = yy * width + xx;
        ink[i] = Math.max(ink[i], Math.round(coverage * 255));
      }
    }
  }

  function fineTile(image, x, y, width, height) {
    let images = tiles.get(image);
    if (!images) tiles.set(image, images = new Map());
    const key = [x, y, width, height].join(':');
    if (images.has(key)) return images.get(key);
    reader = reset(reader, width, height);
    reader.ink.drawImage(image, x, y, width, height, 0, 0, width, height);
    const source = reader.ink.getImageData(0, 0, width, height);
    const alpha = channel(source);
    const center = skeleton(alpha, width, height);
    const outline = islands(alpha, width, height, 128);
    for (const part of outline.parts.slice(1)) {
      if (!part.some(i => center[i])) {
        const brightest = part.reduce((a, b) => alpha[a] >= alpha[b] ? a : b);
        center[brightest] = 1;
      }
    }
    if (!center.some(Boolean)) {
      images.set(key, null);
      return null;
    }
    const ink = new Uint8Array(alpha.length);
    const segments = [[1, 0], [-1, 1], [0, 1], [1, 1]];
    for (let i = 0; i < center.length; i++) {
      if (!center[i]) continue;
      const xx = i % width, yy = (i - xx) / width;
      markSegment(ink, width, height, xx, yy, 0, 0);
      for (const [dx, dy] of segments) {
        if (xx + dx >= 0 && xx + dx < width && yy + dy < height && center[i + dx + dy * width]) {
          markSegment(ink, width, height, xx, yy, dx, dy);
        }
      }
    }
    // Retain tiny source marks and keep separate native strokes separate.
    for (const part of outline.parts.slice(1)) {
      if (part.length <= 9) for (const i of part) ink[i] = Math.max(alpha[i], ink[i]);
    }
    const colorIndex = alpha.findIndex(a => a >= 128) * 4;
    const pen = surface(width, height);
    const frame = pen.ink.createImageData(width, height);
    for (let i = 0, p = 0; i < ink.length; i++, p += 4) {
      frame.data[p] = source.data[colorIndex];
      frame.data[p + 1] = source.data[colorIndex + 1];
      frame.data[p + 2] = source.data[colorIndex + 2];
      frame.data[p + 3] = Math.min(ink[i], alpha[i]);
    }
    pen.ink.putImageData(frame, 0, 0);
    images.set(key, pen.canvas);
    return pen.canvas;
  }

  function joined(base, fine, width, height, cutoff, repair, protection = null) {
    const source = islands(base, width, height, cutoff);
    const result = islands(fine, width, height, cutoff);
    const partsByOwner = source.parts.map(() => []);
    for (const part of result.parts.slice(1)) partsByOwner[source.labels[part[0]]].push(part);
    if (partsByOwner[0].length) return false;

    for (let owner = 1; owner < source.parts.length; owner++) {
      const connected = partsByOwner[owner];
      if (connected.length === 1) continue;
      if (!repair) return false;
      const restore = i => { fine[i] = Math.max(fine[i], Math.min(base[i], cutoff + 4)); };
      if (!connected.length) {
        // A detached substantial stroke must keep its original pixels if its
        // centerline is too faint at this scale. Retain just that component.
        const original = source.parts[owner];
        if (original.length > 6) {
          if (!protection) return false;
          for (const i of original) fine[i] = base[i];
          protection.retained = true;
        } else {
          for (const i of original) restore(i);
        }
        continue;
      }
      // Shortest bridges entirely within the original pixels. Seed the
      // largest surviving fragment, and connect the nearest pixel of each
      // remaining fragment through its parent chain.
      connected.sort((a, b) => b.length - a.length);
      const first = connected[0];
      const queue = first.slice();
      const parent = new Int32Array(base.length);
      parent.fill(-2);
      const depth = new Uint16Array(base.length);
      for (const i of first) parent[i] = -1;
      for (let k = 0; k < queue.length; k++) {
        const current = queue[k];
        neighbors(current, width, height, next => {
          if (parent[next] !== -2 || source.labels[next] !== owner) return;
          parent[next] = current;
          depth[next] = depth[current] + 1;
          queue.push(next);
        });
      }
      for (const part of connected.slice(1)) {
        let i = part.reduce((a, b) => depth[a] <= depth[b] ? a : b);
        if (parent[i] === -2) return false;
        while (i >= 0) {
          restore(i);
          i = parent[i];
        }
      }
    }
    return true;
  }

  function counters(base, fine, width, height, cutoff, repair) {
    // Use dual connectivity (8 adjacent ink / 4 adjacent paper) so opening a
    // loop through a corner does not pass merely because the ink stays joined.
    const source = islands(base, width, height, cutoff, true);
    const result = islands(fine, width, height, cutoff, true);
    const originals = result.parts.map(() => new Set());
    for (let i = 0; i < base.length; i++) {
      if (source.labels[i]) originals[result.labels[i]].add(source.labels[i]);
    }
    const restore = i => { fine[i] = Math.max(fine[i], Math.min(base[i], cutoff + 4)); };
    for (let id = 1; id < originals.length; id++) {
      const owners = originals[id];
      if (owners.size === 1) continue;
      if (!repair) return false;
      if (!owners.size) {
        // A hole newly carved inside an original stroke is also a shape change.
        for (const i of result.parts[id]) restore(i);
        continue;
      }
      for (const owner of owners) {
        if (owner === source.labels[0]) continue; // exterior paper has no rim to restore
        for (const i of source.parts[owner]) {
          const x = i % width;
          for (const next of [i-width, i+width, x > 0 ? i-1 : -1, x+1 < width ? i+1 : -1]) {
            if (next >= 0 && next < base.length && base[next] >= cutoff) restore(next);
          }
        }
      }
    }
    return true;
  }


  // Digital simple points preserve 8-connected ink and 4-connected paper.
  // Keep endpoints as well as every independent source component and counter.
  const ring = [[0,-1], [1,-1], [1,0], [1,1], [0,1], [-1,1], [-1,0], [-1,-1]];
  function removablePattern(pattern) {
    function groups(ink) {
      let seen = 0, count = 0;
      for (let start = 0; start < ring.length; start++) {
        if ((!ink && start % 2 !== 0) || (seen & (1 << start)) || !!(pattern & (1 << start)) !== ink) continue;
        count++;
        let queue = [start];
        seen |= 1 << start;
        for (let head = 0; head < queue.length; head++) {
          const [x,y] = ring[queue[head]];
          for (let i = 0; i < ring.length; i++) {
            if ((seen & (1 << i)) || !!(pattern & (1 << i)) !== ink) continue;
            const [xx,yy] = ring[i];
            const dx = Math.abs(xx-x), dy = Math.abs(yy-y);
            if (ink ? Math.max(dx,dy) > 1 : dx + dy !== 1) continue;
            seen |= 1 << i;
            queue.push(i);
          }
        }
      }
      return count;
    }
    return !!(pattern & (pattern-1)) && groups(true) === 1 && groups(false) === 1;
  }
  const removablePatterns = Uint8Array.from({length:256}, (_, i) => +removablePattern(i));

  function erodeNative(base, target, width, height, original) {
    const keep = new Uint8Array(base.length);
    for (const cutoff of guardCutoffs) {
      const {parts} = islands(base, width, height, cutoff);
      for (let id = 1; id < parts.length; id++) {
        const part = parts[id];
        if (part.length <= 6 || !part.some(i => target[i] >= cutoff)) {
          for (const i of part) keep[i] = 1;
        }
      }
    }
    const pixels = [];
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = y*width + x;
        if (!keep[i] && target[i] < base[i]) pixels.push(i);
      }
    }
    const offsets = ring.map(([x,y]) => y*width+x);
    pixels.sort((a,b) => target[a] - target[b] || base[a] - base[b]);
    const fine = base.slice();
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const i of pixels) {
        let proposed = target[i];
        if (proposed >= fine[i]) continue;
        for (const cutoff of guardCutoffs) {
          if (fine[i] < cutoff || proposed >= cutoff) continue;
          let pattern = 0;
          for (let j = 0; j < offsets.length; j++) pattern |= +(fine[i+offsets[j]] >= cutoff) << j;
          if (!removablePatterns[pattern]) {
            proposed = cutoff;
            break;
          }
        }
        if (proposed < fine[i]) {
          fine[i] = proposed;
          changed = true;
        }
      }
      if (!changed) break;
    }
    let after = 0, restored = 0, sourceShape = 0, changedShape = 0;
    for (let i = 0; i < fine.length; i++) {
      after += fine[i];
      restored += +(fine[i] > target[i]);
      sourceShape += +(base[i] >= 128);
      changedShape += +(base[i] >= 128 && fine[i] < 128);
    }
    if (!original || !after || after > original * .88 || changedShape < sourceShape * .09) {
      return {rejected: 'initialReductionRejected'};
    }
    if (restored > width * height * .10) return {rejected: 'initialRepairBudgetRejected'};
    for (const cutoff of guardCutoffs) {
      if (!joined(base, fine, width, height, cutoff, false)) return {rejected: 'initialJoinRejected'};
      if (!counters(base, fine, width, height, cutoff, false)) return {rejected: 'initialCounterRejected'};
    }
    return {fine, after, restored, eroded: true};
  }

  function trial(base, target, width, height, original, retain, protection) {
    // Reintroduce only original contour ink around the centerline, leaving
    // the centerline itself unattenuated. Keep all topology guards.
    const fine = Uint8Array.from(target, (value, i) => Math.round(value + (base[i] - value) * retain));
    const beforeRepair = fine.slice();
    for (const cutoff of guardCutoffs) {
      if (!counters(base, fine, width, height, cutoff, true) ||
          !joined(base, fine, width, height, cutoff, true, protection)) {
        return {rejected: 'initialRepairRejected'};
      }
    }
    for (const cutoff of guardCutoffs) {
      if (!joined(base, fine, width, height, cutoff, false)) return {rejected: 'initialJoinRejected'};
      if (!counters(base, fine, width, height, cutoff, false)) return {rejected: 'initialCounterRejected'};
    }
    let after = 0, restored = 0;
    for (let i = 0; i < fine.length; i++) {
      after += fine[i];
      restored += +(fine[i] > beforeRepair[i]);
    }
    if (!original || after === 0 || after > original * .88) return {rejected: 'initialReductionRejected'};
    if (restored > width * height * .10) return {rejected: 'initialRepairBudgetRejected'};
    return {fine, after, restored, retain, retained: !!protection?.retained};
  }

  function draw(ctx, image, sx, sy, sw, sh, dx, dy, dw, dh, track = true) {
    // No readback for unsupported contexts or nonstandard composition.
    if (!image || ![sx, sy, sw, sh].every(Number.isInteger) || sw < 8 || sh < 8 || sw > 192 || sh > 192 ||
        ![dx, dy, dw, dh].every(Number.isFinite) || dw <= 0 || dh <= 0 ||
        ctx.globalCompositeOperation !== 'source-over' || ctx.filter !== 'none' || ctx.shadowBlur ||
        ctx.shadowOffsetX || ctx.shadowOffsetY) {
      if (track) stats.unsupported++;
      return false;
    }
    const attempt = () => {
      const m = ctx.getTransform();
      const quad = [[dx,dy], [dx+dw,dy], [dx,dy+dh], [dx+dw,dy+dh]];
      const xs = quad.map(([x,y]) => m.a*x + m.c*y + m.e);
      const ys = quad.map(([x,y]) => m.b*x + m.d*y + m.f);
      const left = Math.floor(Math.min(...xs)) - 1, top = Math.floor(Math.min(...ys)) - 1;
      const width = Math.ceil(Math.max(...xs)) + 1 - left, height = Math.ceil(Math.max(...ys)) + 1 - top;
      if (!Number.isFinite(width + height) || width < 12 || height < 12 || width > 180 || height > 180) {
        if (track) stats.invalidPatch++;
        return false;
      }
      const tile = fineTile(image, sx, sy, sw, sh);
      if (!tile) {
        if (track) stats.missingTile++;
        return false;
      }
      originalPatch = reset(originalPatch, width, height);
      penPatch = reset(penPatch, width, height);
      for (const patch of [originalPatch, penPatch]) {
        patch.ink.setTransform(m.a, m.b, m.c, m.d, m.e-left, m.f-top);
        patch.ink.globalAlpha = ctx.globalAlpha;
        patch.ink.imageSmoothingEnabled = ctx.imageSmoothingEnabled;
        patch.ink.imageSmoothingQuality = ctx.imageSmoothingQuality;
      }
      originalPatch.ink.drawImage(image, sx, sy, sw, sh, dx, dy, dw, dh);
      penPatch.ink.drawImage(tile, 0, 0, sw, sh, dx, dy, dw, dh);
      const frame = originalPatch.ink.getImageData(0, 0, width, height);
      const base = channel(frame);
      const target = channel(penPatch.ink.getImageData(0, 0, width, height));
      let original = 0, rawTarget = 0;
      for (let i = 0; i < target.length; i++) {
        target[i] = Math.min(target[i], base[i]);
        original += base[i];
        rawTarget += target[i];
      }
      let result = trial(base, target, width, height, original, 0, null);
      if (result.rejected) {
        if (track) stats[result.rejected]++;
        // All retries restore ink. If even the raw target cannot remove
        // enough, the original already sits near this pen's width.
        if (!original || rawTarget > original * .88) return false;
        if (result.rejected === 'initialRepairRejected') {
          result = trial(base, target, width, height, original, 0, {retained: false});
        }
        if (result.rejected) result = erodeNative(base, target, width, height, original);
        for (const retain of [.28, .48]) {
          if (!result.rejected) break;
          if (rawTarget + (original - rawTarget) * retain > original * .88) break;
          result = trial(base, target, width, height, original, retain, {retained: false});
        }
        if (result.rejected) return false;
      }
      const {fine, after, restored} = result;
      for (let i = 0; i < fine.length; i++) frame.data[i*4+3] = fine[i];
      penPatch.ink.putImageData(frame, 0, 0);
      ctx.save();
      try {
        ctx.resetTransform();
        ctx.globalAlpha = 1;
        ctx.drawImage(penPatch.canvas, left, top);
      } finally {
        ctx.restore();
      }
      if (track) {
        stats.painted++;
        stats.repaired += +(restored > 0);
        stats.repairedPixels += restored;
        stats.softContour += +(result.retain > 0);
        stats.locallyRetained += +(result.retained === true);
        stats.localErosion += +(result.eroded === true);
        stats.removedAlpha += original - after;
        stats.originalAlpha += original;
      }
      return true;
    };
    try {
      if (attempt()) return true;
    } catch {
      // Origin-clean local generated assets are expected. Any unreadable
      // graphic or unsupported canvas implementation stays on native ink.
      if (track) stats.failedReadback++;
    }
    if (track) stats.fallback++;
    return false;
  }

  window.handnoteFinePen = Object.freeze({
    draw,
    getDiagnostics: () => ({ ...stats }),
    resetDiagnostics: () => { for (const key of Object.keys(stats)) stats[key] = 0; },
  });
})();
