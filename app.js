/* 译词通 - 离线英汉互译 + 自动生词本
 * 纯前端，无需网络，数据存在 localStorage
 * 使用牛津英汉词典核心词汇
 */

(function () {
  'use strict';

  var LS_VOCAB = 'tw_vocab';
  var LS_HISTORY = 'tw_history';
  var LS_LANG = 'tw_lang'; // 当前翻译方向
  var LS_API = 'tw_api';   // 自建翻译接口地址
  var LS_TOKEN = 'tw_sync_token';   // 登录令牌（90 天有效，实现"保持登录"）
  var LS_USER = 'tw_sync_user';
  var REMOTE_ENGINE = 'https://107-175-122-81.sslip.io/transword-engine/translate';
  var SYNC_BASE = 'https://107-175-122-81.sslip.io/transword-sync';
  var syncTimer = null, syncBusy = false;

  // 词典数据：完整版在本地/后台离线缓存中可用；公网首访按需加载分片。
  var DICT = (typeof OXFORD_DICT !== 'undefined') ? OXFORD_DICT : {};
  var CN_DICT = (typeof window.CN_DICT !== 'undefined') ? window.CN_DICT : {};
  var dictLoader = (typeof window.TW_DICT_LOADER !== 'undefined') ? window.TW_DICT_LOADER : null;

  // 当前翻译方向: 'en2zh' 或 'zh2en'
  var currentLang = localStorage.getItem(LS_LANG) || 'en2zh';

  // ========== 英译汉 ==========
  function translateEn2Zh(text) {
    var lower = text.toLowerCase().trim();
    if (!lower) return null;
    
    // 先尝试完整匹配（返回完整释义，多义词保留所有意思）
    if (DICT[lower]) {
      return { text: DICT[lower], exact: true };
    }
    // 句子逐词翻译
    return { text: translateSentenceEn2Zh(lower), exact: false };
  }

  // 富词条格式："ph:音标;;n. 义项;;v. 义项"（ECDICT 富化）。
  // 旧格式（无 ;;）整体即释义，完全兼容。
  function parseRichEntry(entry) {
    var s = String(entry == null ? '' : entry);
    var segs = s.split(';;');
    var ph = '';
    var parts = [];
    for (var i = 0; i < segs.length; i++) {
      var seg = segs[i].trim();
      if (i === 0 && seg.indexOf('ph:') === 0) { ph = seg.slice(3).trim(); continue; }
      if (seg) parts.push(seg);
    }
    if (!ph && parts.length <= 1) return { ph: '', parts: s ? [s] : [] };
    return { ph: ph, parts: parts };
  }
  function stripPos(s) {
    return String(s).replace(/^[a-z]{1,5}\.\s*/, '').trim();
  }
  // 句子逐词模式下每个词只取最常用的第一个义项，保证输出可读；
  // 完整多义只在"查单词"时展示（translateEn2Zh 的精确匹配分支）。
  function firstSense(entry) {
    var rich = parseRichEntry(entry);
    return stripPos(rich.parts[0] || '').split(/[，,；;]/)[0].trim();
  }
  // 冠词在逐词对照里是噪音（the→"那"），句子模式直接跳过
  var ARTICLES = { the: 1, a: 1, an: 1 };

  function translateSentenceEn2Zh(text) {
    var words = text.replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/).filter(Boolean);
    if (!words.length) return '';

    var results = [];
    var i = 0;
    while (i < words.length) {
      // 冠词去噪（the→"那"），必须在短语匹配之前跳过
      if (ARTICLES[words[i]] && !DICT[words.slice(i, i + 2).join(' ')] && !DICT[words.slice(i, i + 3).join(' ')]) {
        // 冠词后面没有紧跟的短语词条（如 "the united states"）时才跳过
        var hasPhrase = false;
        for (var pl = 3; pl >= 2; pl--) {
          if (i + pl <= words.length && DICT[words.slice(i, i + pl).join(' ')]) { hasPhrase = true; break; }
        }
        if (!hasPhrase) { i++; continue; }
      }
      // 优先匹配2-3词短语（短语动词：get up / turn off / look for…）
      var found = false;
      for (var len = 3; len >= 1; len--) {
        if (i + len > words.length) continue;
        var phrase = words.slice(i, i + len).join(' ');
        if (DICT[phrase]) {
          var ps = firstSense(DICT[phrase]);
          if (ps) results.push(ps);
          i += len;
          found = true;
          break;
        }
      }
      if (!found) {
        var w = words[i];
        var trans = DICT[w];
        // 词形还原
        if (!trans) {
          if (w.endsWith('ies')) trans = DICT[w.slice(0, -3) + 'y'];
          else if (w.endsWith('ied')) trans = DICT[w.slice(0, -3) + 'y'];
          else if (w.endsWith('es')) trans = DICT[w.slice(0, -2)] || DICT[w.slice(0, -1)];
          else if (w.endsWith('s') && w.length > 3) trans = DICT[w.slice(0, -1)];
          else if (w.endsWith('ed') && w.length > 4) {
            trans = DICT[w.slice(0, -2)] || DICT[w.slice(0, -1)];
            if (!trans) trans = DICT[w.slice(0, -2) + 'e'];
          }
          else if (w.endsWith('ing') && w.length > 5) {
            trans = DICT[w.slice(0, -3)];
            if (!trans) trans = DICT[w.slice(0, -3) + 'e'];
            if (!trans) trans = DICT[w.slice(0, -4)];
          }
          else if (w.endsWith('er') && w.length > 4) trans = DICT[w.slice(0, -2)];
          else if (w.endsWith('est') && w.length > 5) trans = DICT[w.slice(0, -3)];
          else if (w.endsWith('ly') && w.length > 4) trans = DICT[w.slice(0, -2)];
        }
        if (trans) {
          var ws = firstSense(trans);
          if (ws) results.push(ws);
        } else {
          // 未收录的词保留原文。原来包成 "[fox]" 用户看不懂这个方括号是什么意思，
          // 整句已经有"逐词直译仅供参考"的标注，保留原词反而更好读。
          results.push(w);
        }
        i++;
      }
    }
    return results.join('；');
  }

  // ========== 汉译英 ==========
  function translateZh2En(text) {
    text = text.trim();
    if (!text) return null;

    // 防御：汉译英模式下输入了英文 → 走英译词典，避免逐字母输出垃圾
    if (/^[a-zA-Z][a-zA-Z0-9\s'.-]*$/.test(text)) {
      return translateEn2Zh(text);
    }

    // 先尝试完整匹配（返回完整候选，如"ready;spare;auxiliary"保留所有意思）
    if (CN_DICT[text]) {
      return { text: CN_DICT[text], exact: true, missing: 0 };
    }
    // 逐词匹配；缺字时结果不完整，命中多词时只是逐字直译（词序不可靠）
    var r = translateSentenceZh2En(text);
    return { text: r.text, exact: false, missing: r.missing, hits: r.hits };
  }

  function translateSentenceZh2En(text) {
    var results = [];
    var i = 0;
    var len = text.length;
    var missing = 0;
    var hits = 0;

    while (i < len) {
      // 跳过标点、空格
      if (/[\s，。？！；：""''（）【】《》、,\.\?!;:()]/.test(text[i])) {
        i++;
        continue;
      }

      // 优先匹配长词（最长8个字，最短1个字）
      var found = false;
      for (var l = Math.min(8, len - i); l >= 1; l--) {
        var phrase = text.substring(i, i + l);
        if (CN_DICT[phrase]) {
          // 多候选（如 "lav;restroom"）在句中只取首个，避免出现分号
          results.push(String(CN_DICT[phrase]).split(';')[0]);
          i += l;
          found = true;
          hits++;
          break;
        }
      }
      if (!found) {
        // 未收录：跳过，绝不把原汉字塞进英文输出。
        // 曾经这里 push(text[i])，导致「备用」→「备 use」这种中英混杂垃圾。
        missing++;
        i++;
      }
    }
    return { text: results.join(' '), missing: missing, hits: hits };
  }

  // ========== 主翻译函数（离线词典）==========
  function translateAs(text, lang) {
    if (lang === 'zh2en') {
      return translateZh2En(text);
    }
    return translateEn2Zh(text);
  }

  // 判断"汉译英模式下输入了纯英文"：此时实际要做的是英译汉。
  // 不这么做的话，引擎会按 zh-CN|en 翻英文，产出 "Fun" 这种无意义结果。
  function looksEnglish(text) {
    return /^[a-zA-Z][a-zA-Z0-9\s'.,!?\-]*$/.test(text);
  }

  // ========== 翻译源链：自建接口 → 免费接口(MyMemory) → 离线词典 ==========
  // 自建引擎 translate-api.py（Argos 离线神经翻译）监听 8766。
  //
  // 关键：这里不能用写死的 localhost。手机上打开页面时，"localhost"指的是
  // 手机自己，而不是运行引擎的电脑——自建引擎这一层会静默失效，
  // 用户只会看到画面"卡在免费接口"或者迟迟没反应却找不到原因。
  // 所以页面通过服务器打开时一律走同源 /engine（server.js 转发到 8766）：
  //   电脑 http://localhost:8765 或手机 http://192.168.0.254:8765，引擎都走 /engine；
  //   手机不会把 localhost 解析成手机自己；
  //   HTTPS 下（手机离线安装需要）也不会因为 http:// 而被当混合内容拦掉。
  // 只有 file:// 直接打开、没有服务器可代理时，才直连本机 8766。
  var API_PORT = 8766;
  // 线上运行位置：'vps'（部署在 107-175-122-81.sslip.io，同源）/'github'（GitHub Pages，跨域）/''
  function onlineHost() {
    try {
      var h = (location && location.hostname) || '';
      if (/sslip\.io$/.test(h)) return 'vps';
      if (/demoncplus\.github\.io$/.test(h)) return 'github';
      return '';
    } catch (e) { return ''; }
  }
  function sameOriginEngine() {
    try {
      if (typeof location === 'undefined') return '';
      // file:// 没有同源服务器可代理，返回空表示"不可用"
      if (!location.protocol || location.protocol === 'file:') return '';
      if (!location.host) return '';
      return location.origin + '/engine';
    } catch (e) { return ''; }
  }
  function defaultApiUrl() {
    // VPS 线上版：页面/引擎/同步同源，走 /transword-engine/ 反代（无跨域、最快）
    if (onlineHost() === 'vps') return location.origin + '/transword-engine/translate';
    // GitHub Pages 备份入口：跨域直连 VPS 引擎
    if (onlineHost() === 'github') return REMOTE_ENGINE;
    var same = sameOriginEngine();
    if (same) return same;
    return 'http://localhost:' + API_PORT + '/translate';
  }
  function getApiUrl() {
    try {
      var v = localStorage.getItem(LS_API);
      // 空字符串/纯空格一律视为"未配置"，必须回落到自建引擎，
      // 否则输入框被清空后会把空值存下来，导致每次都跳过自建引擎直接降级到免费接口。
      if (v === null || !v.trim()) return defaultApiUrl();
      return v.trim();
    }
    catch (e) { return defaultApiUrl(); }
  }

  // 调试/自测钩子：暴露接口地址解析（test.js 用它回归"空配置不应跳过自建引擎"）
  if (typeof window !== 'undefined') {
    window.TW_DEBUG = {
      getApiUrl: getApiUrl,
      defaultApiUrl: defaultApiUrl,
      sameOriginEngine: sameOriginEngine,
      API_PORT: API_PORT,
      get DEFAULT_API() { return defaultApiUrl(); }   // 保持旧名字可用（跟随当前来源）
    };
  }

  // 译文语言脚本校验（目标中文则必须含汉字，目标英文则必须不含汉字）
  function scriptValid(t, wantCjk) {
    if (!t || typeof t !== 'string') return false;
    if (/^MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(t)) return false;
    var hasCjk = /[\u4e00-\u9fff]/.test(t);
    if (wantCjk) {
      if (!hasCjk) return false;
      // 拒绝中英混杂垃圾（如引擎把 chinese 错译成"中国语Name"）：
      // 目标中文不应含连续 3 个及以上的英文字母（保留 iPhone 这类专名由短串通过）
      if (/[a-zA-Z]{3,}/.test(t)) return false;
      return true;
    }
    return !hasCjk;
  }

  // 自建接口：GET {endpoint}?text=..&langpair=en|zh-CN
  // 返回 JSON {translatedText|translation|text} 或纯文本译文（协议与 MyMemory 兼容）
  function customTranslate(endpoint, text, langpair, timeoutMs) {
    return new Promise(function (resolve) {
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      // 超时按调用方要求（长句/分段需要更久），默认 8 秒保证短查询不卡死
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeoutMs || 8000);
      var sep = endpoint.indexOf('?') >= 0 ? '&' : '?';
      var url = endpoint + sep + 'text=' + encodeURIComponent(text) +
        '&langpair=' + encodeURIComponent(langpair);
      fetch(url, ctrl ? { signal: ctrl.signal } : {})
        .then(function (r) {
          // 必须先看状态码：引擎没启动时同源代理会返回 503，
          // 路由不对会返回 404 "Not Found"。这些错误页是纯文本，
          // 若不过滤会被当成"纯文本译文"直接显示给用户（就是用户看到的垃圾输出）。
          if (!r.ok) return null;
          return r.text();
        })
        .then(function (body) {
          clearTimeout(timer);
          if (body === null) { resolve(null); return; }
          var wantCjk = /\|zh/.test(langpair);
          var out = '';
          try {
            var j = JSON.parse(body);
            out = (j && (j.translatedText || j.translation || j.text || j.result)) || '';
          } catch (e) {
            out = body; // 纯文本响应
          }
          out = (out || '').trim();
          // 兜底：即便状态码是 200，明显是错误页/空响应的也不要
          if (/^(not found|bad request|internal server error|service unavailable)$/i.test(out)) {
            resolve(null);
            return;
          }
          resolve(scriptValid(out, wantCjk) ? out : null);
        })
        .catch(function () {
          clearTimeout(timer);
          resolve(null);
        });
    });
  }

  // 从 MyMemory 返回数据中挑选目标语言正确、质量最高的译文
  // 注意：responseData.translatedText 可能是垃圾记忆数据（如 "i love you"->"wo hen mei"），必须校验
  function pickResult(data, langpair) {
    if (!data) return null;
    var wantCjk = /\|zh/.test(langpair); // 目标语言是否为中文
    function valid(t) { return scriptValid(t, wantCjk); }
    var cands = [];
    if (data.responseData && valid(data.responseData.translatedText)) {
      cands.push({ t: data.responseData.translatedText, m: 1 }); // 顶层候选优先级最高
    }
    if (data.matches && data.matches.length) {
      data.matches.forEach(function (x) {
        if (x && valid(x.translation)) cands.push({ t: x.translation, m: x.match || 0 });
      });
    }
    if (!cands.length) return null;
    cands.sort(function (a, b) { return b.m - a.m; });
    var best = cands[0].t.trim();
    return best || null;
  }

  // 超长文本直接发给引擎必然超时（引擎单次有长度上限），
  // 这里按句子切成不超过 maxLen 的段，逐段翻译后再按原顺序拼回去。
  // 句子边界优先，避免把一句话从中间劈开导致译文错乱。
  function splitForEngine(text, maxLen) {
    var s = String(text == null ? '' : text).trim();
    if (!s) return [];
    if (s.length <= maxLen) return [s];
    var parts = s.match(/[^.!?。！？；;\n]+[.!?。！？；;\n]*/g) || [s];
    var segs = [], cur = '';
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p.length > maxLen) {                 // 单句本身超长，硬切
        if (cur) { segs.push(cur); cur = ''; }
        for (var j = 0; j < p.length; j += maxLen) segs.push(p.slice(j, j + maxLen));
        continue;
      }
      if ((cur + p).length > maxLen) { segs.push(cur); cur = p; }
      else cur += p;
    }
    if (cur) segs.push(cur);
    return segs;
  }

  // 分段并行翻译：最多 3 路并发，任一段失败就整体判失败
  //（宁可不给结果，也不给一段残缺译文让用户误以为翻译完了）
  function translateSegments(endpoint, text, langpair) {
    var segs = splitForEngine(text, 180);
    if (segs.length <= 1) return customTranslate(endpoint, text, langpair, 12000);
    var results = new Array(segs.length);
    var cursor = 0;
    function worker() {
      if (cursor >= segs.length) return Promise.resolve();
      var my = cursor++;
      return customTranslate(endpoint, segs[my], langpair, 15000).then(function (r) {
        results[my] = r;
        return worker();
      });
    }
    var pool = [];
    for (var k = 0; k < Math.min(3, segs.length); k++) pool.push(worker());
    return Promise.all(pool).then(function () {
      for (var i = 0; i < results.length; i++) if (!results[i]) return null;
      return results.join(' ');
    });
  }

  function onlineTranslate(text, langpair) {
    return new Promise(function (resolve) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) { resolve(null); return; }
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 8000);
      var url = 'https://api.mymemory.translated.net/get?q=' +
        encodeURIComponent(text) + '&langpair=' + langpair;
      fetch(url, ctrl ? { signal: ctrl.signal } : {})
        .then(function (r) { return r.json(); })
        .then(function (data) {
          clearTimeout(timer);
          resolve(pickResult(data, langpair));
        })
        .catch(function () {
          clearTimeout(timer);
          resolve(null); // 网络失败/超时
        });
    });
  }

  // ========== 存储 ==========
  function load(key, def) {
    try { return JSON.parse(localStorage.getItem(key)) || def; }
    catch (e) { return def; }
  }
  function save(key, val) { localStorage.setItem(key, JSON.stringify(val)); }

  // 清洗生词本数据。
  // 历史版本可能留下残缺条目（缺 src / dst 是数字或 null / 整个元素是 null）。
  // 这些脏数据会让 vocabKey() 里的 src.toLowerCase() 抛异常，
  // 而异常发生在去重循环中、save() 之前 —— 结果是此后每一次 addToVocab 都半路中断，
  // 用户再搜任何词都进不了生词本，表现为"生词本还是没有添加我刚刚搜索的单词"。
  function sanitizeVocab(raw) {
    if (!Array.isArray(raw)) return [];
    var out = [];
    raw.forEach(function (it) {
      if (!it || typeof it !== 'object') return;
      var src = (typeof it.src === 'string') ? it.src : (it.src == null ? '' : String(it.src));
      if (!src.trim()) return;                        // 没有原文的条目没有意义，丢弃
      var dst = (typeof it.dst === 'string') ? it.dst : (it.dst == null ? '' : String(it.dst));
      var lang = (it.lang === 'zh2en') ? 'zh2en' : 'en2zh';
      var ts = (typeof it.ts === 'number' && isFinite(it.ts)) ? it.ts : Date.now();
      var count = (typeof it.count === 'number' && it.count > 0) ? Math.floor(it.count) : 1;
      // flag: '' 正常译文 | 'literal' 逐词直译（仅供参考）| 'pending' 暂未收录译文
      var flag = (it.flag === 'literal' || it.flag === 'pending') ? it.flag : '';
      // right/wrong：复习模式里「记住了/没记住」的累计次数（用于优先复习生疏词）
      var right = (typeof it.right === 'number' && it.right > 0) ? Math.floor(it.right) : 0;
      var wrong = (typeof it.wrong === 'number' && it.wrong > 0) ? Math.floor(it.wrong) : 0;
      out.push({ src: src, dst: dst, lang: lang, ts: ts, count: count, flag: flag,
                 deleted: !!it.deleted, right: right, wrong: wrong });
    });
    return out;
  }

  var rawVocab = load(LS_VOCAB, []);
  var vocab = sanitizeVocab(rawVocab);
  // 清洗后发现与磁盘不一致（说明确实存在脏数据）→ 立即回写一份干净数据
  if (Array.isArray(rawVocab) && vocab.length !== rawVocab.length) {
    save(LS_VOCAB, vocab);
  }
  var history = load(LS_HISTORY, []);

  // ========== DOM ==========
  var $ = function (id) { return document.getElementById(id); };
  var srcEl = $('src'), resultEl = $('result'), resultSrc = $('result-src'),
      resultText = $('result-text'), resultDict = $('result-dict'),
      savedTip = $('saved-tip');

  var lastQuery = '';

  // ========== 语言切换 ==========
  function setLang(lang, focusInput) {
    currentLang = lang;
    localStorage.setItem(LS_LANG, lang);

    $('lang-en2zh').classList.toggle('active', lang === 'en2zh');
    $('lang-zh2en').classList.toggle('active', lang === 'zh2en');

    if (lang === 'en2zh') {
      srcEl.placeholder = '输入英文单词或句子，回车翻译…';
    } else {
      srcEl.placeholder = '输入中文词语或句子，回车翻译…';
    }

    // 清空当前输入和结果
    srcEl.value = '';
    resultEl.classList.add('hidden');
    // 只在用户主动切换语言时聚焦输入框。
    // 页面刚打开时不能聚焦：手机上会立刻弹出键盘挡住半屏，
    // 用户还没看清界面就被键盘顶开（桌面端无感，所以以前没暴露）。
    if (focusInput) srcEl.focus();
  }

  var reqSeq = 0; // 翻译请求序号，防止旧响应覆盖新结果

  function doTranslate() {
    var text = srcEl.value.trim();
    if (!text) return;
    lastQuery = text;
    var mySeq = ++reqSeq;

    // 汉译英模式下输入纯英文时，实际方向是"英译汉"（否则引擎会把 fun 翻成 Fun）
    var effLang = (currentLang === 'zh2en' && looksEnglish(text)) ? 'en2zh' : currentLang;
    var flipped = effLang !== currentLang;

    resultEl.classList.remove('hidden');
    resultSrc.textContent = text;
    resultText.textContent = '翻译中…';
    resultDict.innerHTML = '';
    savedTip.classList.add('hidden');

    // 句子并行加速：整句/长短语不等词典分片下载，立刻发起引擎请求，
    // 分片加载和引擎请求并行，句子总耗时省 1~2 秒（单词不预发，走词典秒回）。
    var isEntryShaped = effLang === 'en2zh'
      ? /^[a-zA-Z][a-zA-Z'-]*$/.test(text.trim())
      : /^[\u4e00-\u9fff]{1,6}$/.test(text.trim());
    var enginePromise = null;
    if (!isEntryShaped && navigator.onLine !== false) {
      var lp0 = effLang === 'zh2en' ? 'zh-CN|en' : 'en|zh-CN';
      var api0 = getApiUrl();
      if (api0) enginePromise = translateSegments(api0, text, lp0);
    }

    // 公网首访只下载当前查询涉及的词典分片，而不是首屏下载全部 2.9MB。
    // 完整词典由 Service Worker 在后台缓存；下载完成后断网也可用。
    // 本地已带完整词典时保持同步返回；公网分片模式才需要等待加载。
    if (!dictLoader) {
      translateLoaded(text, mySeq, effLang, flipped, enginePromise);
      return;
    }
    var ready = dictLoader.prepare(text, effLang);
    // 慢网下某个分片可能长时间挂起：8 秒超时后直接走在线翻译链兜底，
    // 不把结果卡死在"翻译中…"（后台仍会继续下载分片，下一次查询受益）。
    var timedOut = false;
    var timeoutId = setTimeout(function () {
      timedOut = true;
      if (mySeq === reqSeq) {
        resultText.textContent = '词典加载较慢';
        resultDict.innerHTML = '<div style="color:#888;font-size:13px;">⚡ 离线词典分片加载较慢，正在请求在线翻译…</div>';
        translateOnlineOnly(text, mySeq, effLang, flipped);
      }
    }, 8000);
    Promise.resolve(ready).then(function () {
      clearTimeout(timeoutId);
      if (timedOut || mySeq !== reqSeq) return;
      translateLoaded(text, mySeq, effLang, flipped, enginePromise);
    }).catch(function () {
      clearTimeout(timeoutId);
      if (mySeq !== reqSeq) return;
      // 分片网络失败不能当成"词典未收录"，否则会显示误导性的逐词残句。
      resultText.textContent = '词典加载失败';
      resultDict.innerHTML = '<div style="color:#c8891a;font-size:13px;">' +
        '词典分片暂时无法下载，正在尝试在线翻译；联网后重查即可使用离线词典。</div>';
      translateOnlineOnly(text, mySeq, effLang, flipped);
    });
  }

  function translateOnlineOnly(text, mySeq, effLang, flipped) {
    var langpair = effLang === 'zh2en' ? 'zh-CN|en' : 'en|zh-CN';
    var api = getApiUrl();
    var chain = api ? translateSegments(api, text, langpair) : Promise.resolve(null);
    chain.then(function (r) {
      return r ? { text: r, source: '🏠 自建接口' } : onlineTranslate(text, langpair).then(function (x) {
        return x ? { text: x, source: '🌐 免费接口（MyMemory）' } : null;
      });
    }).then(function (best) {
      if (mySeq !== reqSeq) return;
      if (best) {
        resultText.textContent = best.text;
        resultDict.innerHTML = '<div style="color:#2ba84a;font-size:13px;">' + best.source + ' · 句子级翻译</div>';
        addToVocab(text, best.text, true, effLang);
        savedTip.classList.remove('hidden');
      } else {
        resultText.textContent = '暂无翻译';
        addToVocab(text, '', true, effLang, 'pending');
      }
    });
  }

  function translateLoaded(text, mySeq, effLang, flipped, enginePromise) {

    // 第一步：离线词典，立即出结果
    var res = translateAs(text, effLang);
    if (!res) {
      resultText.textContent = '请输入内容';
      return;
    }

    // 离线结果可靠吗？
    //   - 汉译英有汉字没收录 → 残句（如「备用」→「use」）不是译文
    //   - 汉译英/英译汉整句 → 逐词拼接词序必然错乱，不能当正式译文
    // 这些不能作为正式译文展示（否则用户会先看到一段错误内容再被覆盖），
    // 但**仍要记进生词本**（用户要求"搜过的都自动收录"），只是打标记。
    var trimmed = text.trim();
    var isDictEntry = effLang === 'en2zh'
      ? /^[a-z][a-z'-]*$/.test(trimmed.toLowerCase())
      : /^[\u4e00-\u9fff]{1,6}$/.test(trimmed);
    var wordByWord = effLang === 'zh2en' && !res.exact && (res.hits || 0) > 1;
    // 英译汉整句：非精确命中即逐词拼接，同样不算正式译文
    var sentenceLevel = !isDictEntry && !res.exact;
    var incomplete = !!res.missing || !res.text || wordByWord || sentenceLevel;

    if (incomplete) {
      resultText.textContent = '翻译中…';
      resultDict.innerHTML = '<div style="color:#888;font-size:13px;">⚡ ' +
        (sentenceLevel ? '正在翻译整句…'
          : wordByWord ? '离线词典仅能逐词直译，正在请求引擎…'
          : '离线词典未收录，正在请求引擎…') + '</div>';
      savedTip.classList.add('hidden');
      // 先以"待补译文"状态收录，保证搜索过的词一定进生词本；
      // 稍后引擎若返回好译文，下面的分支会把它升级为正式译文。
      addToVocab(text, '', true, effLang, 'pending');
    } else {
      var offlineText = res.text;
      resultText.innerHTML = renderRich(offlineText);
      resultDict.innerHTML = '<div style="color:#888;font-size:13px;">⚡ 离线词典（正在尝试更准确的翻译源…）</div>';
      addToVocab(text, offlineText, true, effLang);
      savedTip.classList.remove('hidden');
    }
    addHistory(text);

    // 单词/词条精确命中时，离线词典已给出完整多义，直接返回，不再请求引擎。
    // 避免"先显示完整释义、再被引擎覆盖成单义"的跳变，同时保留多义词的全部意思。
    // 短语和整句仍走引擎精翻。
    if (res.exact && !incomplete && isDictEntry) {
      resultDict.innerHTML = '<div style="color:#888;font-size:13px;">⚡ 离线词典' +
        (flipped ? '（检测到输入为英文，已按英→汉处理）' : '') + '</div>';
      return;
    }

    // 第二步：三级翻译链 自建接口 → 免费接口，成功则覆盖为更准确的句子翻译
    // enginePromise：句子在分片加载时已并行发起的引擎请求（省 1~2 秒）
    var langpair = effLang === 'zh2en' ? 'zh-CN|en' : 'en|zh-CN';
    var api = getApiUrl();

    var chain = enginePromise
      ? enginePromise.then(function (r) {
          return r ? { text: r, source: '🏠 自建接口' } : null;
        })
      : (api
          ? translateSegments(api, text, langpair).then(function (r) {
              return r ? { text: r, source: '🏠 自建接口' } : null;
            })
          : Promise.resolve(null));

    chain.then(function (hit) {
      if (hit) return hit;
      return onlineTranslate(text, langpair).then(function (r) {
        return r ? { text: r, source: '🌐 免费接口（MyMemory）' } : null;
      });
    }).then(function (best) {
      if (mySeq !== reqSeq) return; // 已有新的翻译请求，丢弃旧响应
      if (best) {
        resultText.textContent = best.text;
        resultDict.innerHTML = '<div style="color:#2ba84a;font-size:13px;">' +
          best.source + ' · 句子级翻译' +
          (flipped ? '（检测到输入为英文，已按英→汉处理）' : '') + '</div>';
        // 这里必须传 countIt=false：本次查询在第一步（离线词典阶段）已经计过数了。
        // 原来传的是 incomplete，导致"整句"这类需要引擎的输入被计两次
        //（先以 pending 收录 +1，引擎返回后又 +1），用户查一次却显示"查询 2 次"。
        addToVocab(text, best.text, false, effLang); // 覆盖待补/直译状态为正式译文
        savedTip.classList.remove('hidden');
      } else if (incomplete) {
        if (res.text && !res.missing) {
          // 词典逐字直译：词序靠不住，但词义有用 → 标成"逐词直译参考"而非译文
          resultText.textContent = res.text;
          resultDict.innerHTML = '<div style="color:#c8891a;font-size:13px;">' +
            '⚡ 离线逐词直译（词序可能不准，仅供参考）。<br>' +
            '在线翻译暂时不可用，联网后重查可得到准确译文。</div>';
          addToVocab(text, res.text, false, effLang, 'literal'); // 收录但标注为参考
          savedTip.classList.add('hidden');
        } else {
          // 残句/无结果绝不能当译文，如实告知；但仍然收录进生词本（用户要求搜过的都记录）
          resultText.textContent = '暂无翻译';
          resultDict.innerHTML = '<div style="color:#e05252;font-size:13px;">' +
            '离线词典未收录，在线翻译也没能返回结果。<br>' +
            '请检查网络后重试，或换个说法再查一次。<br>' +
            '<span style="color:#888;">该词已记入生词本，联网后重查即可补上译文。</span></div>';
          addToVocab(text, '', false, effLang, 'pending');
          savedTip.classList.add('hidden');
        }
      } else {
        resultDict.innerHTML = '<div style="color:#888;font-size:13px;">⚡ 离线词典翻译（' +
          (api ? '自建/免费接口' : '免费接口') + '均不可用时的兜底结果）</div>';
      }
    });
  }

  // 生词本去重键：必须带语言方向。
  // 只用 src 做键时，先查英译汉 fun、再查汉译英 fun 会被当成同一个词，
  // 后者只更新不新增（角标不变、看不到新条目），用户会以为"没添加成功"。
  function vocabKey(src, lang) {
    return lang + '|' + String(src == null ? '' : src).toLowerCase();
  }

  // ========== 生词本账号同步（登录后跨设备自动合并） ==========
  function syncToken() {
    try { return localStorage.getItem(LS_TOKEN) || ''; } catch (e) { return ''; }
  }
  function setSyncUser(name, token) {
    try {
      if (name && token) {
        localStorage.setItem(LS_USER, name);
        localStorage.setItem(LS_TOKEN, token);
      } else {
        localStorage.removeItem(LS_USER);
        localStorage.removeItem(LS_TOKEN);
      }
    } catch (e) {}
    renderSyncBox();
  }
  // 未登录时登录框默认折叠，翻译页首屏留给翻译本身；
  // 用户点一下标题才展开（登录是一次性动作，不该长期占用首屏）。
  var syncExpanded = false;
  function renderSyncBox() {
    var login = $('sync-login'), info = $('sync-info'), hint = $('sync-hint'), toggle = $('sync-toggle');
    if (!login || !info) return;
    var name = '';
    try { name = localStorage.getItem(LS_USER) || ''; } catch (e) {}
    if (name && syncToken()) {
      login.classList.add('hidden');
      info.classList.remove('hidden');
      if (hint) hint.classList.add('hidden');
      if (toggle) toggle.classList.add('hidden');
      $('sync-user-label').textContent = '已登录：' + name;
    } else {
      info.classList.add('hidden');
      if (syncExpanded) {
        login.classList.remove('hidden');
        if (hint) hint.classList.remove('hidden');
        if (toggle) toggle.classList.add('hidden');
      } else {
        login.classList.add('hidden');
        if (hint) hint.classList.add('hidden');
        if (toggle) toggle.classList.remove('hidden');
      }
    }
  }
  function syncBaseUrl() {
    // VPS 线上版同源；GitHub Pages 备份入口跨域直连
    return onlineHost() === 'vps' ? (location.origin + '/transword-sync') : SYNC_BASE;
  }
  function syncApi(path, method, body, withAuth) {
    var opts = { method: method || 'GET', headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var token = syncToken();
    if (withAuth !== false && token) opts.headers['Authorization'] = 'Bearer ' + token;
    return fetch(syncBaseUrl() + path, opts).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) {
          var err = new Error((j && j.error) || ('http-' + r.status));
          err.status = r.status;
          throw err;
        }
        return j;
      });
    });
  }
  function syncErrText(e, action) {
    var map = {
      'bad-credentials': '用户名或密码错误',
      'username-taken': '这个用户名已被注册',
      'invalid-username': '用户名需 4-20 位，字母开头，可含数字下划线',
      'invalid-password': '密码需 8-20 位，且同时包含字母和数字',
      'too-many-requests': '尝试太频繁，请一分钟后再试'
    };
    return map[e && e.message] || (action + '失败，请稍后再试');
  }
  function vocabMerge(a, b) {
    var map = {};
    (sanitizeVocab(a).concat(sanitizeVocab(b))).forEach(function (x) {
      var k = vocabKey(x.src, x.lang), old = map[k];
      if (!old) { map[k] = x; return; }
      // ts 更新的一方胜出（deleted 作为版本属性随 ts 传播）
      if ((x.ts || 0) > (old.ts || 0)) {
        // 复习成绩是累计值：换主前先把两边的最大值带过去，避免同步丢进度
        x.right = Math.max(x.right || 0, old.right || 0);
        x.wrong = Math.max(x.wrong || 0, old.wrong || 0);
        map[k] = x;
        return;
      }
      // old 更新或相同：保留 old，但合并字段（删除标记传播 + 译文提升）
      if (x.deleted) old.deleted = true;
      if (!old.deleted) {
        if ((x.dst && (!old.dst || x.flag === '' || old.flag === 'pending')) ||
            (x.flag === '' && old.flag !== '')) old.dst = x.dst;
        if (x.flag === '' || (old.flag !== '' && x.flag !== 'pending')) old.flag = x.flag;
      }
      old.count = Math.max(old.count || 1, x.count || 1);
      old.right = Math.max(old.right || 0, x.right || 0);
      old.wrong = Math.max(old.wrong || 0, x.wrong || 0);
    });
    return Object.keys(map).map(function (k) { return map[k]; })
      .sort(function (x, y) { return (y.ts || 0) - (x.ts || 0); });
  }
  function isOnlinePage() {
    return onlineHost() === 'vps' || onlineHost() === 'github';
  }
  function syncSetStatus(text, kind) {
    var el = $('sync-status');
    if (!el) return;
    el.textContent = text;
    el.className = 'sync-status' + (kind ? ' ' + kind : '');
    el.classList.remove('hidden');
  }
  function syncVocab(reason) {
    if (!isOnlinePage() || syncBusy || !navigator.onLine) return;
    if (!syncToken()) return; // 未登录不请求远程同步
    syncBusy = true;
    syncSetStatus('生词本同步中…', 'loading');
    syncApi('/vocab').then(function (remote) {
      var merged = vocabMerge(vocab, (remote && remote.vocab) || []);
      vocab = merged; save(LS_VOCAB, vocab); renderVocab();
      return syncApi('/vocab', 'PUT', { vocab: merged });
    }).then(function () {
      var name = '';
      try { name = localStorage.getItem(LS_USER) || ''; } catch (e) {}
      syncSetStatus('✓ 生词本已同步' + (name ? '（' + name + '）' : ''), 'ready');
    }).catch(function (e) {
      if (e && e.status === 401) {
        setSyncUser(null, null);
        syncSetStatus('登录已过期，请重新登录', 'warn');
      } else {
        syncSetStatus('生词本同步稍后自动重试', 'warn');
      }
    }).then(function () { syncBusy = false; });
  }
  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { syncVocab('change'); }, 1200);
  }

  // 断网期间本地改了生词本，联网后自动补同步（用户要求"联网自动更新内容"）
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('online', function () {
      if (isOnlinePage() && syncToken()) syncVocab('online');
    });
  }

  function addToVocab(src, dst, countIt, lang, flag) {
    lang = lang || currentLang;
    dst = String(dst == null ? '' : dst);
    flag = (flag === 'literal' || flag === 'pending') ? flag : '';
    // 生词本搜索框里可能残留着过滤词，那样刚搜的词会被过滤掉、看着像"没添加成功"。
    // 既然用户刚刚主动查了这个词，就让它一定能被看到：清掉残留的过滤条件。
    var searchEl = $('vocab-search');
    if (searchEl && (searchEl.value || '').trim()) searchEl.value = '';
    var key = vocabKey(src, lang);
    for (var i = 0; i < vocab.length; i++) {
      if (vocabKey(vocab[i].src, vocab[i].lang || 'en2zh') === key) {
        // 再次查询同一个词：更新译文并把该条移到最前面。
        // 原来只更新不移动，被重查的词仍埋在列表底部，用户在顶部看不到，
        // 会以为"刚刚搜索的单词没有添加进生词本"。
        var item = vocab[i];
        var old = String(item.dst == null ? '' : item.dst);
        // 好译文不能被空译文或更差的结果覆盖
        var prevRank = item.flag === 'pending' ? 0 : (item.flag === 'literal' ? 1 : 2);
        var newRank = flag === 'pending' ? 0 : (flag === 'literal' ? 1 : 2);
        if (dst && newRank >= prevRank) { item.dst = dst; item.flag = flag; }
        else if (!old && dst) { item.dst = dst; item.flag = flag; }
        item.ts = Date.now();
        item.lang = lang;
        item.deleted = false;  // 重新查询复活（清除之前的删除标记）
        if (countIt !== false) item.count = (item.count || 1) + 1;
        vocab.splice(i, 1);
        vocab.unshift(item);
        save(LS_VOCAB, vocab);
        renderVocab();
        scheduleSync();
        return;
      }
    }
    vocab.unshift({ src: src, dst: dst, lang: lang, ts: Date.now(), count: 1, flag: flag });
    save(LS_VOCAB, vocab);
    renderVocab();
    scheduleSync();
  }

  // 生词本里的译文：**保留词性前缀**（n./vt./vi.），只去掉音标。
  // 全去掉会把多词性词的义项混成一串（"学习,研究…；学习,读书…"），
  // 用户看不出哪组是哪个词性，反而比翻译页难读。
  function vocabDstHtml(dst) {
    var raw = String(dst == null ? '' : dst);
    var rich = parseRichEntry(raw);
    if (!rich.parts.length) return escapeHtml(raw);
    return rich.parts.map(function (p) {
      var m = String(p).match(/^([a-z]{1,5}\.)\s*(.*)$/);
      if (m) {
        return '<span style="color:var(--primary);font-weight:600;font-size:12px;margin-right:4px;">' +
          escapeHtml(m[1]) + '</span>' + escapeHtml(m[2]);
      }
      return escapeHtml(p);
    }).join('；');
  }

  function renderVocab() {
    var list = $('vocab-list');
    var q = ($('vocab-search').value || '').trim().toLowerCase();
    list.innerHTML = '';
    var shown = 0;

    vocab.forEach(function (item, idx) {
      // 跳过已删除（tombstone）条目：它们只用于同步传播删除，不显示
      if (item.deleted) return;
      // 防御式取值：万一还有漏网的脏数据，也不能让整页渲染崩掉
      var src = String(item.src == null ? '' : item.src);
      var dst = String(item.dst == null ? '' : item.dst);
      if (q && src.toLowerCase().indexOf(q) < 0 && dst.toLowerCase().indexOf(q) < 0) return;
      shown++;
      var li = document.createElement('li');
      var left = document.createElement('div');
      var d = new Date(item.ts);
      var langLabel = item.lang === 'zh2en' ? '汉→英' : '英→汉';
      // 不可靠结果如实标注，避免和正式译文混在一起
      var dstHtml;
      if (item.flag === 'pending') {
        dstHtml = '<span style="color:#e05252;">（暂未查到译文，引擎可用后重查即可补上）</span>';
      } else if (item.flag === 'literal') {
        dstHtml = escapeHtml(vocabDstText(dst)) + ' <span style="color:#c8891a;font-size:12px;">［逐词直译·仅供参考］</span>';
      } else {
        dstHtml = vocabDstHtml(dst);
      }
      left.innerHTML =
        '<div class="en">' + escapeHtml(src) + ' <span style="color:#888;font-size:12px;">[' + langLabel + ']</span></div>' +
        '<div class="zh">' + dstHtml + '</div>' +
        '<div class="meta">' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' · 查询 ' + (item.count || 1) + ' 次' +
        (item.right || item.wrong
          ? ' · 复习 <span style="color:#2ba84a;">✓' + (item.right || 0) + '</span> <span style="color:#e05252;">✗' + (item.wrong || 0) + '</span>'
          : '') + '</div>';
      // 点词条回翻译页重查（看音标、听发音、看完整词性分行）
      left.style.cursor = 'pointer';
      left.onclick = function () {
        switchTab('translate');
        setLang(item.lang === 'zh2en' ? 'zh2en' : 'en2zh');
        srcEl.value = src;          // setLang 会清空输入框，必须在它之后赋值
        doTranslate();
      };

      var ops = document.createElement('div');
      ops.className = 'ops';
      var speakBtn = document.createElement('button');
      speakBtn.textContent = '🔊';
      speakBtn.onclick = function () { 
        var textToSpeak = item.lang === 'zh2en' ? dst : src;
        speak(textToSpeak, item.lang === 'zh2en' ? 'en-US' : 'zh-CN');
      };
      var delBtn = document.createElement('button');
      delBtn.textContent = '删除';
      delBtn.className = 'danger';
      delBtn.onclick = function () {
        // 标记删除（tombstone）而非真正移除，让"删除"能通过同步传播到其他设备
        item.deleted = true;
        item.ts = Date.now();
        save(LS_VOCAB, vocab);
        renderVocab();
        scheduleSync();
      };
      ops.appendChild(speakBtn);
      ops.appendChild(delBtn);

      li.appendChild(left);
      li.appendChild(ops);
      list.appendChild(li);
    });

    // 空状态要区分两种情况：
    //   生词本真的为空 vs 只是被搜索框过滤掉了
    // 原来一律显示"生词本还是空的，去翻译点什么吧～"，
    // 搜索框里残留过滤词时，刚搜的词明明已入库却看到"还是空的"，用户会以为没添加成功。
    var activeCount = vocab.filter(function (v) { return !v.deleted; }).length;
    var emptyEl = $('vocab-empty');
    if (shown) {
      emptyEl.style.display = 'none';
    } else if (q && activeCount) {
      emptyEl.textContent = '生词本里有 ' + activeCount + ' 个词，但没有匹配「' + q + '」的（清空上方搜索框可看全部）';
      emptyEl.style.display = 'block';
    } else {
      emptyEl.textContent = '生词本还是空的，去翻译点什么吧～';
      emptyEl.style.display = 'block';
    }
    $('vocab-count').textContent = activeCount;
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  // ========== 复习模式（记忆卡片） ==========
  // 从生词本抽 20 个词自测：先看原文回忆译文，再自评「记住了/没记住」。
  // 生疏词（wrong 多）优先出现；成绩累积在条目上，跨设备同步。
  var reviewQueue = [], reviewIndex = 0, reviewStats = { right: 0, wrong: 0 };

  function reviewPool() {
    return vocab.filter(function (v) {
      return !v.deleted && v.dst && v.flag !== 'pending';
    });
  }

  function startReview() {
    var pool = reviewPool();
    if (!pool.length) {
      alert('生词本里还没有可复习的词（暂未查到译文的词不能复习）');
      return;
    }
    // 生疏度 = 没记住次数 - 记住次数，越高越先复习；同分随机打散
    pool.sort(function (a, b) {
      var wa = (a.wrong || 0) - (a.right || 0);
      var wb = (b.wrong || 0) - (b.right || 0);
      if (wb !== wa) return wb - wa;
      return Math.random() - 0.5;
    });
    reviewQueue = pool.slice(0, 20);
    reviewIndex = 0;
    reviewStats = { right: 0, wrong: 0 };
    $('review-panel').classList.remove('hidden');
    $('vocab-list').classList.add('hidden');
    $('vocab-empty').style.display = 'none';
    // 复习时工具栏（搜索/导出/清空）没有意义，收起来让卡片占满
    if ($('vocab-toolbar')) $('vocab-toolbar').classList.add('hidden');
    showReviewCard();
  }

  function showReviewCard() {
    if (reviewIndex >= reviewQueue.length) { finishReview(); return; }
    var item = reviewQueue[reviewIndex];
    $('review-card').classList.remove('hidden');
    $('review-actions').classList.remove('hidden');
    $('review-done').classList.add('hidden');
    $('review-progress').textContent = (reviewIndex + 1) + ' / ' + reviewQueue.length;
    $('review-question').textContent = String(item.src || '');
    $('review-answer').textContent = vocabDstText(item.dst || '');
    $('review-answer').classList.add('hidden');
    $('btn-review-show').classList.remove('hidden');
    $('btn-review-right').classList.add('hidden');
    $('btn-review-wrong').classList.add('hidden');
  }

  function markReview(ok) {
    var item = reviewQueue[reviewIndex];
    if (item) {
      if (ok) item.right = (item.right || 0) + 1;
      else item.wrong = (item.wrong || 0) + 1;
      if (ok) reviewStats.right++; else reviewStats.wrong++;
      save(LS_VOCAB, vocab);
      scheduleSync();   // 复习成绩也跨设备同步
    }
    reviewIndex++;
    showReviewCard();
  }

  function finishReview() {
    $('review-card').classList.add('hidden');
    $('review-actions').classList.add('hidden');
    $('review-done').classList.remove('hidden');
    $('review-progress').textContent = '完成';
    $('review-done').innerHTML = '本轮复习完成！<br>记住 <b>' + reviewStats.right +
      '</b> 个，没记住 <b>' + reviewStats.wrong + '</b> 个' +
      (reviewStats.wrong ? '<br><span style="color:#c8891a;font-size:13px;">没记住的词下次会优先出现</span>' : '');
  }

  function exitReview() {
    $('review-panel').classList.add('hidden');
    $('vocab-list').classList.remove('hidden');
    if ($('vocab-toolbar')) $('vocab-toolbar').classList.remove('hidden');
    renderVocab();
  }

  function addHistory(text) {
    var key = text.toLowerCase();
    history = history.filter(function (h) { return h.toLowerCase() !== key; });
    history.unshift(text);
    if (history.length > 12) history.length = 12;
    save(LS_HISTORY, history);
    renderHistory();
  }

  function renderHistory() {
    var box = $('history-block'), list = $('history-list');
    if (!history.length) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    list.innerHTML = '';
    history.forEach(function (h) {
      var b = document.createElement('button');
      b.className = 'chip';
      b.textContent = h.length > 30 ? h.slice(0, 30) + '…' : h;
      b.onclick = function () { srcEl.value = h; doTranslate(); };
      list.appendChild(b);
    });
  }

  function speak(text, lang) {
    if (!('speechSynthesis' in window)) return;
    var u = new SpeechSynthesisUtterance(text);
    u.lang = lang || (currentLang === 'zh2en' ? 'en-US' : 'zh-CN');
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // 词典词条富渲染：音标行 + 每个词性一行（对照有道/百度词典的展示方式）
  function renderRich(entry) {
    var rich = parseRichEntry(entry);
    if (!rich.ph && rich.parts.length === 1) return escapeHtml(rich.parts[0]);
    var html = '';
    if (rich.ph) html += '<div class="phonetic">/' + escapeHtml(rich.ph) + '/</div>';
    rich.parts.forEach(function (p) {
      var m = p.match(/^([a-z]{1,5}\.)\s*(.*)$/);
      if (m) html += '<div class="sense"><span class="pos">' + escapeHtml(m[1]) + '</span>' + escapeHtml(m[2]) + '</div>';
      else html += '<div class="sense">' + escapeHtml(p) + '</div>';
    });
    return html;
  }
  // 生词本/导出用的纯文本形式：去音标、去词性标签，分号连接
  function vocabDstText(dst) {
    var rich = parseRichEntry(dst);
    return rich.parts.map(stripPos).join('；');
  }

  // ========== 事件 ==========
  $('btn-go').onclick = doTranslate;
  $('btn-clear').onclick = function () { srcEl.value = ''; resultEl.classList.add('hidden'); srcEl.focus(); };
  $('btn-copy').onclick = function () {
    // 对照成熟翻译站：一键复制译文
    var text = resultText.textContent || '';
    if (!text || text === '翻译中…') return;
    var btn = $('btn-copy');
    var old = btn.textContent;
    var done = function (ok) {
      btn.textContent = ok ? '✓' : '✗';
      btn.title = ok ? '已复制' : '复制失败，请长按选择';
      setTimeout(function () { btn.textContent = old; btn.title = '复制译文'; }, 1200);
    };
    // execCommand 回退：非 HTTPS、权限被拒、部分 WebView 里 clipboard API 会失败，
    // 原来 catch 里什么都不做 → 用户点了按钮毫无反应，以为坏了。
    var fallback = function () {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.setAttribute('readonly', '');
      document.body.appendChild(ta);
      ta.select();
      try { ta.setSelectionRange(0, ta.value.length); } catch (e) {}
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      done(ok);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }).catch(fallback);
    } else {
      fallback();
    }
  };
  $('btn-speak').onclick = function () {
    var textToSpeak = currentLang === 'zh2en' ? resultText.textContent : lastQuery;
    speak(textToSpeak, currentLang === 'zh2en' ? 'en-US' : 'zh-CN');
  };
  srcEl.addEventListener('keydown', function (e) {
    var box = $('suggest-box');
    var suggestOpen = box && !box.classList.contains('hidden') && suggestItems.length > 0;
    // 联想面板打开时：↑↓ 选择、Enter 确认选中项、Esc 关闭
    if (suggestOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        highlightSuggest(Math.min(suggestIndex + 1, suggestItems.length - 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        highlightSuggest(Math.max(suggestIndex - 1, -1));
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideSuggest();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        // 有选中项→用选中词；没选中→用当前输入的词
        pickSuggest(suggestIndex >= 0 ? suggestItems[suggestIndex] : srcEl.value.trim());
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doTranslate(); }
  });

  // 输入停顿自动翻译（对照成熟翻译站：免点按钮）。
  // 空输入不触发；打字中途的每次变更重置计时，800ms 停顿才查。
  var autoTranslateTimer = null;
  // 输入联想：英文模式下边打边提示候选单词（点击直接查）
  var suggestTimer = null;
  var suggestItems = [], suggestIndex = -1;
  function hideSuggest() {
    var box = $('suggest-box');
    if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
    suggestItems = []; suggestIndex = -1;
  }
  function highlightSuggest(idx) {
    var box = $('suggest-box');
    if (!box) return;
    var els = box.querySelectorAll('.suggest-item');
    for (var i = 0; i < els.length; i++) {
      els[i].classList.toggle('active', i === idx);
    }
    suggestIndex = idx;
    if (idx >= 0 && els[idx] && els[idx].scrollIntoView) {
      try { els[idx].scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
  }
  function pickSuggest(word) {
    srcEl.value = word;
    hideSuggest();
    doTranslate();
  }
  function renderSuggest() {
    var box = $('suggest-box');
    if (!box) return;
    var q = (srcEl.value || '').trim().toLowerCase();
    // 只在英译汉、且输入是纯英文前缀时提示（句子不联想）
    if (currentLang !== 'en2zh' || !q || !/^[a-z][a-z'-]*$/.test(q) || q.length < 1) {
      hideSuggest(); return;
    }
    var hits = [];
    for (var k in DICT) {
      if (k.length > q.length && k.lastIndexOf(q, 0) === 0) {
        hits.push(k);
        if (hits.length >= 80) break;
      }
    }
    if (!hits.length) { hideSuggest(); return; }
    // 短的优先（study 比 studious 更常用）
    hits.sort(function (a, b) { return a.length - b.length; });
    hits = hits.slice(0, 8);
    box.innerHTML = '';
    suggestItems = hits;
    suggestIndex = -1;
    hits.forEach(function (w, idx) {
      var d = document.createElement('div');
      d.className = 'suggest-item';
      var rich = parseRichEntry(DICT[w]);
      var gloss = stripPos(rich.parts[0] || '').split(/[，,；;]/)[0];
      d.innerHTML = '<span class="w">' + escapeHtml(w) + '</span>' +
                    '<span class="t">' + escapeHtml(gloss) + '</span>';
      d.onclick = function () { pickSuggest(w); };
      box.appendChild(d);
    });
    box.classList.remove('hidden');
  }

  // 中文输入法（IME）组字处理：
  // 拼音组字过程中会连续触发 input，此时输入框里的内容是拼音/半截汉字，
  // 若照常触发联想和自动翻译，会去查 "zhi"、"知" 这类无意义内容，既浪费请求又闪结果。
  // 判定优先用 input 事件自带的 e.isComposing（浏览器保证准确），
  // 再辅以 composition 事件维护的 composing 标志（个别输入法只发其中之一）。
  var composing = false;
  function handleSrcInput(e) {
    clearTimeout(autoTranslateTimer);
    clearTimeout(suggestTimer);
    // 组字中：什么都不做（e.isComposing 比自定义标志更可靠）
    if ((e && e.isComposing) || composing) return;
    var val = srcEl.value.trim();
    if (!val) { hideSuggest(); return; }
    // 联想稍快（200ms）出结果；自动翻译在有联想时延后，给用户点选时间
    suggestTimer = setTimeout(renderSuggest, 200);
    autoTranslateTimer = setTimeout(function () {
      if (!$('page-translate').classList.contains('active') || srcEl.value.trim() !== val) return;
      var box = $('suggest-box');
      var suggestOpen = box && !box.classList.contains('hidden');
      // 输入是不完整前缀（联想开着、且这个词本身不在词典）→ 等用户点选，别抢着查半截词
      var completeWord = DICT[val.toLowerCase()] || /^[\u4e00-\u9fff]/.test(val);
      if (suggestOpen && !completeWord) return;
      hideSuggest();
      doTranslate();
    }, 800);
  }
  srcEl.addEventListener('input', handleSrcInput);
  srcEl.addEventListener('compositionstart', function () {
    composing = true;
    clearTimeout(autoTranslateTimer);
    clearTimeout(suggestTimer);
    hideSuggest();
  });
  srcEl.addEventListener('compositionend', function () {
    composing = false;
    handleSrcInput();                   // 组字完成，按最终文本处理一次
  });
  // 失焦时重置组字标志并收起联想（防止个别输入法不发 compositionend 导致标志卡死）
  srcEl.addEventListener('blur', function () {
    composing = false;
    setTimeout(hideSuggest, 150);
  });

  // 用户主动点语言按钮 → 聚焦输入框，方便直接打字
  $('lang-en2zh').onclick = function () { setLang('en2zh', true); };
  $('lang-zh2en').onclick = function () { setLang('zh2en', true); };

  // ========== 复习模式按钮 ==========
  $('btn-review').onclick = startReview;
  $('btn-review-exit').onclick = exitReview;
  $('btn-review-show').onclick = function () {
    $('review-answer').classList.remove('hidden');
    $('btn-review-show').classList.add('hidden');
    $('btn-review-right').classList.remove('hidden');
    $('btn-review-wrong').classList.remove('hidden');
  };
  $('btn-review-right').onclick = function () { markReview(true); };
  $('btn-review-wrong').onclick = function () { markReview(false); };

  $('tab-translate').onclick = function () { switchTab('translate'); };
  $('tab-vocab').onclick = function () { switchTab('vocab'); };
  function switchTab(name) {
    $('tab-translate').classList.toggle('active', name === 'translate');
    $('tab-vocab').classList.toggle('active', name === 'vocab');
    $('page-translate').classList.toggle('active', name === 'translate');
    $('page-vocab').classList.toggle('active', name === 'vocab');
    if (name === 'vocab') {
      exitReview();   // 进入生词本时退出复习模式，显示列表
    } else {
      hideSuggest();
    }
  }

  $('vocab-search').addEventListener('input', renderVocab);

  $('btn-clear-vocab').onclick = function () {
    var active = vocab.filter(function (v) { return !v.deleted; });
    if (!active.length) return;
    if (confirm('确定清空整个生词本吗？此操作不可恢复。')) {
      // 全部标记删除（tombstone），让"清空"能同步到其他设备
      var now = Date.now();
      vocab.forEach(function (v) { v.deleted = true; v.ts = now; });
      save(LS_VOCAB, vocab);
      renderVocab();
      scheduleSync();
    }
  };

  $('btn-export').onclick = function () {
    var active = vocab.filter(function (v) { return !v.deleted; });
    if (!active.length) { alert('生词本为空'); return; }
    var lines = ['原文\t译文\t方向\t查询次数\t复习(对)\t复习(错)\t时间\t备注'];
    active.forEach(function (v) {
      var dir = v.lang === 'zh2en' ? '汉→英' : '英→汉';
      var dst = vocabDstText(v.dst).replace(/[\t\r\n]+/g, ' ');
      // 备注列如实反映可靠性，避免导出的表格里把"逐词直译"当成准确译文
      var note = v.flag === 'pending' ? '暂未查到译文'
               : (v.flag === 'literal' ? '逐词直译·仅供参考' : '');
      lines.push([String(v.src).replace(/\t/g, ' '), dst, dir, v.count || 1,
        v.right || 0, v.wrong || 0,
        new Date(v.ts).toLocaleString(), note].join('\t'));
    });
    var blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '生词本.txt';
    a.click();
    URL.revokeObjectURL(a.href);
  };

  function validateUsername(u) {
    if (!u) return '请输入用户名';
    if (!/^[A-Za-z][A-Za-z0-9_]{3,19}$/.test(u)) return '用户名需 4-20 位，字母开头，可含数字下划线';
    return '';
  }
  function validatePassword(p) {
    if (!p) return '请输入密码';
    if (p.length < 8 || p.length > 20) return '密码需 8-20 位';
    if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) return '密码需同时包含字母和数字';
    return '';
  }
  function showFieldErr(inputId, errId, msg) {
    var input = $(inputId), err = $(errId);
    if (input) input.classList.toggle('invalid', !!msg);
    if (err) err.textContent = msg || '';
  }
  function clearSyncErrors() {
    showFieldErr('sync-user', 'sync-user-err', '');
    showFieldErr('sync-pass', 'sync-pass-err', '');
  }
  function doLogin(username, password) {
    syncApi('/login', 'POST', { username: username, password: password }, false)
      .then(function (j) {
        setSyncUser(j.username, j.token);
        $('sync-pass').value = '';
        clearSyncErrors();
        syncVocab('login');
      })
      .catch(function (e) {
        if (e && e.message === 'bad-credentials') {
          showFieldErr('sync-pass', 'sync-pass-err', '用户名或密码错误');
        } else {
          showFieldErr('sync-user', 'sync-user-err', syncErrText(e, '登录'));
        }
      });
  }
  function doRegister(username, password) {
    syncApi('/register', 'POST', { username: username, password: password }, false)
      .then(function (j) {
        setSyncUser(j.username, j.token);
        $('sync-pass').value = '';
        clearSyncErrors();
        syncVocab('register');
      })
      .catch(function (e) {
        if (e && e.message === 'username-taken') {
          showFieldErr('sync-user', 'sync-user-err', '这个用户名已被注册');
        } else if (e && e.message === 'invalid-username') {
          showFieldErr('sync-user', 'sync-user-err', '用户名需 4-20 位，字母开头，可含数字下划线');
        } else if (e && e.message === 'invalid-password') {
          showFieldErr('sync-pass', 'sync-pass-err', '密码需 8-20 位，且同时包含字母和数字');
        } else {
          showFieldErr('sync-user', 'sync-user-err', syncErrText(e, '注册'));
        }
      });
  }
  function submitSync(action) {
    var u = ($('sync-user').value || '').trim();
    var p = $('sync-pass').value || '';
    var ue = validateUsername(u), pe = validatePassword(p);
    showFieldErr('sync-user', 'sync-user-err', ue);
    showFieldErr('sync-pass', 'sync-pass-err', pe);
    if (ue || pe) return;
    if (action === 'login') doLogin(u, p); else doRegister(u, p);
  }

  $('btn-sync-login').onclick = function () { submitSync('login'); };
  $('btn-sync-register').onclick = function () { submitSync('register'); };
  // 点标题展开登录框，展开后把光标放到用户名，省一次点击
  if ($('sync-toggle')) {
    $('sync-toggle').onclick = function () {
      syncExpanded = true;
      renderSyncBox();
      if ($('sync-user')) $('sync-user').focus();
    };
  }
  $('btn-sync-logout').onclick = function () {
    // 先通知服务器废弃令牌，再本地清除；即使服务器调用失败也照常退出。
    syncApi('/logout', 'POST').catch(function () {}).then(function () {
      setSyncUser(null, null);
      syncSetStatus('已退出登录，生词本保存在本机', 'warn');
    });
  };

  // 实时校验：输入时即时提示/清除错误
  $('sync-user').addEventListener('input', function () {
    var u = ($('sync-user').value || '').trim();
    showFieldErr('sync-user', 'sync-user-err', u ? validateUsername(u) : '');
  });
  $('sync-pass').addEventListener('input', function () {
    var p = $('sync-pass').value || '';
    showFieldErr('sync-pass', 'sync-pass-err', p ? validatePassword(p) : '');
  });
  // 密码框按回车直接登录
  $('sync-pass').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); submitSync('login'); }
  });
  // 密码可见切换
  $('btn-toggle-pass').onclick = function () {
    var inp = $('sync-pass');
    inp.type = (inp.type === 'password') ? 'text' : 'password';
  };

  // ========== 意见反馈（真人测试阶段收集真实意见） ==========
  var fbRating = 0;
  function renderStars() {
    var box = $('fb-stars');
    if (!box) return;
    var spans = box.getElementsByTagName('span');
    for (var i = 0; i < spans.length; i++) {
      spans[i].className = (i < fbRating) ? 'on' : '';
    }
  }
  function openFeedback() {
    fbRating = 0;
    renderStars();
    if ($('fb-text')) $('fb-text').value = '';
    if ($('fb-contact')) $('fb-contact').value = '';
    if ($('fb-err')) $('fb-err').textContent = '';
    $('feedback-mask').classList.remove('hidden');
  }
  function closeFeedback() {
    if ($('feedback-mask')) $('feedback-mask').classList.add('hidden');
  }
  function submitFeedback() {
    var text = ($('fb-text').value || '').trim();
    if (!fbRating && !text) {
      $('fb-err').textContent = '写两句，或点个星星吧～';
      return;
    }
    if (navigator.onLine === false) {
      $('fb-err').textContent = '当前离线，联网后再提交';
      return;
    }
    var btn = $('btn-fb-send');
    btn.disabled = true;
    btn.textContent = '提交中…';
    $('fb-err').textContent = '';
    fetch(syncBaseUrl() + '/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rating: fbRating,
        text: text,
        contact: ($('fb-contact').value || '').trim()
      })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) {
        // 不用 alert：它会阻塞页面（无头浏览器直接卡死），手机上也突兀。
        // 改成弹层内提示 + 自动关闭。
        var card = $('feedback-mask');
        $('fb-err').textContent = '';
        $('fb-text').value = '';
        $('fb-contact').value = '';
        fbRating = 0;
        renderStars();
        var titleEl = card.querySelector('.feedback-title');
        var subEl = card.querySelector('.feedback-sub');
        if (titleEl) titleEl.textContent = '🙏 谢谢，已收到！';
        if (subEl) subEl.textContent = '你的意见会用来改进这个工具。';
        setTimeout(function () {
          closeFeedback();
          if (titleEl) titleEl.textContent = '你的意见很重要';
          if (subEl) subEl.textContent = '用起来哪里不顺手？希望加什么？随便说说都行。';
        }, 1600);
      } else {
        $('fb-err').textContent = '提交失败，请稍后再试';
      }
    }).catch(function () {
      $('fb-err').textContent = '网络异常，请稍后再试';
    }).then(function () {
      btn.disabled = false;
      btn.textContent = '提交';
    });
  }
  if ($('btn-feedback')) {
    $('btn-feedback').onclick = openFeedback;
    $('btn-fb-cancel').onclick = closeFeedback;
    $('btn-fb-send').onclick = submitFeedback;
    $('feedback-mask').onclick = function (e) {
      if (e.target === $('feedback-mask')) closeFeedback();   // 点遮罩关闭
    };
    $('fb-stars').onclick = function (e) {
      var v = e.target && e.target.getAttribute ? e.target.getAttribute('data-v') : null;
      if (v) { fbRating = parseInt(v, 10); renderStars(); }
    };
  }

  renderSyncBox();
  // 打开页面时若已登录：校验令牌有效后拉取远端生词本；无效则清除登录态。
  if (isOnlinePage()) {
    if (syncToken()) {
      syncApi('/whoami').then(function (j) {
        if (j && j.username) { setSyncUser(j.username, syncToken()); syncVocab('boot'); }
      }).catch(function (e) {
        if (e && e.status === 401) setSyncUser(null, null);
      });
    }
  }

  // ========== PWA ==========
  var offlineStatusEl = $('offline-status');
  function setOfflineStatus(text, kind) {
    if (!offlineStatusEl) return;
    offlineStatusEl.textContent = text;
    offlineStatusEl.className = 'offline-status' + (kind ? ' ' + kind : '');
    offlineStatusEl.classList.remove('hidden');
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      // 申请持久存储：告诉 iOS/浏览器"这是用户明确要用的应用数据，别随便清"。
      // 主屏 PWA 上被拒也没关系，被清除的概率也会降低。
      try {
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
      } catch (e) {}
      // 打开即让 SW 补装词典（自愈）：install 装到一半被 iOS 掐断过也能补上，
      // 不再等 30 秒——iPhone 用户经常几十秒就锁屏。
      try {
        if (navigator.onLine !== false && reg.active) {
          reg.active.postMessage('cache-dicts');
        }
        navigator.serviceWorker.ready.then(function (r) {
          if (navigator.onLine !== false) r.active.postMessage('cache-dicts');
        }).catch(function () {});
      } catch (e) {}
      // 词典预热：SW 缓存好完整词典后，直接读缓存注入内存，
      // 之后所有查询走内存词典（毫秒级），不再逐个下载分片。
      // 打开即预热：0s 立即尝试（离线重开时缓存已就绪，第一次查词即命中内存、几乎零等待）；
      // 首次在线访问缓存可能还没建好，所以再按 3s/10s/25s/45s 重试几次，成功后停止。
      if (!dictLoader || !window.caches) return;
      setOfflineStatus('离线词典准备中…', 'loading');
      var warmTries = [0, 3000, 10000, 25000, 45000];
      warmTries.forEach(function (delay) {
        setTimeout(function () {
          if (dictLoader.isWarm && dictLoader.isWarm()) return;
          dictLoader.warmFull().then(function () {
            setOfflineStatus('✓ 离线词典已就绪（可断网使用）', 'ready');
          }).catch(function () {
            // 断网且缓存也没有词典：如实告知，别装作"准备中"
            if (navigator.onLine === false) {
              setOfflineStatus('⚠ 离线中：本地还没有词典缓存，请联网打开一次本页', 'warn');
            }
          });
        }, delay);
      });
    }).catch(function () {});
    // 新版 sw.js 激活后自动重载一次，避免页面继续跑旧资源。
    // 但不能打断用户正在进行的翻译：首次访问时 SW 激活常发生在第一次查词期间，
    // 无脑 reload 会把刚出的结果清掉（线上 verify 实测触发）。
    // 规则：有翻译在途或用户已输入 → 等翻译结束再重载；否则立即重载。
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (window.__swReloaded) return;
      window.__swReloaded = true;
      var tryReload = function () {
        var busy = reqSeq > 0 && !resultEl.classList.contains('hidden') &&
                   (resultText.textContent === '翻译中…' || srcEl.value.trim() !== '');
        if (busy) { setTimeout(tryReload, 1000); return; }
        location.reload();
      };
      setTimeout(tryReload, 500);
    });
  }

  // 初始化
  setLang(currentLang);
  renderHistory();
  renderVocab();
})();
