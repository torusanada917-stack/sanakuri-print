// ==UserScript==
// @name         さなくり 診察券ラベル印刷
// @namespace    sanakuri
// @version      0.6
// @description  患者番号と氏名のラベルを、テプラ（SR5900P）からそのまま印刷する。受付患者一覧で前回受付日が「初」の行に 🖨 ボタンを出す（Alt+Shift+L で手入力の画面）。テプラ クリエイターの「WebAPI用通信モジュール」を使う
// @match        https://digikar.jp/*
// @homepageURL  https://github.com/torusanada917-stack/sanakuri-print
// @updateURL    https://raw.githubusercontent.com/torusanada917-stack/sanakuri-print/label-print/sanakuri_label.user.js
// @downloadURL  https://raw.githubusercontent.com/torusanada917-stack/sanakuri-print/label-print/sanakuri_label.user.js
// @run-at       document-idle
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

(function () {
  'use strict';

  // ===== 設定（変えるのはここだけ）=====
  const CFG = {
    // テプラ クリエイターの「WebAPI用通信モジュール」（各PCの中で動いている印刷係）
    API_BASES: ['http://127.0.0.1:29108', 'http://localhost:29108'],
    PRINTER_HINT: 'SR5900P',       // 使うテプラの機種名（プリンター名に含まれる文字）
    MARGIN_01MM: 30,               // ラベル左右の余白（0.1mm単位。30 = 3mm）
    MAX_LABEL_MM: 76,              // ラベル全長の上限（実寸mm。診察券の幅は約86mm）。長い名前は横に詰める
    TEXT_MM: 7.0,                  // 文字の大きさの上限（実寸mm）。下の「白い線」を避けるため、12mmテープで約6.8mm、9mmテープで約5.4mmになる
    // 印刷ヘッドの刷れない点（テープに沿って出る白い線）の位置。テープの幅の中心から下へ何mmか。
    // 2026-12 に 9mm と 12mm の印刷物の写真から測った値（どちらも 2.22mm）。文字はこの線にかからない側へ寄せる。
    // ヘッドが直ったら null にすると、文字はテープの中央に戻る
    DEAD_OFFSET_MM: 2.22,
    DEAD_CLEAR_MM: 0.35,           // 線の中心から文字をこれだけ離す（mm）
    ID_SCALE: 1.0,                 // 患者番号の文字の大きさ（氏名に対する比）
    GAP_EM: 0.5,                   // 患者番号と氏名のあいだ（文字の大きさに対する比）
    FONT_FAMILY: '"BIZ UDGothic","BIZ UDゴシック","Yu Gothic","游ゴシック","Meiryo","メイリオ","Noto Sans CJK JP",sans-serif',
    FONT_WEIGHT: 'bold',
    THRESHOLD: 128,                // 白黒に分ける境目（0〜255）。大きくすると文字が太く、小さくすると細くなる
    HOTKEY: { alt: true, shift: true, code: 'KeyL' },   // 入力画面を開くキー
    // 受付患者一覧：どの列を見るか（見出しの文字で探す）と、ボタンを出す目印
    RECEPTION_PATH: /^\/reception(\/|$)/,
    COL_NO: '患者番号', COL_NAME: '患者氏名', COL_PREV: '前回受付日',
    FIRST_MARK: '初',
  };
  // =====================================

  const VERSION = '0.6';
  if (window.__sanakuriLabelVersion) return;
  window.__sanakuriLabelVersion = VERSION;

  // テープの種類（WebAPI の tapeID → 幅mm）
  const TAPES = { 274: 4, 259: 6, 260: 9, 261: 12, 262: 18, 263: 24, 264: 36 };
  // 本体のエラー（WebAPI の statusError → 画面に出す言葉）
  const STATUS_ERRORS = {
    0x01: 'カッターのエラーです',
    0x06: 'テープカートリッジが入っていません',
    0x15: '印刷ヘッドが熱くなっています。少し待ってください',
    0x20: 'テプラ本体側で印刷が中止されました',
    0x21: 'テプラのフタが開いています',
    0x22: '電源の電圧が下がっています',
    0x23: '電源が切られたため中止されました',
    0x24: 'テープが排出できません',
    0x30: 'テープ送りのエラーです',
    0x40: 'インクリボンがたるんでいます。カートリッジを入れ直してください',
    0x41: 'インクリボンが足りません',
    0x42: 'テープがなくなりました。カートリッジを交換してください',
    0x43: 'カットラベルのエラーです',
    0x44: '本体の温度エラーです',
    0xfffffffb: 'テプラ本体が更新中です',
    0xfffffffc: 'テプラ本体がほかの印刷で使用中です',
  };

  class LabelError extends Error {
    constructor(message, detail) { super(message); this.name = 'LabelError'; this.detail = detail || ''; }
  }

  // ---------------------------------------------------------------------------
  // 通信（このPCの WebAPI用通信モジュール と話す）
  // ---------------------------------------------------------------------------
  let apiBase = null;

  function rawRequest(base, method, path, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      const fail = (kind, extra) => { const e = new Error(kind); e.kind = kind; Object.assign(e, extra || {}); reject(e); };
      try {
        GM_xmlhttpRequest({
          method,
          url: base + path,
          headers: body ? { 'Content-Type': 'application/json' } : {},
          data: body ? JSON.stringify(body) : undefined,
          timeout: timeoutMs || 8000,
          onload: (r) => {
            const text = r.responseText || '';
            let json = null;
            try { json = text ? JSON.parse(text) : null; } catch (e) { /* JSON でない応答 */ }
            if (r.status >= 200 && r.status < 300) resolve({ status: r.status, text, json });
            else fail('http', { status: r.status, text, json });
          },
          onerror: () => fail('connect'),
          ontimeout: () => fail('timeout'),
          onabort: () => fail('connect'),
        });
      } catch (e) { fail('connect', { cause: e }); }
    });
  }

  async function api(method, path, body, timeoutMs) {
    const bases = apiBase ? [apiBase] : CFG.API_BASES;
    let lastErr = null;
    for (const b of bases) {
      try { const r = await rawRequest(b, method, path, body, timeoutMs); apiBase = b; return r; }
      catch (e) { lastErr = e; if (e.kind !== 'connect') throw e; }
    }
    throw lastErr;
  }

  function explain(e) {
    if (e instanceof LabelError) return e;
    if (e && e.kind === 'connect') {
      return new LabelError('このPCでテプラの印刷係（WebAPI用通信モジュール）が動いていません',
        'テプラ クリエイターのインストールで「WebAPI用通信モジュール」にチェックを入れてください');
    }
    if (e && e.kind === 'timeout') return new LabelError('テプラの印刷係から返事がありません', 'テプラの電源とLANケーブルを確認してください');
    if (e && e.kind === 'http') {
      const code = e.json && (e.json.errorCode != null ? e.json.errorCode : e.json.errcode);
      return new LabelError('テプラの印刷係がエラーを返しました（' + e.status + (code != null ? ' / コード ' + code : '') + '）', (e.text || '').slice(0, 300));
    }
    return new LabelError('予期しないエラーです', String((e && e.message) || e));
  }

  const enc = encodeURIComponent;

  // ---------------------------------------------------------------------------
  // テプラの状態
  // ---------------------------------------------------------------------------
  const cache = { printer: null, info: {}, margin: {} };

  async function listPrinters() {
    const r = await api('GET', '/api/printer');
    const arr = Array.isArray(r.json) ? r.json : [];
    return arr.map((x) => (typeof x === 'string' ? x : (x && (x.printerName || x.name)))).filter(Boolean);
  }

  async function isOnline(name) {
    try { const r = await api('GET', '/api/printer/onlinestatus/' + enc(name)); return !!(r.json && r.json.online); }
    catch (e) { if (e.kind === 'connect') throw e; return false; }
  }

  // 使うテプラを決める：機種名が合うもののうち、LAN接続（-NW）を優先し、電源が入っているもの
  async function findPrinter() {
    if (cache.printer && await isOnline(cache.printer)) return cache.printer;
    cache.printer = null;
    const names = await listPrinters();
    if (!names.length) throw new LabelError('このPCにテプラのプリンターが登録されていません', 'テプラ クリエイターのセットアップでプリンタドライバを入れてください');
    const hint = CFG.PRINTER_HINT.toUpperCase();
    const cands = names.filter((n) => n.toUpperCase().includes(hint));
    const ordered = (cands.length ? cands : names).slice().sort((a, b) => (/-NW/i.test(b) ? 1 : 0) - (/-NW/i.test(a) ? 1 : 0));
    for (const n of ordered) { if (await isOnline(n)) { cache.printer = n; return n; } }
    throw new LabelError('テプラにつながりません', 'テプラの電源とLANケーブルを確認してください（登録済み: ' + ordered.join(' / ') + '）');
  }

  async function getStatus(name) {
    const r = await api('GET', '/api/printer/lwstatus/' + enc(name));
    const j = r.json || {};
    return { tapeID: j.tapeID, tapeKind: j.tapeKind, error: (j.error >>> 0), status: j.status, raw: j };
  }

  function statusMessage(code) {
    const c = code >>> 0;
    return STATUS_ERRORS[c] || ('テプラ本体のエラーです（コード 0x' + c.toString(16) + '）');
  }

  // プリンターの情報（解像度と、テープごとの幅・余白）。1回取れば使い回す
  async function getInfo(name) {
    if (!(name in cache.info)) {
      let dpi = 360; const tapes = {};
      try {
        const j = (await api('GET', '/api/printer/info/' + enc(name))).json || {};
        if (j.dpi > 0) dpi = j.dpi;
        for (const t of (Array.isArray(j.tapeList) ? j.tapeList : [])) { if (t && t.tapeID != null) tapes[t.tapeID] = t; }
      } catch (e) { if (e.kind === 'connect') throw e; }
      cache.info[name] = { dpi, tapes };
    }
    return cache.info[name];
  }

  // テープの幅と、上下の刷れない余白を除いた幅（mm）を求める
  async function getGeometry(name, tapeID) {
    const info = await getInfo(name);
    const t = info.tapes[tapeID];
    const tapeMm = TAPES[tapeID] || ((t && t.normal !== false && !t.cutLabel && t.width > 0) ? t.width / 10 : 0);
    if (!tapeMm) throw new LabelError('入っているテープの種類に対応していません', '4〜36mm幅の通常のテープを入れてください（tapeID=' + tapeID + '）');
    const key = name + '|' + tapeID;
    if (!(key in cache.margin)) {
      try {
        const j = (await api('POST', '/api/printer/getmargin/' + enc(name), { tapeID, templateFile: null })).json || {};
        cache.margin[key] = (j.top != null && j.bottom != null) ? { top: j.top, bottom: j.bottom } : null;
      } catch (e) { if (e.kind === 'connect') throw e; cache.margin[key] = null; }
    }
    const m = cache.margin[key];
    let printableMm = m ? (tapeMm - (m.top + m.bottom) / 10)
      : (t && t.marginL != null && t.marginR != null) ? (tapeMm - (t.marginL + t.marginR) / 10)
      : tapeMm * 0.85;
    if (!(printableMm > 1 && printableMm <= tapeMm)) printableMm = tapeMm * 0.85;
    return { dpi: info.dpi, tapeMm, printableMm };
  }

  const DEFAULT_GEO = { dpi: 360, tapeMm: 12, printableMm: 10.2 };

  // ---------------------------------------------------------------------------
  // ラベルの絵を作る（1行：患者番号 ＋ 氏名）
  // ---------------------------------------------------------------------------
  function normalizeId(s) {
    return String(s || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\s+/g, '').trim();
  }
  function normalizeName(s) { return String(s || '').replace(/[\s　]+/g, ' ').trim(); }

  // 白と黒だけにする。ふちの灰色が残っていると、印刷時に網点にされて文字のふちがギザギザになる
  function binarize(ctx, w, h) {
    const img = ctx.getImageData(0, 0, w, h), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const lum = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      const v = lum < CFG.THRESHOLD ? 0 : 255;
      d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
  }

  // 絵の高さ（点の数。4の倍数。9mm=108、12mm=144）。
  // 実測では、この絵は印刷のときテープの幅いっぱいに引き伸ばされる（stretchImage）。
  // つまり絵の1点は 360dpi の1点ではなく「テープ幅 ÷ 絵の高さ」（9mm・12mm とも 約0.083mm）になる。
  // 以下、mm と点の換算はすべてこの実寸で行う
  function heightOf(geo) { return Math.max(24, Math.round(geo.printableMm * geo.dpi / 25.4 / 4) * 4); }

  // 文字を置いてよい縦の範囲（絵の行）。上下の刷れない余白と、ヘッドの白い線を避ける
  function safeZone(geo, H) {
    const pxPerMm = H / geo.tapeMm;
    const edge = Math.min(Math.floor(H / 4), Math.ceil((geo.tapeMm - geo.printableMm) / 2 * pxPerMm) + 1);
    const full = { top: edge, bottom: H - edge, line: null };
    if (CFG.DEAD_OFFSET_MM == null) return full;
    const line = H / 2 + CFG.DEAD_OFFSET_MM * pxPerMm;      // 白い線の中心（絵の行）。9mm=80.6、12mm=98.6
    const clear = CFG.DEAD_CLEAR_MM * pxPerMm;
    if (line + clear <= full.top || line - clear >= full.bottom) return full;   // 線が印刷範囲の外
    const above = { top: full.top, bottom: Math.max(full.top, Math.floor(line - clear)) };
    const below = { top: Math.min(full.bottom, Math.ceil(line + clear)), bottom: full.bottom };
    const z = (above.bottom - above.top) >= (below.bottom - below.top) ? above : below;   // 広いほうを使う
    return { top: z.top, bottom: z.bottom, line };
  }

  // 文字の上下の端を測る見本（上下にいちばん出る漢字・かな・かっこ・英小文字）。どのラベルも同じ大きさ・同じ高さにそろえるため
  const INK_SAMPLE = '国徹さぴ8（g';

  function renderLabel(id, name, geo) {
    const H = heightOf(geo);
    const pxPerMm = H / geo.tapeMm;
    const zone = safeZone(geo, H), zoneH = zone.bottom - zone.top;
    const marginMm = CFG.MARGIN_01MM / 10;
    const padOf = (size) => Math.max(2, Math.round(size * 0.06));   // 文字の左右に少しだけ空ける

    const canvas = document.createElement('canvas');
    let ctx = canvas.getContext('2d');
    const fontOf = (size) => CFG.FONT_WEIGHT + ' ' + size + 'px ' + CFG.FONT_FAMILY;
    const idSize = (size) => Math.max(1, Math.round(size * CFG.ID_SCALE));
    // 文字の上下の端（基準線から上へ asc、下へ desc）。見本に加えて、実際に刷る文字も測る（かっこや英小文字は少し上下に出る）
    const inkOf = (size) => {
      let asc = 0, desc = 0;
      const add = (font, text) => {
        ctx.font = font; const t = ctx.measureText(text);
        const a = t.actualBoundingBoxAscent, d = t.actualBoundingBoxDescent;
        if (isFinite(a) && isFinite(d) && a > 0) { asc = Math.max(asc, Math.ceil(a)); desc = Math.max(desc, Math.ceil(d)); }
      };
      add(fontOf(size), INK_SAMPLE + name);
      if (id) add(fontOf(idSize(size)), id);
      if (!asc) { asc = Math.ceil(size * 0.88); desc = Math.ceil(size * 0.12); }
      return { asc, desc: Math.max(0, desc) };
    };
    const measure = (size) => {
      ctx.font = fontOf(idSize(size)); const wId = id ? ctx.measureText(id).width : 0;
      ctx.font = fontOf(size); const wName = name ? ctx.measureText(name).width : 0;
      const gap = (id && name) ? size * CFG.GAP_EM : 0;
      return { wId, wName, gap, total: wId + gap + wName };
    };

    // 文字の大きさ：上限（TEXT_MM）から始めて、置いてよい縦の範囲に収まるまで小さくする
    let fs = Math.max(10, Math.round(CFG.TEXT_MM * pxPerMm));
    let ink = inkOf(fs);
    while (fs > 10 && ink.asc + ink.desc > zoneH) { fs--; ink = inkOf(fs); }

    const maxWOf = (size) => Math.max(40, Math.floor((CFG.MAX_LABEL_MM - 2 * marginMm) * pxPerMm) - 2 * padOf(size));
    let m = measure(fs);
    let sx = Math.min(1, maxWOf(fs) / Math.max(1, m.total));
    if (sx < 0.6) {                       // 横に詰めすぎると読みにくいので、それ以上は文字そのものを小さくする
      fs = Math.max(10, Math.floor(fs * sx / 0.6));
      m = measure(fs); ink = inkOf(fs);
      sx = Math.min(1, maxWOf(fs) / Math.max(1, m.total));
    }
    const pad = padOf(fs);
    canvas.width = Math.max(8, Math.ceil(m.total * sx) + pad * 2);
    canvas.height = H;
    ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';               // 背景は必ず白で塗る（透明のままだと黒く印刷される機種がある）
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    ctx.textBaseline = 'alphabetic';
    // 縦の位置：置いてよい範囲の中央に、文字の上下の端をそろえる
    const y = zone.top + Math.max(0, Math.floor((zoneH - (ink.asc + ink.desc)) / 2)) + ink.asc;
    ctx.setTransform(sx, 0, 0, 1, pad, 0);
    if (id) { ctx.font = fontOf(idSize(fs)); ctx.fillText(id, 0, y); }
    if (name) { ctx.font = fontOf(fs); ctx.fillText(name, m.wId + m.gap, y); }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    binarize(ctx, canvas.width, canvas.height);
    return {
      canvas, lengthMm: canvas.width / pxPerMm + 2 * marginMm, squeezed: sx < 0.999,
      fontPx: fs, textMm: Math.round(fs / pxPerMm * 10) / 10, zone,
    };
  }

  // 白い線の位置を測るための絵：テープの幅いっぱいの黒い帯と、テープの幅の表示
  function renderCalibration(geo) {
    const H = heightOf(geo);
    const pxPerMm = H / geo.tapeMm;
    const blockW = Math.round(20 * pxPerMm), gap = Math.round(2 * pxPerMm);
    const canvas = document.createElement('canvas');
    let ctx = canvas.getContext('2d');
    const fs = Math.max(14, Math.round(Math.min(H * 0.42, 3.8 * pxPerMm)));
    const font = 'bold ' + fs + 'px ' + CFG.FONT_FAMILY;
    const label = geo.tapeMm + 'mm 上';
    ctx.font = font;
    const tw = Math.ceil(ctx.measureText(label).width);
    const top = safeZone(geo, H).top;
    canvas.width = blockW + gap + tw + 4; canvas.height = H;
    ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, H);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, blockW, H);              // 黒い帯（上端〜下端）
    ctx.font = font; ctx.textBaseline = 'top';
    ctx.fillText(label, blockW + gap, top);                            // 文字は上の端に寄せる（どちらが上かの目印）
    binarize(ctx, canvas.width, H);
    return { canvas, lengthMm: canvas.width / pxPerMm + 2 * CFG.MARGIN_01MM / 10 };
  }

  // ---------------------------------------------------------------------------
  // 印刷
  // ---------------------------------------------------------------------------
  function printParameter(tapeID) {
    // WebAPI に渡す値（tepraprint.js が送っているものと同じ形）
    return {
      copies: 1,
      tapeCut: 2,                 // 1=切らない 2=ラベルごとに切る 3=最後に切る
      halfCut: 1,                 // 1=ハーフカットなし 2=あり
      printSpeed: 1,              // 1=高速 2=低速
      density: { mode: 1, value: 0 },
      tapeID,                     // 入っているテープに合わせる
      priorityCutSetting: 1,
      halfCutSeparate: 1,
      marginLeftRight: CFG.MARGIN_01MM,
      displayTapeWidth: 1,        // 1=テープ幅の確認画面を出さない
      errorMessage: { mode: 2, fileOutput: 0, filePath: '' },
      displayTransferTape: 1,
      displayPrintSetting: 1,
      cutTitle: 0,
      kanaZen: 0,
      displayPrintPreview: 1,
      stretchImage: 1,            // 絵をテープの幅に合わせる（実測：テープの幅いっぱいに引き伸ばされる）
    };
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitJob(name, jobid) {
    const t0 = Date.now();
    let seen = false;
    while (Date.now() - t0 < 30000) {
      await sleep(400);
      let j;
      try { j = (await api('GET', '/api/printer/job/progress/' + enc(name) + '?jobid=' + enc(jobid))).json || {}; }
      catch (e) {
        if (e.kind === 'connect') throw e;
        if (seen) return;                 // 終わったジョブは一定時間で問い合わせできなくなる＝完了
        if (Date.now() - t0 > 6000) return;
        continue;
      }
      seen = true;
      const err = (j.statusError >>> 0);
      if (err) throw new LabelError(statusMessage(err));
      if (j.canceled) throw new LabelError('印刷が中止されました');
      if (j.jobEnd) return;
    }
  }

  // いまのテプラの状態を確かめて、絵を作って送る（make は状態から絵を作る関数）
  async function sendImage(make, fileName) {
    try {
      const printer = await findPrinter();
      const st = await getStatus(printer);
      if (st.error) throw new LabelError(statusMessage(st.error));
      const geo = await getGeometry(printer, st.tapeID);
      const made = make(geo);
      const base64Str = made.canvas.toDataURL('image/png').split(',')[1];
      const r = await api('POST', '/api/printer/print/' + enc(printer), {
        printFile: { imageFile: { fileName, base64Str } },
        printParameter: printParameter(st.tapeID),
      }, 20000);
      const j = r.json || {};
      if (j.result !== 1 && j.jobid == null) throw new LabelError('テプラの印刷係が印刷を受け付けませんでした', (r.text || '').slice(0, 300));
      if (j.jobid != null) await waitJob(printer, j.jobid);
      return { printer, tapeMm: geo.tapeMm, lengthMm: made.lengthMm };
    } catch (e) { throw explain(e); }
  }

  async function printLabel(idRaw, nameRaw) {
    const id = normalizeId(idRaw), name = normalizeName(nameRaw);
    if (!id && !name) throw new LabelError('患者番号と氏名を入力してください');
    return sendImage((geo) => renderLabel(id, name, geo), 'shinsatsuken.png');
  }

  // 白い線の位置テスト：黒い帯を印刷する。写真を撮れば、線が上端から何mmにあるかが分かる
  async function printCalibration() {
    try {
      const r = await sendImage((geo) => renderCalibration(geo), 'calibration.png');
      toast('位置テストを印刷しました（' + r.tapeMm + 'mmテープ）。平らに置いて真上から写真を撮ってください');
    } catch (e) { const x = explain(e); toast(x.message + (x.detail ? '\n' + x.detail : ''), true); }
  }

  // ---------------------------------------------------------------------------
  // 画面（入力・プレビュー）
  // ---------------------------------------------------------------------------
  let host = null, shadow = null;
  function ui() {
    if (shadow) return shadow;
    host = document.createElement('div');
    host.id = 'sanakuri-label-host';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
    shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = [
      ':host{all:initial}',
      '*{box-sizing:border-box;font-family:"Yu Gothic UI","Meiryo",sans-serif}',
      '.back{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;pointer-events:auto}',
      '.panel{background:#fff;color:#222;border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,.35);width:min(560px,92vw);padding:20px 22px;font-size:14px}',
      'h2{margin:0 0 14px;font-size:17px}',
      'label{display:block;margin:10px 0 4px;font-size:13px;color:#555}',
      'input{width:100%;padding:8px 10px;font-size:18px;border:1px solid #bbb;border-radius:4px}',
      'input:focus{outline:2px solid #1565c0;border-color:#1565c0}',
      '.prev{margin:14px 0 4px;padding:10px;background:#eceff1;border-radius:4px;overflow:hidden;min-height:54px;display:flex;align-items:center}',
      '.prev canvas{background:#fff;box-shadow:0 0 0 1px #90a4ae;max-width:100%;height:auto}',
      '.note{font-size:12px;color:#666;min-height:16px}',
      '.note.warn{color:#c62828}',
      '.btns{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}',
      'button{padding:9px 18px;font-size:14px;border-radius:4px;border:1px solid #bbb;background:#fff;color:#222;cursor:pointer}',
      'button.primary{background:#1565c0;border-color:#1565c0;color:#fff}',
      'button:disabled{opacity:.5;cursor:default}',
      'textarea{width:100%;height:320px;font-family:Consolas,monospace;font-size:12px;border:1px solid #bbb;border-radius:4px;padding:8px}',
      '.toast{position:fixed;right:16px;bottom:16px;padding:10px 16px;border-radius:6px;font-size:14px;color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.3);opacity:0;transition:opacity .2s;pointer-events:none;max-width:420px;white-space:pre-wrap}',
    ].join('\n');
    shadow.appendChild(style);
    (document.body || document.documentElement).appendChild(host);
    return shadow;
  }

  function el(tag, props, children) {
    const e = document.createElement(tag);
    for (const k of Object.keys(props || {})) { if (k === 'text') e.textContent = props[k]; else if (k === 'cls') e.className = props[k]; else e[k] = props[k]; }
    for (const c of (children || [])) e.appendChild(c);
    return e;
  }

  function toast(msg, isError) {
    const d = el('div', { cls: 'toast', text: msg });
    d.style.background = isError ? '#c62828' : '#2e7d32';
    ui().appendChild(d);
    requestAnimationFrame(() => { d.style.opacity = '1'; });
    setTimeout(() => { d.style.opacity = '0'; setTimeout(() => d.remove(), 300); }, isError ? 7000 : 2500);
  }

  // ページ上で文字を選択してから開いたとき：最初の数字の並びを患者番号、残りを氏名として入れておく
  function fromSelection() {
    let t = '';
    try { t = String(window.getSelection ? window.getSelection() : '').slice(0, 200); } catch (e) { return null; }
    t = t.replace(/[\r\n\t\u3000]+/g, ' ').trim();
    if (!t) return null;
    const m = t.match(/[0-9０-９]+/);
    const id = m ? normalizeId(m[0]) : '';
    const rest = (m ? (t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length)) : t)
      .replace(/患者番号|患者ID|カルテ番号|診察券番号|氏名|名前/g, ' ').replace(/[:：()（）]/g, ' ').replace(/(様|さん)\s*$/, '');
    const name = normalizeName(rest);
    return (id || name) ? { id, name } : null;
  }

  let dialogOpen = false, dialogKeyHandler = null;
  function closeDialog(back) {
    if (back) back.remove();
    if (dialogKeyHandler) { document.removeEventListener('keydown', dialogKeyHandler, true); dialogKeyHandler = null; }
    dialogOpen = false;
  }
  // 入力画面が開いているあいだのキー操作。フォーカスが外れていても Esc / Enter が効くよう、ページ全体で受ける
  function bindDialogKeys(panel, onEnter, onEscape, passEnter) {
    dialogKeyHandler = (e) => {
      const path = e.composedPath ? e.composedPath() : [];
      const inside = path.includes(panel);
      const tg = e.target;
      const orphan = (tg === document.body || tg === document.documentElement || !!(tg && tg.classList && tg.classList.contains(BTN_CLASS)));   // 🖨 を押した直後は、フォーカスがまだ行のボタンに残っている
      if (!inside && !orphan) return;     // ページ側の入力欄で打っているキーには手を出さない
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onEscape(); return; }
      if (e.key === 'Enter' && onEnter) {
        if (e.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }   // 日本語の変換確定の Enter では印刷しない
        if (passEnter && path.includes(passEnter)) { e.stopPropagation(); return; } // 「キャンセル」上の Enter はそのまま
        e.preventDefault(); e.stopPropagation(); onEnter(); return;
      }
      if (inside) e.stopPropagation();    // デジカル側のキー操作（F9 など）に伝えない
    };
    document.addEventListener('keydown', dialogKeyHandler, true);
  }

  function openDialog(initial) {
    if (dialogOpen) return;
    dialogOpen = true;
    const init = initial || fromSelection() || {};
    const idIn = el('input', { type: 'text', inputMode: 'numeric', autocomplete: 'off', value: normalizeId(init.id) });
    const nameIn = el('input', { type: 'text', autocomplete: 'off', value: normalizeName(init.name) });
    const prev = el('div', { cls: 'prev' });
    const note = el('div', { cls: 'note', text: 'テプラの状態を確認しています…' });
    const cancel = el('button', { type: 'button', text: 'キャンセル' });
    const ok = el('button', { type: 'button', cls: 'primary', text: '🖨 印刷' });
    const panel = el('div', { cls: 'panel' }, [
      el('h2', { text: '診察券ラベル' }),
      el('label', { text: '患者番号' }), idIn,
      el('label', { text: '氏名' }), nameIn,
      prev, note,
      el('div', { cls: 'btns' }, [cancel, ok]),
    ]);
    const back = el('div', { cls: 'back' }, [panel]);
    ui().appendChild(back);

    let geo = DEFAULT_GEO, ready = '', busy = false;
    const redraw = () => {
      const id = normalizeId(idIn.value), name = normalizeName(nameIn.value);
      prev.textContent = '';
      if (!id && !name) return;
      const r = renderLabel(id, name, geo);
      r.canvas.style.height = Math.round(r.canvas.height * 0.45) + 'px';
      prev.appendChild(r.canvas);
      if (ready) { note.className = 'note'; note.textContent = ready + '・長さ 約' + Math.round(r.lengthMm) + 'mm' + (r.squeezed ? '（長いので横に詰めています）' : ''); }
    };
    const showProblem = (e) => { const x = explain(e); note.className = 'note warn'; note.textContent = x.message + (x.detail ? '\n' + x.detail : ''); };

    (async () => {
      try {
        const printer = await findPrinter();
        const st = await getStatus(printer);
        if (!dialogOpen) return;
        if (st.error) { ready = ''; showProblem(new LabelError(statusMessage(st.error))); return; }
        geo = await getGeometry(printer, st.tapeID);
        ready = 'テプラ接続OK（' + geo.tapeMm + 'mmテープ）';
        redraw();
        if (!prev.firstChild) { note.className = 'note'; note.textContent = ready; }
      } catch (e) { if (dialogOpen) showProblem(e); }
    })();

    const submit = async () => {
      if (busy) return;
      busy = true; ok.disabled = true; ok.textContent = '印刷中…';
      try {
        const r = await printLabel(idIn.value, nameIn.value);
        closeDialog(back);
        toast('診察券ラベルを印刷しました（' + r.tapeMm + 'mm・約' + Math.round(r.lengthMm) + 'mm）');
      } catch (e) {
        showProblem(e);
        busy = false; ok.disabled = false; ok.textContent = '🖨 印刷';
        ok.focus();
      }
    };
    idIn.addEventListener('input', redraw);
    nameIn.addEventListener('input', redraw);
    ok.addEventListener('click', submit);
    cancel.addEventListener('click', () => closeDialog(back));
    back.addEventListener('mousedown', (e) => { if (e.target === back) closeDialog(back); });
    bindDialogKeys(panel, submit, () => closeDialog(back), cancel);
    redraw();
    const focusFirst = () => { if (dialogOpen && back.isConnected && !panel.contains(shadow.activeElement)) (idIn.value ? (nameIn.value ? ok : nameIn) : idIn).focus(); };
    focusFirst();                         // すぐに入力画面へフォーカスを移す（そのまま Enter で印刷できるように）
    setTimeout(focusFirst, 60);           // ページ側がフォーカスを取り戻した場合の保険
  }

  // 診断：うまく出ないときに、状態をまとめて表示する（そのままコピーして送れる）
  async function openDiagnosis() {
    if (dialogOpen) return;
    dialogOpen = true;
    const ta = el('textarea', { readOnly: true, value: '調べています…' });
    const copy = el('button', { type: 'button', text: 'コピー' });
    const close = el('button', { type: 'button', cls: 'primary', text: '閉じる' });
    const diagPanel = el('div', { cls: 'panel' }, [el('h2', { text: '診察券ラベル：接続の診断' }), ta, el('div', { cls: 'btns' }, [copy, close])]);
    const back = el('div', { cls: 'back' }, [diagPanel]);
    ui().appendChild(back);
    bindDialogKeys(diagPanel, null, () => closeDialog(back), null);
    close.addEventListener('click', () => closeDialog(back));
    copy.addEventListener('click', () => { ta.select(); try { navigator.clipboard.writeText(ta.value); } catch (e) { document.execCommand('copy'); } copy.textContent = 'コピーしました'; });
    const out = { script: VERSION, page: location.host, time: new Date().toISOString() };
    const tryGet = async (label, method, path, body) => {
      try { const r = await api(method, path, body); out[label] = r.json != null ? r.json : r.text; }
      catch (e) { out[label] = { error: e.kind || String(e), status: e.status, body: (e.text || '').slice(0, 200) }; }
    };
    await tryGet('version', 'GET', '/api/printer/version');
    out.apiBase = apiBase;
    await tryGet('printers', 'GET', '/api/printer');
    let names = [];
    try { names = await listPrinters(); } catch (e) { /* 上で記録済み */ }
    for (const n of names) {
      await tryGet('online ' + n, 'GET', '/api/printer/onlinestatus/' + enc(n));
      await tryGet('status ' + n, 'GET', '/api/printer/lwstatus/' + enc(n));
      await tryGet('info ' + n, 'GET', '/api/printer/info/' + enc(n));
      const inf = out['info ' + n], cur = out['status ' + n];
      if (inf && Array.isArray(inf.tapeList)) inf.tapeList = inf.tapeList.filter((t) => cur && t.tapeID === cur.tapeID);
      const st = out['status ' + n];
      if (st && st.tapeID) {
        await tryGet('margin ' + n, 'POST', '/api/printer/getmargin/' + enc(n), { tapeID: st.tapeID, templateFile: null });
        try {
          const geo = await getGeometry(n, st.tapeID), r = renderLabel('12345', 'テスト', geo);
          out['label ' + n] = {
            tapeMm: geo.tapeMm, printableMm: geo.printableMm, dpi: geo.dpi, imagePx: r.canvas.width + 'x' + r.canvas.height,
            fontPx: r.fontPx, textMm: r.textMm, textRows: r.zone.top + '-' + r.zone.bottom, deadRow: r.zone.line == null ? null : Math.round(r.zone.line * 10) / 10,
          };
        } catch (e) { out['label ' + n] = { error: String((e && e.message) || e) }; }
      }
    }
    ta.value = JSON.stringify(out, null, 2);
  }

  // ---------------------------------------------------------------------------
  // 受付患者一覧：前回受付日が「初」の行に 🖨 ボタンを出す
  // ---------------------------------------------------------------------------
  const BTN_CLASS = 'sanakuri-label-btn';
  const onReception = () => CFG.RECEPTION_PATH.test(location.pathname);
  const compact = (s) => String(s || '').replace(/[\s　]+/g, '');
  // セルに直接書かれている文字だけを読む（こちらで足したボタンの文字は数えない）
  function ownText(td) {
    let t = '';
    for (const n of td.childNodes) { if (n.nodeType === 3) t += n.textContent; }
    return t.trim();
  }

  // 受付患者一覧の表と、見る列の位置を探す（見出しの文字で探すので、列の並びが変わっても追従する）
  function findReceptionTable() {
    for (const table of document.querySelectorAll('table')) {
      const head = table.tHead && table.tHead.rows[0];
      if (!head) continue;
      const idx = {};
      for (let i = 0; i < head.cells.length; i++) {
        const tx = compact(head.cells[i].textContent);
        if (tx === CFG.COL_NO) idx.no = i; else if (tx === CFG.COL_NAME) idx.name = i; else if (tx === CFG.COL_PREV) idx.prev = i;
      }
      if (idx.no != null && idx.name != null && idx.prev != null) return { table, idx };
    }
    return null;
  }

  // その行の患者番号と氏名（漢字）を読む。押した瞬間の表示から読むので、行の中身が入れ替わっていても正しい人になる
  function readRow(row, idx) {
    const noCell = row.cells[idx.no], nameCell = row.cells[idx.name];
    const id = normalizeId(noCell ? (ownText(noCell) || noCell.textContent) : '');
    let name = '';
    if (nameCell) {
      const parts = Array.from(nameCell.querySelectorAll('span')).filter((sp) => !sp.querySelector('span')).map((sp) => normalizeName(sp.textContent)).filter(Boolean);
      name = parts.length ? parts[parts.length - 1] : normalizeName(nameCell.textContent);   // カナ・漢字の順に並ぶので、最後が漢字の氏名
    }
    return { id, name };
  }

  function makeRowButton() {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = BTN_CLASS;
    b.textContent = '🖨';
    b.title = '診察券ラベルを印刷';
    b.style.cssText = 'margin-left:8px;padding:0 7px;height:26px;line-height:24px;font-size:15px;vertical-align:middle;' +
      'border:1px solid #1565c0;border-radius:4px;background:#1565c0;color:#fff;cursor:pointer;position:relative;z-index:1;';
    const stop = (e) => { e.stopPropagation(); };   // 行そのものを押した扱い（カルテを開くなど）にしない
    for (const ev of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick']) b.addEventListener(ev, stop);
    b.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const row = b.closest('tr'), found = findReceptionTable();
      if (!row || !found) return;
      const p = readRow(row, found.idx);
      if (!p.id) { toast('この行にはまだ患者番号がありません。患者登録のあとで押してください', true); return; }
      openDialog(p);
    });
    return b;
  }

  function scanReception() {
    if (!onReception()) return 0;
    const found = findReceptionTable();
    if (!found) return 0;
    let n = 0;
    for (const body of found.table.tBodies) {
      for (const row of body.rows) {
        const td = row.cells[found.idx.prev];
        if (!td) continue;
        const first = ownText(td) === CFG.FIRST_MARK;
        const btn = td.querySelector('button.' + BTN_CLASS);
        if (first && !btn) td.appendChild(makeRowButton());
        else if (!first && btn) btn.remove();
        if (first) n++;
      }
    }
    return n;
  }

  // 一覧が書き換わったときだけ、少し待ってからまとめて見直す（受付以外の画面では何もしない）
  let scanTimer = null;
  function scheduleScan() {
    if (scanTimer || !onReception()) return;
    scanTimer = setTimeout(() => { scanTimer = null; try { scanReception(); } catch (e) { /* 画面の作りが変わってもデジカルの邪魔はしない */ } }, 200);
  }
  new MutationObserver(scheduleScan).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  scheduleScan();

  // ---------------------------------------------------------------------------
  // 入口：Tampermonkey のメニューとキー
  // ---------------------------------------------------------------------------
  try {
    GM_registerMenuCommand('🖨 診察券ラベルを印刷…', () => openDialog());
    GM_registerMenuCommand('診察券ラベル：接続の診断', () => openDiagnosis());
    GM_registerMenuCommand('診察券ラベル：白い線の位置テスト印刷', () => printCalibration());
  } catch (e) { /* メニューが使えない環境でもキーで開ける */ }

  document.addEventListener('keydown', (e) => {
    const h = CFG.HOTKEY;
    if (e.code !== h.code || !!e.altKey !== !!h.alt || !!e.shiftKey !== !!h.shift || e.ctrlKey || e.metaKey) return;
    e.preventDefault(); e.stopPropagation();
    openDialog();
  }, true);

  // ほかのスクリプトやテストから呼べるようにしておく
  window.__sanakuriLabel = { version: VERSION, openDialog, openDiagnosis, printLabel, printCalibration, renderLabel, renderCalibration, fromSelection, scanReception };
})();
