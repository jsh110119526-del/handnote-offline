'use strict';

(() => {
  const DATABASE = 'handnote-photo-alnum-v1';
  const STORE = 'samples';
  const SIDE = 128;
  const LIMIT = 62;
  const MAX_PNG = 36_000;
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  const isChar = value => typeof value === 'string' && /^[A-Za-z0-9]$/.test(value);

  function validateProfile(profileId) {
    if (typeof profileId !== 'string' || !/^[0-9a-f]{64}$/.test(profileId)) throw Error('profile');
  }

  function pngBytes(png) {
    if (typeof png !== 'string' || png.length < 64 || png.length > MAX_PNG ||
        png.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(png)) throw Error('samples');
    let bytes;
    try { bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0)); }
    catch { throw Error('samples'); }
    if (!signature.every((value, i) => bytes[i] === value)) throw Error('samples');
    const data = new DataView(bytes.buffer);
    let sawData = false;
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = data.getUint32(offset);
      const end = offset + length + 12;
      if (end > bytes.length) throw Error('samples');
      const type = data.getUint32(offset + 4);
      if (offset === 8) {
        // IHDR, 128×128. Bound dimensions before involving an image decoder.
        if (type !== 0x49484452 || length !== 13 ||
            data.getUint32(offset + 8) !== SIDE || data.getUint32(offset + 12) !== SIDE) {
          throw Error('samples');
        }
      } else if (type === 0x49484452 || type === 0x6163544c || type === 0x6663544c ||
                 type === 0x66644154) {
        throw Error('samples');
      }
      if (type === 0x49444154) sawData = true;
      if (type === 0x49454e44) {
        if (length || end !== bytes.length || !sawData) throw Error('samples');
        return bytes;
      }
      offset = end;
    }
    throw Error('samples');
  }

  async function normalize(png) {
    const input = pngBytes(png);
    let bitmap;
    try { bitmap = await createImageBitmap(new Blob([input], { type: 'image/png' })); }
    catch { throw Error('samples'); }
    try {
      if (bitmap.width !== SIDE || bitmap.height !== SIDE) throw Error('samples');
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = SIDE;
      const paint = canvas.getContext('2d', { willReadFrequently: true });
      if (!paint) throw Error('storage');
      paint.drawImage(bitmap, 0, 0);
      const pixels = paint.getImageData(0, 0, SIDE, SIDE);
      let visible = 0;
      for (let i = 0; i < pixels.data.length; i += 4) {
        if (pixels.data[i + 3] >= 64) visible++;
        pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = 0;
      }
      if (visible < 8 || visible > SIDE * SIDE * .70) throw Error('samples');
      // Re-encode alpha on black, discarding metadata, palettes and all original color.
      paint.putImageData(pixels, 0, 0);
      const encoded = canvas.toDataURL('image/png').split(',')[1];
      pngBytes(encoded);
      return encoded;
    } finally {
      bitmap.close();
    }
  }

  async function open() {
    if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1' ||
        !window.indexedDB || !window.IDBKeyRange) throw Error('storage');
    return new Promise((resolve, reject) => {
      let request;
      try { request = window.indexedDB.open(DATABASE, 1); }
      catch { reject(Error('storage')); return; }
      let blocked = false;
      request.onblocked = () => { blocked = true; reject(Error('storage')); };
      request.onerror = () => reject(Error('storage'));
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE, { keyPath: ['profileId', 'char'] });
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
  }

  async function transact(mode, action) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        let transaction;
        try {
          transaction = db.transaction(STORE, mode);
          const readResult = action(transaction.objectStore(STORE));
          transaction.onabort = () => reject(Error('storage'));
          transaction.onerror = () => reject(Error('storage'));
          transaction.oncomplete = () => {
            try { resolve(readResult()); }
            catch { reject(Error('storage')); }
          };
        } catch {
          if (transaction) transaction.abort();
          reject(Error('storage'));
        }
      });
    } finally {
      db.close();
    }
  }

  async function load(profileId) {
    validateProfile(profileId);
    return transact('readonly', store => {
      const range = window.IDBKeyRange.bound([profileId, '0'], [profileId, 'z']);
      const request = store.getAll(range, LIMIT);
      return () => new Map(request.result.map(row => {
        if (row.profileId !== profileId || !isChar(row.char)) throw Error('storage');
        pngBytes(row.png);
        return [row.char, row.png];
      }));
    });
  }

  async function save(profileId, samples) {
    validateProfile(profileId);
    if (!Array.isArray(samples) || !samples.length || samples.length > LIMIT) throw Error('samples');
    const seen = new Set();
    for (const item of samples) {
      if (!item || typeof item !== 'object' || !isChar(item.char) || seen.has(item.char)) throw Error('samples');
      seen.add(item.char);
    }
    const valid = [];
    for (const item of samples) valid.push({ profileId, char: item.char, png: await normalize(item.png) });
    return transact('readwrite', store => {
      let added = 0, existing = 0;
      for (const item of valid) {
        const request = store.get([profileId, item.char]);
        request.onsuccess = () => {
          if (request.result) { existing++; return; }
          store.add(item);
          added++;
        };
      }
      return () => ({ added, existing });
    });
  }

  window.handnoteAlnum = Object.freeze({ isChar, load, save });
})();
