/* 学习平台 · 三端同步（Supabase）
 *
 * 用法：页面里引入本文件即可，右下角会出现「同步」按钮。
 * 未登录时只读写本机 localStorage；登录后自动把学习数据同步到云端。
 *
 * 设计约定（为以后换 Cloudflare 后端留路）：
 *   - 后端只提供「登录 / 拉取 / 推送」，数据一律是 {数据键: JSON} 的形式；
 *   - 页面业务代码不直接碰云端，只读写 localStorage，由本文件负责同步；
 *   - 换后端时只需替换本文件里的 request() 和登录三个函数，业务代码不用动。
 */
(function () {
  'use strict';

  /* ====== 需要填的两项（Supabase 项目设置 → API 里复制） ====== */
  var SUPABASE_URL = 'https://baojrpyhehjvngwoexhf.supabase.co';
  var SUPABASE_ANON_KEY = 'sb_publishable_TaM6gkA0RmuXPR6U_HLFPQ_UgFXPS-l';
  /* ========================================================== */

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    // 还没填配置时静默退出，不影响原页面
    return;
  }
  var BASE = SUPABASE_URL.replace(/\/+$/, '');
  var ANON = SUPABASE_ANON_KEY;

  var SESSION_KEY = 'scgs_sync_session_v1';
  var LAST_KEY = 'scgs_sync_last_at';
  var BOOT_KEY = 'scgs_sync_booted';
  var RELOAD_KEY = 'scgs_sync_reload_at';
  var SUBJECTS = ['高数', '计算机', '英语'];
  var SUFFIXES = ['_cuowuji_v2', '_errorbook_local', '_errorbook_deleted', '_errorbook_deleted_all', '_tiku_v1',
    '_errorbook_restored_at', '_reset_at'];

  // 参与同步的本地数据键（学习数据，不含题库本体）
  var WHITELIST = ['yingyu_shengci_v1', 'yingyu_wordbook_v1', 'yingyu_cloze_full'];
  SUBJECTS.forEach(function (s) {
    SUFFIXES.forEach(function (k) { WHITELIST.push(s + k); });
  });

  var session = null;   // {access_token, refresh_token, expires_at, user:{id,email}}
  var syncing = false;
  var pushTimer = null;
  var pollTimer = null;
  var dirty = {};
  var suppressHook = false;  // 拉取合并写入本地时，不把它当成“用户修改”再推回云端

  /* ---------------- 基础工具 ---------------- */
  function log() {
    try { console.log.apply(console, ['[同步]'].concat([].slice.call(arguments))); } catch (e) {}
  }
  function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
  function nowIso() { return new Date().toISOString(); }
  function fmtLocal(iso) {
    var d = new Date(iso);
    if (!d || isNaN(d.getTime())) return String(iso || '');
    function p(n) { return n < 10 ? '0' + n : '' + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function loadSession() {
    try { session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { session = null; }
    return session;
  }
  function saveSession(s) {
    session = s;
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch (e) {}
  }
  function clearSession() {
    session = null;
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
  }
  function token() { return session && session.access_token; }

  /* ---------------- 网络请求 ---------------- */
  function request(path, opts) {
    opts = opts || {};
    var headers = Object.assign({
      'apikey': ANON,
      'Content-Type': 'application/json'
    }, opts.headers || {});
    if (token()) headers['Authorization'] = 'Bearer ' + token();
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 20000);
    return fetch(BASE + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body,
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      clearTimeout(timer);
      return r.text().then(function (txt) {
        var data = null;
        try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = txt; }
        if (!r.ok) {
          var msg = (data && (data.msg || data.message || data.error_description || data.error)) || ('HTTP ' + r.status);
          var err = new Error(msg);
          err.status = r.status;
          throw err;
        }
        return data;
      });
    }, function (e) {
      clearTimeout(timer);
      throw e;
    });
  }

  // 401 时自动刷新一次凭证再重试，减少“打开就要重新登录”的情况
  function requestAuthed(path, opts) {
    return ensureToken().then(function () {
      return request(path, opts);
    }).catch(function (e) {
      if (e && e.status === 401) {
        return refresh().then(function () { return request(path, opts); });
      }
      throw e;
    });
  }

  /* ---------------- 登录 ---------------- */
  function signUp(email, password) {
    return request('/auth/v1/signup', {
      method: 'POST',
      body: JSON.stringify({ email: email, password: password })
    });
  }
  function signIn(email, password) {
    return request('/auth/v1/token?grant_type=password', {
      method: 'POST',
      body: JSON.stringify({ email: email, password: password })
    }).then(function (data) {
      if (!data || !data.access_token) throw new Error('登录失败，请检查邮箱和密码');
      saveSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: Date.now() + (data.expires_in || 3600) * 1000,
        user: data.user || {}
      });
      return session;
    });
  }
  function signOut() {
    stopPoll();
    var t = token();
    clearSession();
    if (!t) return Promise.resolve();
    return request('/auth/v1/logout', { method: 'POST' }).catch(function () {});
  }
  function refresh() {
    if (!session || !session.refresh_token) return Promise.resolve(null);
    return request('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: session.refresh_token })
    }).then(function (data) {
      if (!data || !data.access_token) throw new Error('登录已过期');
      saveSession({
        access_token: data.access_token,
        refresh_token: data.refresh_token || session.refresh_token,
        expires_at: Date.now() + (data.expires_in || 3600) * 1000,
        user: data.user || session.user
      });
      return session;
    });
  }
  function ensureToken() {
    if (!session) return Promise.reject(new Error('未登录'));
    // 多标签页共享 localStorage：别的标签已刷新过 token 就先复用，避免重复刷新互相踢下线
    var stored = null;
    try { stored = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch (e) {}
    if (stored && stored.access_token && stored.access_token !== session.access_token) {
      if (!stored.expires_at || Date.now() < stored.expires_at - 60000) {
        session = stored;
        return Promise.resolve(session);
      }
    }
    if (session.expires_at && Date.now() < session.expires_at - 60000) return Promise.resolve(session);
    return refresh().catch(function (e) {
      // 只有凭证确实无效才清登录态；网络抖动/超时不清，避免每次打开都要求重新登录
      if (e && (e.status === 400 || e.status === 401)) clearSession();
      throw e;
    });
  }

  /* ---------------- 合并策略 ---------------- */
  // 对象递归合并；数组按 id 并集（本地同 id 优先）；其余本地优先。
  // 并集只能表达「新增」，表达不了「删除」，所以删除类数据单独处理：
  //   _errorbook_deleted     {题目id: 删除时间戳}，两端并集、同 id 取较晚时间；
  //   _errorbook_restored_at 恢复时间戳，取较大值；
  //   _reset_at              重置进度时间戳，取较大值。
  function isTsMapKey(k) { return /_errorbook_deleted$/.test(k || ''); }
  function isTsKey(k) { return /(_errorbook_restored_at|_reset_at)$/.test(k || ''); }

  function mergeTsMap(local, cloud) {
    var out = {};
    function put(v) {
      if (Array.isArray(v)) {           // 兼容旧版：纯 id 数组，时间按 1 记
        v.forEach(function (id) { if (out[String(id)] === undefined) out[String(id)] = 1; });
        return;
      }
      if (v && typeof v === 'object') {
        Object.keys(v).forEach(function (id) {
          var t = Number(v[id]) || 0;
          if (out[id] === undefined || t > out[id]) out[id] = t;
        });
      }
    }
    put(cloud); put(local);
    return out;
  }

  function mergeValue(local, cloud, key) {
    if (isTsMapKey(key)) return mergeTsMap(local, cloud);
    if (isTsKey(key)) return Math.max(Number(local) || 0, Number(cloud) || 0);
    if (local === undefined || local === null) return cloud;
    if (cloud === undefined || cloud === null) return local;
    if (Array.isArray(local) && Array.isArray(cloud)) {
      var map = {}, noId = [], seen = {};
      function addNoId(x) {
        if (x === undefined) return;
        var k = stableStr(x);
        if (seen[k]) return;
        seen[k] = 1;
        noId.push(x);
      }
      // 先本地，后云端补充；无 id 的元素按内容去重，避免重复合并导致数组无限膨胀
      local.forEach(function (x) {
        if (x && x.id !== undefined && x.id !== null) map[x.id] = x;
        else addNoId(x);
      });
      cloud.forEach(function (x) {
        if (x && x.id !== undefined && x.id !== null) { if (!map[x.id]) map[x.id] = x; }
        else addNoId(x);
      });
      return Object.keys(map).length ? Object.keys(map).map(function (k) { return map[k]; }).concat(noId) : noId;
    }
    if (isObj(local) && isObj(cloud)) {
      var out = Object.assign({}, cloud);
      Object.keys(local).forEach(function (k) { out[k] = mergeValue(local[k], cloud[k]); });
      return out;
    }
    return local;
  }

  // 与键顺序无关的稳定序列化，避免只因对象键顺序不同就判定“有变化”
  function stableStr(v) {
    if (v === undefined) return 'u';
    if (v === null) return 'n';
    if (Array.isArray(v)) return '[' + v.map(stableStr).join(',') + ']';
    if (typeof v === 'object') {
      return '{' + Object.keys(v).sort().map(function (k) {
        return JSON.stringify(k) + ':' + stableStr(v[k]);
      }).join(',') + '}';
    }
    return JSON.stringify(v);
  }

  function readLocal(key) {
    try {
      var raw = localStorage.getItem(key);
      return raw === null ? undefined : JSON.parse(raw);
    } catch (e) { return undefined; }
  }
  function writeLocal(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }

  /* ---------------- 拉取 + 合并 ---------------- */
  // 「重置进度」也属于删除类操作：本地清空后，另一端的旧进度如果还做并集合并，
  // 就会被整份并回来，看起来像重置失效。所以按 _reset_at 时间戳判断以谁为准。
  function mergeProgress(key, local, row, rows) {
    var subj = key.replace(/(_tiku_v1|_cuowuji_v2)$/, '');
    var lr = 0;
    try { lr = Number(readLocal(subj + '_reset_at')) || 0; } catch (e) {}
    var cRow = rows[subj + '_reset_at'];
    var cr = cRow ? (Number(cRow.value) || 0) : 0;
    var cloudAt = Date.parse(row && row.updated_at) || 0;
    // 云端有更晚的重置：整份以云端为准（通常是空进度，正是重置后的状态）
    if (cr > lr) return row.value;
    // 本设备的重置晚于云端这条记录：不要把重置前的旧进度并集回来
    if (lr > 0 && lr > cloudAt) return local;
    return mergeValue(local, row.value);
  }

  function pullAndMerge(since) {
    var mark = new Date(Date.now() - 5000).toISOString();
    return ensureToken().then(function () {
      var q = '/rest/v1/study_sync?select=data_key,value,updated_at';
      if (since) q += '&updated_at=gt.' + encodeURIComponent(since);
      return requestAuthed(q);
    }).then(function (list) {
      var changed = false;
      var rows = {};
      (list || []).forEach(function (row) {
        if (row && row.data_key && WHITELIST.indexOf(row.data_key) >= 0) rows[row.data_key] = row;
      });
      suppressHook = true;
      try {
        Object.keys(rows).forEach(function (key) {
          var row = rows[key];
          var local = readLocal(key);
          var merged;
          if (/(_tiku_v1|_cuowuji_v2)$/.test(key)) merged = mergeProgress(key, local, row, rows);
          else merged = mergeValue(local, row.value, key);
          if (merged === undefined) return;
          if (stableStr(merged) !== stableStr(local)) {
            writeLocal(key, merged);
            changed = true;
          }
        });
      } finally { suppressHook = false; }
      try { localStorage.setItem('scgs_sync_last_pull', mark); } catch (e) {}
      return changed;
    });
  }

  /* ---------------- 推送 ---------------- */
  function pushAll(opts) {
    opts = opts || {};
    if (!session || syncing) return Promise.resolve(false);
    var keys = (opts.all ? WHITELIST.slice() : Object.keys(dirty)).filter(function (k) {
      return readLocal(k) !== undefined;
    });
    if (!keys.length) return Promise.resolve(true);
    syncing = true;
    var rows = [];
    keys.forEach(function (key) {
      rows.push({ user_id: session.user.id, data_key: key, value: readLocal(key), updated_at: nowIso() });
    });
    return requestAuthed('/rest/v1/study_sync?on_conflict=user_id,data_key', {
      method: 'POST',
      headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(rows)
    }).then(function () {
      keys.forEach(function (k) { delete dirty[k]; });
      try { localStorage.setItem(LAST_KEY, nowIso()); } catch (e) {}
      syncing = false;
      bindFab();
      if (!opts.silent) toast('已同步到云端');
      return true;
    }).catch(function (e) {
      syncing = false;
      bindFab();
      if (e && e.status === 401) { clearSession(); toast('登录已过期，请重新登录'); }
      else if (!opts.silent) toast('同步失败：' + (e && e.message ? e.message : '网络异常'));
      return false;
    });
  }

  function schedulePush() {
    if (!session) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () { pushAll({ silent: true }); }, 1500);
  }

  // 页面在 reload / 跳转前可主动调用，立刻把待推送的改动发出去。
  // 否则 1.5s 的防抖推送会被 reload 打断，删除类改动（删除标记）就传不到云端。
  window.SCGS_SYNC_FLUSH = function () {
    if (!session) return Promise.resolve(false);
    clearTimeout(pushTimer);
    function attempt(n) {
      if (syncing && n > 0) {
        return new Promise(function (resolve) {
          setTimeout(function () { resolve(attempt(n - 1)); }, 200);
        });
      }
      return pushAll({ silent: true });
    }
    return attempt(10);
  };

  /* ---------------- 拦截本地写入，自动推送 ---------------- */
  function hookStorage() {
    try {
      var origSet = localStorage.setItem.bind(localStorage);
      var origRemove = localStorage.removeItem.bind(localStorage);
      localStorage.setItem = function (k, v) {
        origSet(k, v);
        if (!suppressHook && WHITELIST.indexOf(k) >= 0) { dirty[k] = 1; schedulePush(); }
      };
      localStorage.removeItem = function (k) {
        origRemove(k);
        if (!suppressHook && WHITELIST.indexOf(k) >= 0) { dirty[k] = 1; schedulePush(); }
      };
    } catch (e) {}
  }

  /* ---------------- UI ---------------- */
  var CSS = ''
    + '#syncFab{position:fixed;right:16px;bottom:16px;z-index:2147483000;display:flex;align-items:center;gap:6px;'
    + 'padding:10px 14px;border-radius:999px;border:1px solid #d7d5cc;background:#fff;color:#22304A;'
    + 'font:600 13px/1 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.12);'
    + 'cursor:pointer;white-space:nowrap;max-width:calc(100vw - 32px);}'
        + '#syncFab .dot{width:7px;height:7px;border-radius:50%;background:#c9c7bf;}'
    + '#syncFab.on .dot{background:#3aa675;}'
    + '@media (max-width:480px){#syncFab{right:14px;padding:9px 12px;font-size:12px;}}'
    + '#syncMask{position:fixed;inset:0;background:rgba(20,22,26,.45);z-index:2147483001;display:none;}'
    + '#syncMask.show{display:block;}'
    + '#syncPanel{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:min(92vw,360px);'
    + 'background:#fff;border-radius:16px;padding:20px 20px 16px;z-index:2147483002;display:none;'
    + 'font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1A1B1C;box-shadow:0 18px 50px rgba(0,0,0,.2);}'
    + '#syncPanel.show{display:block;}'
    + '#syncPanel h3{font-size:16px;margin:0 0 4px;}'
    + '#syncPanel .tip{font-size:12px;color:#6B7280;margin-bottom:14px;}'
    + '#syncPanel input{width:100%;box-sizing:border-box;padding:10px 12px;margin-bottom:10px;'
    + 'border:1px solid #d7d5cc;border-radius:10px;font-size:14px;outline:none;}'
    + '#syncPanel input:focus{border-color:#22304A;}'
    + '#syncPanel .row{display:flex;gap:10px;}'
    + '#syncPanel button{flex:1;padding:10px 12px;border-radius:10px;border:1px solid #d7d5cc;background:#fff;'
    + 'font-size:14px;font-weight:600;cursor:pointer;}'
    + '#syncPanel button.primary{background:#22304A;color:#fff;border-color:#22304A;}'
    + '#syncPanel button.link{flex:0 0 auto;border:0;background:none;color:#6B7280;font-weight:400;text-decoration:underline;padding:0;margin-top:6px;font-size:12px;}'
    + '#syncPanel .me{font-size:13px;color:#33475C;margin-bottom:12px;word-break:break-all;}'
    + '#syncPanel .me b{color:#1A1B1C;}'
    + '#syncToast{position:fixed;left:50%;top:16px;transform:translateX(-50%);background:rgba(34,48,74,.94);color:#fff;'
    + 'padding:9px 16px;border-radius:999px;font:13px/1.4 -apple-system,"PingFang SC",sans-serif;z-index:2147483003;'
    + 'opacity:0;pointer-events:none;transition:opacity .2s;max-width:86vw;text-align:center;}'
    + '#syncToast.show{opacity:1;}'
    + '@media (max-width:480px){#syncToast{top:10px;font-size:12px;}}';

  function injectUI() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    var fab = document.createElement('button');
    fab.id = 'syncFab';
    fab.innerHTML = '<span class="dot"></span><span id="syncFabText">同步</span>';
    fab.addEventListener('click', openPanel);
    document.body.appendChild(fab);

    var mask = document.createElement('div');
    mask.id = 'syncMask';
    mask.addEventListener('click', closePanel);
    document.body.appendChild(mask);

    var panel = document.createElement('div');
    panel.id = 'syncPanel';
    document.body.appendChild(panel);

    var toastEl = document.createElement('div');
    toastEl.id = 'syncToast';
    document.body.appendChild(toastEl);
  }

  var toastTimer = null;
  function toast(msg) {
    var el = document.getElementById('syncToast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2600);
  }

  function openPanel() {
    var panel = document.getElementById('syncPanel');
    var mask = document.getElementById('syncMask');
    mask.classList.add('show');
    panel.classList.add('show');
    renderPanel();
  }
  function closePanel() {
    document.getElementById('syncPanel').classList.remove('show');
    document.getElementById('syncMask').classList.remove('show');
  }

  function renderPanel() {
    var panel = document.getElementById('syncPanel');
    if (session) {
      var email = (session.user && session.user.email) || '已登录';
      var last = '';
      try { last = localStorage.getItem(LAST_KEY) || ''; } catch (e) {}
      panel.innerHTML = ''
        + '<h3>云端同步</h3>'
        + '<div class="me">当前账号：<b>' + escapeHtml(email) + '</b><br>'
        + (last ? '上次同步：' + escapeHtml(fmtLocal(last)) : '尚未同步')
        + '</div>'
        + '<div class="row"><button class="primary" id="syncNow">立即同步</button>'
        + '<button id="syncOut">退出</button></div>';
      panel.querySelector('#syncNow').addEventListener('click', function () {
        var btn = this; btn.textContent = '同步中…'; btn.disabled = true;
        pullAndMerge().then(function () { return pushAll({ all: true }); }).then(function () {
          btn.textContent = '立即同步'; btn.disabled = false;
          bindFab();
        });
      });
      panel.querySelector('#syncOut').addEventListener('click', function () {
        signOut().then(function () { closePanel(); bindFab(); toast('已退出，本地数据保留'); });
      });
    } else {
      panel.innerHTML = ''
        + '<h3>登录 / 注册</h3>'
        + '<div class="tip">登录后，错题、进度、生词会在电脑、平板、手机间自动同步。数据只存在你自己的云端空间。</div>'
        + '<input id="syncEmail" type="email" placeholder="邮箱" autocomplete="username">'
        + '<input id="syncPwd" type="password" placeholder="密码（至少 6 位）" autocomplete="current-password">'
        + '<div class="row"><button class="primary" id="syncIn">登录</button>'
        + '<button id="syncUp">注册</button></div>'
        + '<button class="link" id="syncClose">先不用账号</button>';
      panel.querySelector('#syncClose').addEventListener('click', closePanel);
      panel.querySelector('#syncIn').addEventListener('click', function () { doAuth(false); });
      panel.querySelector('#syncUp').addEventListener('click', function () { doAuth(true); });
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function doAuth(isSignUp) {
    var email = (document.getElementById('syncEmail').value || '').trim();
    var pwd = (document.getElementById('syncPwd').value || '').trim();
    if (!email || email.indexOf('@') < 1 || email.indexOf('@') === email.length - 1) return toast('请填写有效邮箱');
    if (pwd.length < 6) return toast('密码至少 6 位');
    var btn = isSignUp ? document.getElementById('syncUp') : document.getElementById('syncIn');
    btn.disabled = true; var old = btn.textContent; btn.textContent = isSignUp ? '注册中…' : '登录中…';

    var p = isSignUp ? signUp(email, pwd) : signIn(email, pwd);
    p.then(function (res) {
      if (isSignUp) {
        // 若项目开了“确认邮箱”，注册后不会直接给 token
        if (res && (res.access_token || (res.session && res.session.access_token))) {
          if (res.session && res.session.access_token) {
            saveSession({
              access_token: res.session.access_token,
              refresh_token: res.session.refresh_token,
              expires_at: Date.now() + (res.session.expires_in || 3600) * 1000,
              user: res.session.user || res.user || {}
            });
          }
          return bootSync(true);
        }
        toast('注册成功，请到邮箱点确认链接后再登录');
        btn.disabled = false; btn.textContent = old;
        return;
      }
      return bootSync(true);
    }).catch(function (e) {
      toast((isSignUp ? '注册失败：' : '登录失败：') + (e && e.message ? e.message : '网络异常'));
      btn.disabled = false; btn.textContent = old;
    });
  }

  // 登录后：拉取合并 → 有变化则刷新一次页面 → 再全量推送
  function bootSync(afterLogin) {
    var since = null;
    try { since = localStorage.getItem('scgs_sync_last_pull') || null; } catch (e) {}
    return pullAndMerge(since).then(function (changed) {
      var lastReload = 0;
      try { lastReload = parseInt(localStorage.getItem(RELOAD_KEY) || '0', 10) || 0; } catch (e) {}
      // 30 秒内最多自动刷新一次，避免多标签或合并抖动导致页面反复重载
      if (changed && Date.now() - lastReload > 30000) {
        try { localStorage.setItem(RELOAD_KEY, String(Date.now())); } catch (e) {}
        location.reload();
        return;
      }
      return pushAll({ silent: true, all: true }).then(function () {
        closePanel();
        bindFab();
        startPoll();
        if (afterLogin) toast('已登录，开始同步');
      });
    }).catch(function (e) {
      if (e && e.status === 401) clearSession();
      toast('同步失败：' + (e && e.message ? e.message : '网络异常'));
      bindFab();
    });
  }

  function bindFab() {
    var fab = document.getElementById('syncFab');
    var txt = document.getElementById('syncFabText');
    if (!fab) return;
    if (session) { fab.classList.add('on'); txt.textContent = '已同步'; }
    else { fab.classList.remove('on'); txt.textContent = '登录同步'; }
  }

  // 自动拉取：每 45 秒检查一次云端增量，有变化就自动刷新页面
  function startPoll() {
    stopPoll();
    pollTimer = setInterval(function () {
      if (!session || document.hidden) return;
      var since = null;
      try { since = localStorage.getItem('scgs_sync_last_pull') || null; } catch (e) {}
      pullAndMerge(since).then(function (changed) {
        if (!changed) return;
        var lastReload = 0;
        try { lastReload = parseInt(localStorage.getItem(RELOAD_KEY) || '0', 10) || 0; } catch (e) {}
        if (Date.now() - lastReload < 30000) return;
        try { localStorage.setItem(RELOAD_KEY, String(Date.now())); } catch (e) {}
        toast('已获取其他设备的更新，3 秒后刷新…');
        setTimeout(function () { location.reload(); }, 3000);
      }).catch(function () {});
    }, 45000);
  }
  function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  /* ---------------- 启动 ---------------- */
  function boot() {
    injectUI();
    hookStorage();
    loadSession();
    bindFab();

    // 已登录：进入页面先拉一次，保证看到的是最新数据；之后定时增量拉取
    if (session) {
      bootSync(false);
      startPoll();
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && session) {
          var since = null;
          try { since = localStorage.getItem('scgs_sync_last_pull') || null; } catch (e) {}
          pullAndMerge(since).catch(function () {});
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 暴露给页面（调试用）
  window.SCGS_SYNC = {
    signIn: signIn, signUp: signUp, signOut: signOut,
    pull: pullAndMerge, push: pushAll,
    user: function () { return session && session.user; },
    _merge: mergeValue   // 仅供自测脚本调用
  };
})();
