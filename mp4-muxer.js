/* =========================================================
   MP4 Muxer & Metadata Injector (ISO BMFF / QTFF — tương thích Google Photos)
   - Đóng gói stream từ MediaRecorder (MP4 / fMP4 / WebM) sang chuẩn MP4
   - Gắn đầy đủ metadata để Google Photos, Android Gallery, iOS Photos & MediaInfo đọc chuẩn:
     • mvhd / tkhd / mdhd / mvex->mehd: creation_time, modification_time (Mac Epoch 1904) + duration chính xác
     • moov -> meta (hdlr 'mdta' + keys + ilst):
       - com.apple.quicktime.creationdate (ISO-8601 kèm múi giờ địa phương ±HHMM — Google Photos ưu tiên đọc tag này)
       - com.apple.quicktime.location.ISO6709 (tọa độ GPS chuẩn ISO 6709 nếu bật)
       - com.apple.quicktime.make / model / software / title / description
     • moov -> udta -> ©xyz (GPS ISO 6709 chuẩn QuickTime/Android)
     • moov -> udta -> meta (hdlr 'mdir'/'appl' + ilst): ©nam, ©day, ©too, ©cmt, ©mak, ©mod, ©alb, desc
   ========================================================= */
(function (global) {
  'use strict';

  const enc = new TextEncoder();
  const MAC_EPOCH_OFFSET = 2082844800; // giây từ 1904-01-01 đến 1970-01-01

  function u32(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, false);
    return b;
  }
  function str4(s) {
    return new Uint8Array([s.charCodeAt(0) & 255, s.charCodeAt(1) & 255, s.charCodeAt(2) & 255, s.charCodeAt(3) & 255]);
  }
  function concat(...parts) {
    let len = 0;
    for (const p of parts) len += p.byteLength;
    const out = new Uint8Array(len);
    let off = 0;
    for (const p of parts) {
      out.set(p instanceof Uint8Array ? p : new Uint8Array(p), off);
      off += p.byteLength;
    }
    return out;
  }
  function box(type, ...payloads) {
    const body = concat(...payloads);
    return concat(u32(8 + body.byteLength), str4(type), body);
  }
  function fullBox(type, version, flags, ...payloads) {
    const vf = new Uint8Array([version & 255, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255]);
    return box(type, vf, ...payloads);
  }

  /* Định dạng ngày giờ cục bộ kèm múi giờ (±HHMM) chuẩn Apple/Google Photos */
  function formatLocalIsoDate(d) {
    const p = n => String(n).padStart(2, '0');
    const offMin = -d.getTimezoneOffset();
    const sign = offMin >= 0 ? '+' : '-';
    const abs = Math.abs(offMin);
    const tz = `${sign}${p(Math.floor(abs / 60))}${p(abs % 60)}`;
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${tz}`;
  }

  /* Định dạng tọa độ GPS chuẩn ISO 6709: +DD.DDDD+DDD.DDDD+AAA.AAA/ */
  function formatIso6709(lat, lon, alt) {
    if (!isFinite(lat) || !isFinite(lon)) return '';
    const fmt = (val, intDigits) => {
      const sign = val >= 0 ? '+' : '-';
      const abs = Math.abs(val);
      const [i, f] = abs.toFixed(4).split('.');
      return `${sign}${i.padStart(intDigits, '0')}.${f}`;
    };
    let s = fmt(lat, 2) + fmt(lon, 3);
    if (isFinite(alt)) {
      const sign = alt >= 0 ? '+' : '-';
      s += `${sign}${Math.abs(alt).toFixed(3)}`;
    }
    return s + '/';
  }

  /* Duyệt các box cấp 1 hoặc con trong buffer ISO BMFF */
  function parseBoxes(buf, start = 0, end = buf.byteLength) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const list = [];
    let off = start;
    while (off + 8 <= end) {
      let size = dv.getUint32(off, false);
      const type = String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
      let hdr = 8;
      if (size === 1) {
        if (off + 16 > end) break;
        const hi = dv.getUint32(off + 8, false), lo = dv.getUint32(off + 12, false);
        size = hi * 0x100000000 + lo;
        hdr = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < hdr || off + size > end) break;
      list.push({ type, start: off, hdr, size, end: off + size });
      off += size;
    }
    return list;
  }

  /* Cập nhật creation_time, modification_time và vá duration = 0 trong mvhd, tkhd, mdhd, mvex/mehd */
  function patchTimingBoxes(moovBuf, macSec, durationSec) {
    const out = new Uint8Array(moovBuf);
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    let movieTimescale = 1000;
    const hasDur = isFinite(durationSec) && durationSec > 0;

    // Lượt 1: đọc timescale của mvhd trước
    for (const b of parseBoxes(out, 8, out.byteLength)) {
      if (b.type === 'mvhd') {
        const ver = out[b.start + b.hdr];
        const tsOff = b.start + b.hdr + (ver === 1 ? 20 : 12);
        if (tsOff + 4 <= b.end) movieTimescale = dv.getUint32(tsOff, false) || 1000;
      }
    }

    function setU64(off, val) {
      dv.setUint32(off, Math.floor(val / 0x100000000) >>> 0, false);
      dv.setUint32(off + 4, val >>> 0, false);
    }

    function walk(s, e) {
      for (const b of parseBoxes(out, s, e)) {
        const ver = out[b.start + b.hdr];
        const p = b.start + b.hdr + 4; // sau version + flags
        if (b.type === 'mvhd') {
          if (ver === 0 && p + 16 <= b.end) {
            dv.setUint32(p, macSec >>> 0, false);
            dv.setUint32(p + 4, macSec >>> 0, false);
            const ts = dv.getUint32(p + 8, false) || 1000;
            if (hasDur && dv.getUint32(p + 12, false) === 0) dv.setUint32(p + 12, Math.round(durationSec * ts) >>> 0, false);
          } else if (ver === 1 && p + 28 <= b.end) {
            setU64(p, macSec); setU64(p + 8, macSec);
            const ts = dv.getUint32(p + 16, false) || 1000;
            if (hasDur && dv.getUint32(p + 20, false) === 0 && dv.getUint32(p + 24, false) === 0) setU64(p + 20, Math.round(durationSec * ts));
          }
        } else if (b.type === 'tkhd') {
          if (ver === 0 && p + 20 <= b.end) {
            dv.setUint32(p, macSec >>> 0, false);
            dv.setUint32(p + 4, macSec >>> 0, false);
            if (hasDur && dv.getUint32(p + 16, false) === 0) dv.setUint32(p + 16, Math.round(durationSec * movieTimescale) >>> 0, false);
          } else if (ver === 1 && p + 32 <= b.end) {
            setU64(p, macSec); setU64(p + 8, macSec);
            if (hasDur && dv.getUint32(p + 24, false) === 0 && dv.getUint32(p + 28, false) === 0) setU64(p + 24, Math.round(durationSec * movieTimescale));
          }
        } else if (b.type === 'mdhd') {
          if (ver === 0 && p + 16 <= b.end) {
            dv.setUint32(p, macSec >>> 0, false);
            dv.setUint32(p + 4, macSec >>> 0, false);
            const ts = dv.getUint32(p + 8, false) || 1000;
            if (hasDur && dv.getUint32(p + 12, false) === 0) dv.setUint32(p + 12, Math.round(durationSec * ts) >>> 0, false);
          } else if (ver === 1 && p + 28 <= b.end) {
            setU64(p, macSec); setU64(p + 8, macSec);
            const ts = dv.getUint32(p + 16, false) || 1000;
            if (hasDur && dv.getUint32(p + 20, false) === 0 && dv.getUint32(p + 24, false) === 0) setU64(p + 20, Math.round(durationSec * ts));
          }
        } else if (b.type === 'mehd') {
          if (hasDur) {
            if (ver === 0 && p + 4 <= b.end && dv.getUint32(p, false) === 0) dv.setUint32(p, Math.round(durationSec * movieTimescale) >>> 0, false);
            else if (ver === 1 && p + 8 <= b.end && dv.getUint32(p, false) === 0 && dv.getUint32(p + 4, false) === 0) setU64(p, Math.round(durationSec * movieTimescale));
          }
        } else if (b.type === 'trak' || b.type === 'mdia' || b.type === 'mvex') {
          walk(b.start + b.hdr, b.end);
        }
      }
    }
    walk(8, out.byteLength);
    return { buf: out, movieTimescale };
  }

  /* Dịch offset trong stco / co64 khi kích thước phần đầu (trước mdat) thay đổi */
  function shiftChunkOffsets(moovBuf, delta) {
    if (!delta) return moovBuf;
    const out = new Uint8Array(moovBuf);
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    function walk(s, e) {
      for (const b of parseBoxes(out, s, e)) {
        if (b.type === 'stco') {
          const count = dv.getUint32(b.start + b.hdr + 4, false);
          let p = b.start + b.hdr + 8;
          for (let i = 0; i < count && p + 4 <= b.end; i++, p += 4) {
            dv.setUint32(p, (dv.getUint32(p, false) + delta) >>> 0, false);
          }
        } else if (b.type === 'co64') {
          const count = dv.getUint32(b.start + b.hdr + 4, false);
          let p = b.start + b.hdr + 8;
          for (let i = 0; i < count && p + 8 <= b.end; i++, p += 8) {
            const val = dv.getUint32(p, false) * 0x100000000 + dv.getUint32(p + 4, false) + delta;
            dv.setUint32(p, Math.floor(val / 0x100000000) >>> 0, false);
            dv.setUint32(p + 4, val >>> 0, false);
          }
        } else if (['trak', 'mdia', 'minf', 'stbl'].includes(b.type)) {
          walk(b.start + b.hdr, b.end);
        }
      }
    }
    walk(8, out.byteLength);
    return out;
  }

  /* Tạo moov -> meta chuẩn QuickTime Metadata (hdlr 'mdta' + keys + ilst)
     Google Photos ưu tiên đọc creationdate (có múi giờ) và location.ISO6709 từ box này */
  function buildQuickTimeMeta(meta) {
    const entries = [
      ['com.apple.quicktime.creationdate', meta.creationDate],
      ['com.apple.quicktime.location.ISO6709', meta.location],
      ['com.apple.quicktime.make', meta.make],
      ['com.apple.quicktime.model', meta.model],
      ['com.apple.quicktime.software', meta.software],
      ['com.apple.quicktime.title', meta.title],
      ['com.apple.quicktime.description', meta.description]
    ].filter(([, v]) => !!v);

    const hdlr = fullBox('hdlr', 0, 0,
      u32(0),
      str4('mdta'),
      u32(0), u32(0), u32(0),
      new Uint8Array([0])
    );

    const keyParts = [u32(entries.length)];
    const valParts = [];
    entries.forEach(([k, v], i) => {
      const kb = enc.encode(k);
      keyParts.push(concat(u32(8 + kb.byteLength), str4('mdta'), kb));
      const dataBox = fullBox('data', 0, 1, u32(0), enc.encode(String(v)));
      valParts.push(concat(u32(8 + dataBox.byteLength), u32(i + 1), dataBox));
    });

    const keysBox = fullBox('keys', 0, 0, ...keyParts);
    const ilstBox = box('ilst', ...valParts);
    return fullBox('meta', 0, 0, hdlr, keysBox, ilstBox);
  }

  /* Tạo atom ilst item kiểu Apple/iTunes UTF-8 trong udta -> meta */
  function ilstTextItem(fourcc, text) {
    if (!text) return new Uint8Array(0);
    const dataBox = fullBox('data', 0, 1, u32(0), enc.encode(String(text)));
    const raw = new Uint8Array(4 + dataBox.byteLength);
    raw[0] = fourcc.charCodeAt(0) & 255;
    raw[1] = fourcc.charCodeAt(1) & 255;
    raw[2] = fourcc.charCodeAt(2) & 255;
    raw[3] = fourcc.charCodeAt(3) & 255;
    raw.set(dataBox, 4);
    return concat(u32(8 + raw.byteLength), raw);
  }

  /* Tạo box udta chứa meta (hdlr 'mdir'/'appl' + ilst) và ©xyz (GPS ISO 6709) */
  function buildUdta(meta) {
    const hdlr = fullBox('hdlr', 0, 0,
      u32(0),
      str4('mdir'),
      str4('appl'),
      u32(0), u32(0),
      new Uint8Array([0])
    );
    const items = [
      ilstTextItem('\u00A9nam', meta.title),
      ilstTextItem('\u00A9day', meta.creationDate),
      ilstTextItem('\u00A9too', meta.software),
      ilstTextItem('\u00A9cmt', meta.comment),
      ilstTextItem('\u00A9mak', meta.make),
      ilstTextItem('\u00A9mod', meta.model),
      ilstTextItem('\u00A9alb', meta.album),
      ilstTextItem('desc', meta.description)
    ];
    const ilst = box('ilst', ...items);
    const metaBox = fullBox('meta', 0, 0, hdlr, ilst);

    const udtaChildren = [metaBox];
    if (meta.location) {
      // QuickTime ©xyz box: 2-byte string length + 2-byte language (0x15C7 = 'und') + ISO 6709 string
      const locBytes = enc.encode(meta.location);
      const xyzPayload = new Uint8Array(4 + locBytes.byteLength);
      const dv = new DataView(xyzPayload.buffer);
      dv.setUint16(0, locBytes.byteLength, false);
      dv.setUint16(2, 0x15C7, false);
      xyzPayload.set(locBytes, 4);
      udtaChildren.push(concat(u32(8 + xyzPayload.byteLength), new Uint8Array([0xA9, 0x78, 0x79, 0x7A]), xyzPayload));
    }
    return box('udta', ...udtaChildren);
  }

  /* Phân tích thông tin thiết bị & trình duyệt */
  function detectDeviceInfo() {
    const ua = navigator.userAgent || '';
    let make = 'Web Browser', model = 'Camera PWA';
    if (/CrOS/.test(ua)) { make = 'Google'; model = 'ChromeOS Camera PWA'; }
    else if (/Android/.test(ua)) {
      const m = ua.match(/;\s*([^;)]+)\s+Build\//);
      model = m ? m[1].trim() : 'Android Device';
      make = /^OPPO|CPH/i.test(model) ? 'OPPO' : (/^SM-|Samsung/i.test(model) ? 'Samsung' : (/Pixel/i.test(model) ? 'Google' : 'Android'));
    } else if (/iPhone|iPad/.test(ua)) { make = 'Apple'; model = /iPad/.test(ua) ? 'iPad' : 'iPhone'; }
    else if (/Windows/.test(ua)) { make = 'Microsoft'; model = 'Windows PC'; }
    else if (/Mac OS X/.test(ua)) { make = 'Apple'; model = 'Mac'; }
    return { make, model };
  }

  /* Bổ sung mehd vào mvex nếu fMP4 thiếu mehd (giúp Google Photos đọc đúng tổng thời lượng) */
  function ensureMvexMehd(mvexSlice, movieTimescale, durationSec) {
    if (!isFinite(durationSec) || durationSec <= 0) return mvexSlice;
    const children = parseBoxes(mvexSlice, 8, mvexSlice.byteLength);
    if (children.some(c => c.type === 'mehd')) return mvexSlice;
    const mehd = fullBox('mehd', 0, 0, u32(Math.round(durationSec * (movieTimescale || 1000))));
    return box('mvex', mehd, ...children.map(c => mvexSlice.slice(c.start, c.end)));
  }


  /* ---------- Chuyển fMP4 (moof/mdat của MediaRecorder) thành MP4 thường ----------
     Google Photos / nhiều trình xem từ chối fMP4: cần moov đầy đủ (stts/stsc/stsz/stco/stss/ctts) và mdat liền. */
  const rd = (d, o) => d.getUint32(o, false);
  function tableBox(type, version, flags, count, rowWords, fill) {
    const b = new Uint8Array(16 + count * rowWords * 4), dv = new DataView(b.buffer);
    dv.setUint32(0, b.byteLength); b.set(str4(type), 4); dv.setUint8(8, version); dv.setUint32(12, count);
    fill(dv, 16); return b;
  }
  function defragment(src) {
    const top = parseBoxes(src), moovBox = top.find(b => b.type === 'moov');
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    const mkids = parseBoxes(src, moovBox.start + moovBox.hdr, moovBox.end);
    const mvhdB = mkids.find(b => b.type === 'mvhd');
    const mvVer = src[mvhdB.start + mvhdB.hdr];
    const movieTs = rd(dv, mvhdB.start + mvhdB.hdr + (mvVer === 1 ? 20 : 12)) || 1000;
    const trex = {};
    const mvex = mkids.find(b => b.type === 'mvex');
    if (mvex) for (const t of parseBoxes(src, mvex.start + mvex.hdr, mvex.end)) if (t.type === 'trex') { const p = t.start + t.hdr + 4; trex[rd(dv, p)] = { sdi: rd(dv, p + 4), dur: rd(dv, p + 8), size: rd(dv, p + 12), flags: rd(dv, p + 16) }; }
    const tracks = {};
    const traks = mkids.filter(b => b.type === 'trak');
    for (const tk of traks) {
      const kids = parseBoxes(src, tk.start + tk.hdr, tk.end), tkhd = kids.find(b => b.type === 'tkhd');
      const id = rd(dv, tkhd.start + tkhd.hdr + (src[tkhd.start + tkhd.hdr] === 1 ? 20 : 12));
      tracks[id] = { box: tk, id, samples: [], chunks: [], t0: null };
    }
    /* đọc moof */
    const parts = [];   /* các mảnh dữ liệu theo thứ tự mdat mới */
    let rel = 0;
    for (const mf of top.filter(b => b.type === 'moof')) {
      for (const tf of parseBoxes(src, mf.start + mf.hdr, mf.end)) {
        if (tf.type !== 'traf') continue;
        let T = null, def = null, base = mf.start, decode = null;
        for (const c of parseBoxes(src, tf.start + tf.hdr, tf.end)) {
          const p = c.start + c.hdr, fl = rd(dv, p) & 0xffffff, ver = src[p];
          if (c.type === 'tfhd') {
            T = tracks[rd(dv, p + 4)]; if (!T) break;
            const tx = trex[T.id] || { sdi: 1, dur: 0, size: 0, flags: 0 }; def = { ...tx }; let q = p + 8;
            if (fl & 1) { base = rd(dv, q) * 4294967296 + rd(dv, q + 4); q += 8; }
            if (fl & 2) { def.sdi = rd(dv, q); q += 4; } if (fl & 8) { def.dur = rd(dv, q); q += 4; }
            if (fl & 0x10) { def.size = rd(dv, q); q += 4; } if (fl & 0x20) { def.flags = rd(dv, q); q += 4; }
          } else if (c.type === 'tfdt' && T) {
            decode = ver === 1 ? rd(dv, p + 4) * 4294967296 + rd(dv, p + 8) : rd(dv, p + 4);
            if (T.t0 === null) T.t0 = decode;
          } else if (c.type === 'trun' && T) {
            const n = rd(dv, p + 4); let q = p + 8, dOff = null, firstFl = null;
            if (fl & 1) { dOff = dv.getInt32(q); q += 4; } if (fl & 4) { firstFl = rd(dv, q); q += 4; }
            let pos = base + (dOff === null ? (T.next || 0) : dOff), total = 0; const first = T.samples.length;
            for (let i = 0; i < n; i++) {
              const dur = fl & 0x100 ? rd(dv, q) : def.dur; if (fl & 0x100) q += 4;
              const size = fl & 0x200 ? rd(dv, q) : def.size; if (fl & 0x200) q += 4;
              let sf = fl & 0x400 ? rd(dv, q) : (i === 0 && firstFl !== null ? firstFl : def.flags); if (fl & 0x400) q += 4;
              if (i === 0 && firstFl !== null && !(fl & 0x400)) sf = firstFl;
              let cto = 0; if (fl & 0x800) { cto = ver === 1 ? dv.getInt32(q) : rd(dv, q); q += 4; }
              T.samples.push({ dur, size, sync: !(sf & 0x10000), cto }); total += size;
            }
            T.next = pos + total - base;
            T.chunks.push({ first, count: n, off: rel });
            parts.push(src.subarray(pos, pos + total)); rel += total;
          }
        }
      }
    }
    const mdat = concat(...parts);
    const ftyp = top.find(b => b.type === 'ftyp'); const ftypB = ftyp ? src.slice(ftyp.start, ftyp.end) : box('ftyp', str4('isom'), u32(0), str4('isom'));
    /* dựng lại từng trak */
    let maxDur = 0;
    const newTraks = traks.map(tk => {
      const T = Object.values(tracks).find(x => x.box === tk), S = T.samples;
      const kids = parseBoxes(src, tk.start + tk.hdr, tk.end);
      const mdia = kids.find(b => b.type === 'mdia'), mk = parseBoxes(src, mdia.start + mdia.hdr, mdia.end);
      const mdhd = mk.find(b => b.type === 'mdhd'), minf = mk.find(b => b.type === 'minf');
      const ik = parseBoxes(src, minf.start + minf.hdr, minf.end), stbl = ik.find(b => b.type === 'stbl');
      const sk = parseBoxes(src, stbl.start + stbl.hdr, stbl.end), stsd = sk.find(b => b.type === 'stsd');
      const hdlr = mk.find(b => b.type === 'hdlr'), isVideo = String.fromCharCode(...src.subarray(hdlr.start + hdlr.hdr + 8, hdlr.start + hdlr.hdr + 12)) === 'vide';
      const mver = src[mdhd.start + mdhd.hdr], ts = rd(dv, mdhd.start + mdhd.hdr + (mver === 1 ? 20 : 12)) || 1000;
      let dur = 0; for (const x of S) dur += x.dur;
      /* stts (RLE) */
      const runs = []; for (const x of S) { const l = runs[runs.length - 1]; if (l && l[1] === x.dur) l[0]++; else runs.push([1, x.dur]); }
      const stts = tableBox('stts', 0, 0, runs.length, 2, (d, o) => runs.forEach((r, i) => { d.setUint32(o + i * 8, r[0]); d.setUint32(o + i * 8 + 4, r[1]); }));
      const cruns = []; for (const x of S) { const l = cruns[cruns.length - 1]; if (l && l[1] === x.cto) l[0]++; else cruns.push([1, x.cto]); }
      const ctts = cruns.length > 1 || (cruns[0] && cruns[0][1] !== 0) ? tableBox('ctts', cruns.some(r => r[1] < 0) ? 1 : 0, 0, cruns.length, 2, (d, o) => cruns.forEach((r, i) => { d.setUint32(o + i * 8, r[0]); d.setInt32(o + i * 8 + 4, r[1]); })) : null;
      const syncs = []; S.forEach((x, i) => { if (x.sync) syncs.push(i + 1); });
      const stss = isVideo && syncs.length && syncs.length < S.length ? tableBox('stss', 0, 0, syncs.length, 1, (d, o) => syncs.forEach((v, i) => d.setUint32(o + i * 4, v))) : null;
      const sruns = []; T.chunks.forEach((c, i) => { const l = sruns[sruns.length - 1]; if (!l || l[1] !== c.count) sruns.push([i + 1, c.count]); });
      const stsc = tableBox('stsc', 0, 0, sruns.length, 3, (d, o) => sruns.forEach((r, i) => { d.setUint32(o + i * 12, r[0]); d.setUint32(o + i * 12 + 4, r[1]); d.setUint32(o + i * 12 + 8, 1); }));
      const stsz = new Uint8Array(20 + S.length * 4), zv = new DataView(stsz.buffer); zv.setUint32(0, stsz.byteLength); stsz.set(str4('stsz'), 4); zv.setUint32(16, S.length); S.forEach((x, i) => zv.setUint32(20 + i * 4, x.size));
      const stco = tableBox('stco', 0, 0, T.chunks.length, 1, (d, o) => T.chunks.forEach((c, i) => d.setUint32(o + i * 4, c.off)));   /* tương đối mdat, dịch sau */
      const newStbl = box('stbl', src.slice(stsd.start, stsd.end), stts, ...(ctts ? [ctts] : []), ...(stss ? [stss] : []), stsc, stsz, stco);
      const newMinf = box('minf', ...ik.filter(b => b.type !== 'stbl').map(b => src.slice(b.start, b.end)), newStbl);
      const md = src.slice(mdhd.start, mdhd.end), mdv = new DataView(md.buffer);
      const mdp = mdhd.hdr + 4; if (mver === 1) { mdv.setUint32(mdp + 20, Math.floor(dur / 4294967296)); mdv.setUint32(mdp + 24, dur >>> 0); } else mdv.setUint32(mdp + 12, dur >>> 0);
      const newMdia = box('mdia', md, ...mk.filter(b => b.type !== 'mdhd' && b.type !== 'minf').map(b => src.slice(b.start, b.end)), newMinf);
      const movieDur = Math.round(dur / ts * movieTs), t0 = Math.round((T.t0 || 0) / ts * movieTs);
      maxDur = Math.max(maxDur, movieDur + t0);
      const th = kids.find(b => b.type === 'tkhd'), tb = src.slice(th.start, th.end), tdv = new DataView(tb.buffer), tver = tb[th.hdr];
      if (tver === 1) { tdv.setUint32(th.hdr + 4 + 24, Math.floor((movieDur + t0) / 4294967296)); tdv.setUint32(th.hdr + 4 + 28, (movieDur + t0) >>> 0); } else tdv.setUint32(th.hdr + 4 + 16, (movieDur + t0) >>> 0);
      tb[th.hdr + 3] |= 3;   /* enabled + in-movie */
      const edts = t0 > 0 ? box('edts', fullBox('elst', 0, 0, u32(2), u32(t0), u32(0xffffffff), u32(0x00010000), u32(movieDur), u32(0), u32(0x00010000))) : null;
      return box('trak', tb, ...(edts ? [edts] : []), ...kids.filter(b => b.type !== 'tkhd' && b.type !== 'mdia' && b.type !== 'edts').map(b => src.slice(b.start, b.end)), newMdia);
    });
    const mv = src.slice(mvhdB.start, mvhdB.end), mvv = new DataView(mv.buffer), mvp = mvhdB.hdr + 4;
    if (mvVer === 1) { mvv.setUint32(mvp + 20, Math.floor(maxDur / 4294967296)); mvv.setUint32(mvp + 24, maxDur >>> 0); } else mvv.setUint32(mvp + 12, maxDur >>> 0);   /* v0: duration ở mvp + 12 */
    const others = mkids.filter(b => !['mvhd', 'trak', 'mvex', 'udta', 'meta'].includes(b.type)).map(b => src.slice(b.start, b.end));
    let moov = box('moov', mv, ...newTraks, ...others);
    const dataStart = ftypB.byteLength + moov.byteLength + 8;
    moov = shiftChunkOffsets(moov, dataStart);
    return { bytes: concat(ftypB, moov, concat(u32(8 + mdat.byteLength), str4('mdat'), mdat)), durationSec: maxDur / movieTs };
  }

  /* Đóng gói lại MP4 (hoặc WebM fallback sang MP4 container) với đầy đủ metadata chuẩn Google Photos */
  async function finalizeMp4(blob, opts = {}) {
    const now = opts.date || new Date();
    const macSec = Math.floor(now.getTime() / 1000) + MAC_EPOCH_OFFSET;
    const dev = detectDeviceInfo();
    let durationSec = opts.durationSec || 0;
    const meta = {
      title: opts.title || `Video ${formatLocalIsoDate(now).slice(0, 19).replace('T', ' ')}`,
      creationDate: formatLocalIsoDate(now),
      software: opts.software || 'Camera PWA (Tuanphong3108/camera)',
      album: 'Camera',
      make: opts.make || dev.make,
      model: opts.model || dev.model,
      comment: opts.comment || '',
      description: opts.description || opts.comment || '',
      location: opts.location || ''
    };

    const ab = await blob.arrayBuffer();
    let src = new Uint8Array(ab);
    let top = parseBoxes(src);
    /* fMP4 (MediaRecorder) → MP4 thường trước: Google Photos không đọc được fMP4 */
    if (top.some(b => b.type === 'moof') && top.some(b => b.type === 'moov')) {
      try { const d = defragment(src); src = d.bytes; top = parseBoxes(src); if (d.durationSec > 0) durationSec = d.durationSec; }
      catch (e) { console.warn('defragment:', e); }
    }

    const moovBox = top.find(b => b.type === 'moov');
    const mdatBoxes = top.filter(b => b.type === 'mdat');

    if (moovBox && mdatBoxes.length) {
      const cleanFtyp = box('ftyp',
        str4('mp42'), u32(0),
        str4('mp42'), str4('isom'), str4('avc1'), str4('mp41')
      );

      // Lọc bỏ udta & meta cũ trong moov, thay bằng bộ metadata mới đầy đủ (mdta + udta/mdir + ©xyz)
      const moovChildren = parseBoxes(src, moovBox.start + moovBox.hdr, moovBox.end);
      const rawMoovOnly = box('moov', ...moovChildren.filter(b => b.type !== 'udta' && b.type !== 'meta').map(b => src.slice(b.start, b.end)));
      const { buf: timedMoov, movieTimescale } = patchTimingBoxes(rawMoovOnly, macSec, durationSec);

      const finalInner = parseBoxes(timedMoov, 8, timedMoov.byteLength).map(b => {
        const sl = timedMoov.slice(b.start, b.end);
        return b.type === 'mvex' ? ensureMvexMehd(sl, movieTimescale, durationSec) : sl;
      });

      const qtMeta = buildQuickTimeMeta(meta);
      const udta = buildUdta(meta);
      let newMoov = box('moov', ...finalInner, qtMeta, udta);

      const hasMoof = top.some(b => b.type === 'moof');
      if (!hasMoof) {
        // Non-fragmented MP4: đặt ftyp -> moov -> mdat (faststart) và cập nhật stco/co64
        const mdatSlice = src.slice(mdatBoxes[0].start, mdatBoxes[0].end);
        const oldDataOffset = mdatBoxes[0].start + mdatBoxes[0].hdr;
        const newDataOffset = cleanFtyp.byteLength + newMoov.byteLength + mdatBoxes[0].hdr;
        newMoov = shiftChunkOffsets(newMoov, newDataOffset - oldDataOffset);
        return new Blob([cleanFtyp, newMoov, mdatSlice], { type: 'video/mp4' });
      } else {
        // Fragmented MP4 (moof + mdat): giữ nguyên chuỗi fragment sau ftyp + moov
        const rest = [];
        for (const b of top) {
          if (b.type === 'ftyp' || b.type === 'moov' || b.type === 'free' || b.type === 'skip') continue;
          rest.push(src.slice(b.start, b.end));
        }
        return new Blob([cleanFtyp, newMoov, ...rest], { type: 'video/mp4' });
      }
    }

    // Fallback: trình duyệt chỉ ghi WebM -> chuyển mã H.264 qua WebCodecs thành MP4 chuẩn
    return await transcodeWebmToMp4(blob, meta, macSec);
  }

  /* Chuyển đổi WebM sang MP4 chuẩn bằng WebCodecs VideoEncoder (AVC/H.264) + MP4 Muxer tự viết */
  async function transcodeWebmToMp4(webmBlob, meta, macSec) {
    if (!('VideoEncoder' in window)) {
      return new Blob([webmBlob], { type: 'video/mp4' });
    }
    const url = URL.createObjectURL(webmBlob);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.src = url;
    await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = rej; });
    const w = (v.videoWidth || 1280) & ~1;
    const h = (v.videoHeight || 720) & ~1;
    const dur = isFinite(v.duration) && v.duration > 0 ? v.duration : 1;
    const fps = 30;
    const totalFrames = Math.max(1, Math.round(dur * fps));

    const encodedChunks = [];
    let avcC = null;
    const encoder = new VideoEncoder({
      output: (chunk, metaOut) => {
        if (metaOut && metaOut.decoderConfig && metaOut.decoderConfig.description && !avcC) {
          avcC = new Uint8Array(metaOut.decoderConfig.description);
        }
        const buf = new Uint8Array(chunk.byteLength);
        chunk.copyTo(buf);
        encodedChunks.push({ data: buf, key: chunk.type === 'key', ts: chunk.timestamp, dur: chunk.duration || Math.round(1e6 / fps) });
      },
      error: e => console.error('VideoEncoder:', e)
    });

    const codecs = ['avc1.640028', 'avc1.4d0028', 'avc1.42001f'];
    let chosenCodec = codecs[2];
    for (const c of codecs) {
      const sup = await VideoEncoder.isConfigSupported({ codec: c, width: w, height: h, bitrate: 4_000_000, framerate: fps });
      if (sup.supported) { chosenCodec = c; break; }
    }
    encoder.configure({ codec: chosenCodec, width: w, height: h, bitrate: 4_000_000, framerate: fps });

    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');

    for (let i = 0; i < totalFrames; i++) {
      v.currentTime = Math.min(dur, i / fps);
      await new Promise(r => { v.onseeked = r; setTimeout(r, 80); });
      ctx.drawImage(v, 0, 0, w, h);
      const frame = new VideoFrame(canvas, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) });
      encoder.encode(frame, { keyFrame: i % fps === 0 });
      frame.close();
    }
    await encoder.flush();
    encoder.close();
    URL.revokeObjectURL(url);

    if (!encodedChunks.length) return new Blob([webmBlob], { type: 'video/mp4' });
    return buildSimpleAvcMp4(encodedChunks, avcC, w, h, fps, meta, macSec);
  }

  /* Dựng file MP4 hoàn chỉnh từ các NAL chunk H.264 + avcC + metadata chuẩn Google Photos */
  function buildSimpleAvcMp4(chunks, avcC, w, h, fps, meta, macSec) {
    const timescale = 90000;
    const sampleDur = Math.round(timescale / fps);
    const totalDur = chunks.length * sampleDur;

    const mdatBody = concat(...chunks.map(c => c.data));
    const ftyp = box('ftyp', str4('mp42'), u32(0), str4('mp42'), str4('isom'), str4('avc1'));

    const mvhd = fullBox('mvhd', 0, 0,
      u32(macSec), u32(macSec), u32(timescale), u32(totalDur),
      u32(0x00010000), new Uint8Array([0x01, 0x00]), new Uint8Array(10),
      u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000),
      new Uint8Array(24), u32(2)
    );

    const tkhd = fullBox('tkhd', 0, 3,
      u32(macSec), u32(macSec), u32(1), u32(0), u32(totalDur),
      new Uint8Array(8), new Uint8Array(4), new Uint8Array([0x01, 0x00, 0, 0]),
      u32(0x00010000), u32(0), u32(0), u32(0), u32(0x00010000), u32(0), u32(0), u32(0), u32(0x40000000),
      u32(w << 16), u32(h << 16)
    );

    const mdhd = fullBox('mdhd', 0, 0, u32(macSec), u32(macSec), u32(timescale), u32(totalDur), new Uint8Array([0x55, 0xC4, 0, 0]));
    const hdlr = fullBox('hdlr', 0, 0, u32(0), str4('vide'), u32(0), u32(0), u32(0), enc.encode('VideoHandler\0'));
    const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
    const urlBox = fullBox('url ', 0, 1);
    const dref = fullBox('dref', 0, 0, u32(1), urlBox);
    const dinf = box('dinf', dref);

    const avcCBox = avcC ? box('avcC', avcC) : box('avcC', new Uint8Array([1, 0x42, 0, 0x1f, 0xff, 0xe1, 0, 0, 0]));
    const compressor = new Uint8Array(32);
    const cname = enc.encode('Camera PWA AVC');
    compressor[0] = cname.length;
    compressor.set(cname, 1);

    const avc1 = box('avc1',
      new Uint8Array(6), new Uint8Array([0, 1]),
      new Uint8Array(16),
      new Uint8Array([(w >> 8) & 255, w & 255, (h >> 8) & 255, h & 255]),
      u32(0x00480000), u32(0x00480000), u32(0), new Uint8Array([0, 1]),
      compressor,
      new Uint8Array([0, 0x18, 0xff, 0xff]),
      avcCBox
    );
    const stsd = fullBox('stsd', 0, 0, u32(1), avc1);
    const stts = fullBox('stts', 0, 0, u32(1), u32(chunks.length), u32(sampleDur));
    const syncIdx = [];
    chunks.forEach((c, i) => { if (c.key) syncIdx.push(u32(i + 1)); });
    const stss = fullBox('stss', 0, 0, u32(syncIdx.length), ...syncIdx);
    const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(chunks.length), u32(1));
    const stsz = fullBox('stsz', 0, 0, u32(0), u32(chunks.length), ...chunks.map(c => u32(c.data.byteLength)));
    const stco = fullBox('stco', 0, 0, u32(1), u32(0));

    const stbl = box('stbl', stsd, stts, stss, stsc, stsz, stco);
    const minf = box('minf', vmhd, dinf, stbl);
    const mdia = box('mdia', mdhd, hdlr, minf);
    const trak = box('trak', tkhd, mdia);
    const qtMeta = buildQuickTimeMeta(meta);
    const udta = buildUdta(meta);
    let moov = box('moov', mvhd, trak, qtMeta, udta);

    const mdatOffset = ftyp.byteLength + moov.byteLength + 8;
    moov = shiftChunkOffsets(moov, mdatOffset);
    const mdat = box('mdat', mdatBody);
    return new Blob([ftyp, moov, mdat], { type: 'video/mp4' });
  }

  global.Mp4Muxer = { finalizeMp4, formatIso6709, formatLocalIsoDate };
})(window);
