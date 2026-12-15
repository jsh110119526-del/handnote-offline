'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const { python } = require('./mx-runtime.cjs');

const immutablePhotoId = /^[0-9a-f]{64}$/;
const worker = path.join(__dirname, 'photo-style-features.py');
const database = path.join(__dirname, '..', 'handnote-site-private', 'mx-profiles.sqlite');
const styleCache = new Map();
const bounded = (n, low, high) => Number.isFinite(n) && n >= low && n <= high;

function checkedStyle(result, profileId) {
  const style = result?.style;
  return result?.profileId === profileId &&
    style && bounded(style.weight, .72, 1.28) && bounded(style.slant, -.11, .11) &&
    bounded(style.width, .86, 1.14) && bounded(style.strokeRatio, .013, .38) &&
    bounded(style.aspectRatio, .22, 2.35) && Number.isInteger(style.samples) &&
    bounded(style.samples, 4, 48) && Number.isInteger(style.slantSamples) &&
    bounded(style.slantSamples, 0, style.samples);
}

function getPhotoAlnumStyle(profileId) {
  if (typeof profileId !== 'string' || !immutablePhotoId.test(profileId)) {
    return Promise.resolve({ error: 'input' });
  }
  if (styleCache.has(profileId)) return Promise.resolve(styleCache.get(profileId));
  return new Promise(resolve => {
    execFile(python, ['-I', '-B', '-X', 'utf8', worker, database, profileId],
      { cwd: __dirname, timeout: 8000, windowsHide: true, maxBuffer: 4096, encoding: 'utf8' },
      (error, stdout) => {
        if (error) return resolve({ error: error.killed ? 'timeout' : 'worker' });
        let result;
        try { result = JSON.parse(stdout); } catch { return resolve({ error: 'worker' }); }
        if (result?.error === 'profile') return resolve({ error: 'profile' });
        if (!checkedStyle(result, profileId)) return resolve({ error: 'worker' });
        const {weight, slant, width, samples, strokeRatio, aspectRatio, slantSamples} = result.style;
        const safe = {profileId, style:{weight, slant, width, samples, strokeRatio, aspectRatio, slantSamples}};
        if (styleCache.size >= 32) styleCache.delete(styleCache.keys().next().value);
        styleCache.set(profileId, safe);
        resolve(safe);
      });
  });
}

module.exports = { getPhotoAlnumStyle };
