/* Home Screen's service, run on the projector by TizenBrew (old Node, so ES5).
   Listens on 127.0.0.1:8099 only, for the home screen and TizenTube pages:
     GET /ping          -> { ok: true }
     GET /apps          -> [{ id, name }] of every installed app
     GET /launch/<id>   -> opens that app; when it later closes (Back out of
                           Kayo, say), TizenBrew and the home screen come back
     GET /next?page=x   -> waits for the next thing that page should do
   It also
     - brings the home screen up when the projector is switched on;
     - repairs TizenBrew's module list if it was downloaded without Wi-Fi;
     - types and presses keys for the phone/laptop remote (tools/remote.py). It
       has to happen here: the projector ignores control from other networks. */
(function () {
  if (process.homescreenService) return;    /* TizenBrew can start a module's service twice */
  process.homescreenService = 1;

  var http = require('http'), https = require('https'), crypto = require('crypto'), fs = require('fs');
  var HOST = '10.0.3.8', PORT = 8790, TOKEN = '/home/owner/share/homescreen-remote.json';
  var ENV = process.env.HOMESCREEN_TEST ? JSON.parse(process.env.HOMESCREEN_TEST) : {};
  if (ENV.host) { HOST = ENV.host; PORT = ENV.port; TOKEN = ENV.token; }
  var SLEPT = ENV.slept || 60000;

  function buf(s, enc) { return Buffer.alloc ? Buffer.from(s, enc) : new Buffer(s, enc); }
  function blank(n) { return Buffer.alloc ? Buffer.alloc(n) : new Buffer(n); }
  function noop() {}
  function text(e) { return String(e && e.message || e); }

  /* one GET; cb(err, body) exactly once */
  function get(url, ms, cb) {
    var done = false, req;
    function end(e, b) { if (done) return; done = true; cb(e, b); }
    try {
      req = (url.indexOf('https') === 0 ? https : http).get(url, function (r) {
        var b = '';
        r.setEncoding('utf8');
        r.on('data', function (c) { b += c; });
        r.on('end', function () { end(r.statusCode < 400 ? null : 'HTTP ' + r.statusCode, b); });
      });
      req.on('error', function (e) { end(text(e)); });
      req.setTimeout(ms, function () { end('timed out'); req.abort(); });
    } catch (e) { end(text(e)); }
  }
  function server(path) { return 'http://' + HOST + ':' + PORT + path; }
  function report(ev, data) {       /* diagnostics, to the same log the page writes to */
    get(server('/log?e=' + encodeURIComponent(ev) + '&d=' + encodeURIComponent(JSON.stringify(data || {})) + '&t=' + Date.now()), 5000, noop);
  }

  /* ---- a small WebSocket client (none is reachable from a module) --------- */
  function socket(o, on) {
    var req, sock = null, data = blank(0), parts = [], dead = false;
    function close(why) { if (dead) return; dead = true; if (sock) sock.destroy(); else if (req) req.abort(); on.close(why); }
    function frame(op, body) {
      var n = body.length, h = n < 126 ? 2 : n < 65536 ? 4 : 10, f = blank(h + 4 + n), mask = crypto.randomBytes(4), i;
      f[0] = 128 | op;
      if (h === 2) f[1] = 128 | n;
      else if (h === 4) { f[1] = 254; f.writeUInt16BE(n, 2); }
      else { f[1] = 255; f.writeUInt32BE(0, 2); f.writeUInt32BE(n, 6); }
      mask.copy(f, h);
      for (i = 0; i < n; i++) f[h + 4 + i] = body[i] ^ mask[i & 3];
      sock.write(f);
    }
    function read(chunk) {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 2 && !dead) {
        var n = data[1] & 127, at = 2, op = data[0] & 15, fin = data[0] & 128, body;
        if (n === 126) { if (data.length < 4) return; n = data.readUInt16BE(2); at = 4; }
        else if (n === 127) { if (data.length < 10) return; n = data.readUInt32BE(6); at = 10; }
        if (data.length < at + n) return;
        body = data.slice(at, at + n); data = data.slice(at + n);
        if (op === 8) return close('closed');
        if (op === 9) { frame(10, body); continue; }
        if (op > 2) continue;
        parts.push(body);
        if (!fin) continue;
        body = Buffer.concat(parts).toString('utf8'); parts = [];
        try { body = JSON.parse(body); } catch (e) { continue; }
        on.message(body);
      }
    }
    try {
      req = (o.tls ? https : http).request({ host: '127.0.0.1', port: o.port, path: o.path, rejectUnauthorized: false, agent: false,
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': 13, 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') } });
      req.on('upgrade', function (r, s, head) {
        sock = s; s.setTimeout(0); s.on('data', read); s.on('error', function (e) { close(text(e)); }); s.on('close', function () { close('closed'); });
        on.open(); if (head && head.length) read(head);
      });
      req.on('response', function (r) { close('HTTP ' + r.statusCode); });
      req.on('error', function (e) { close(text(e)); });
      req.end();
    } catch (e) { setTimeout(function () { close(text(e)); }, 0); }
    return { send: function (x) { if (sock && !dead) frame(1, buf(JSON.stringify(x), 'utf8')); }, close: function () { close('done'); } };
  }

  /* ---- TizenBrew's module list --------------------------------------------
     TizenBrew keeps the list it downloaded when it started. Asking it to
     download again (payload: true) while Wi-Fi is down replaces every module
     with "Unknown Module", for good. So: look at the kept list, and ask for a
     new one only if it is broken and the internet demonstrably works. */
  function modules(fresh, cb) {
    var done = false, ws;
    function end(e, l) { if (done) return; done = true; clearTimeout(t); ws.close(); cb(e, l); }
    var t = setTimeout(function () { end('TizenBrew did not answer'); }, 20000);
    ws = socket({ port: 8081, path: '/' }, {
      open: function () { ws.send(fresh ? { type: 4, payload: true } : { type: 4 }); },
      message: function (m) { if (m.type === 4) end(null, m.payload || []); },
      close: function (why) { end(why); }
    });
  }
  function broken(list) {
    for (var i = 0; i < list.length; i++) if (!list[i].appPath) return list[i].fullName;
    return null;
  }
  var healing = false;
  function heal(tries) {
    if (healing && tries === undefined) return;
    healing = true;
    if (tries === undefined) tries = 20;
    function again() { if (tries > 0) setTimeout(function () { heal(tries - 1); }, ENV.slept ? 500 : 15000); else healing = false; }
    modules(false, function (e, list) {
      if (e) return again();
      var bad = broken(list);
      if (!bad) { healing = false; return; }
      get('https://cdn.jsdelivr.net/' + bad + '/package.json', 10000, function (e2) {
        if (e2) return again();
        modules(true, function (e3, l2) {
          var still = e3 || broken(l2);
          report('modules-repaired', { was: bad, still: still || null });
          if (still) again(); else healing = false;
        });
      });
    });
  }

  /* ---- what the page on screen should do next ----------------------------- */
  var waiter = null, pending = null, page = '';
  function answer(res, body) { try { send(res, 200, body); } catch (e) {} }
  function give(cmd) {
    if (waiter) { var w = waiter; waiter = null; clearTimeout(w.t); return answer(w.res, cmd); }
    pending = { cmd: cmd, at: Date.now() };
  }
  function next(res, who) {
    page = who;
    if (waiter) { clearTimeout(waiter.t); answer(waiter.res, {}); waiter = null; }
    if (pending) {
      var p = pending; pending = null;
      if (Date.now() - p.at < 30000) return answer(res, p.cmd);
    }
    var w = waiter = { res: res, t: setTimeout(function () { if (waiter === w) waiter = null; answer(res, {}); }, 25000) };
    res.on('close', function () { if (waiter === w) { clearTimeout(w.t); waiter = null; } });
  }

  /* ---- opening things ----------------------------------------------------- */
  /* after we open an app, watch it: once it has run and is gone, reopen
     TizenBrew (resuming it shows the home screen just as it was) */
  var watching = null, seen = false, since = 0;
  function tb() { return tizen.application.getAppInfo().packageId + '.TizenBrewStandalone'; }
  function front() {               /* a fresh TizenBrew opens Home Screen from this data; a running one comes forward */
    function plain() { try { tizen.application.launch(tb()); } catch (e) {} }
    try {
      var data = [new tizen.ApplicationControlData('module', [JSON.stringify({ moduleName: 'cammoar/homescreen', moduleType: 'gh' })])];
      tizen.application.launchAppControl(
        new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/default', null, null, null, data),
        tb(), noop, function (e) { report('front-fail', { error: e.message }); plain(); });
    } catch (e) { report('front-fail', { error: text(e) }); plain(); }
  }
  function goHome() { watching = null; front(); give({ cmd: 'home' }); }
  setInterval(function () {
    if (!watching) return;
    if (Date.now() - since > 6 * 3600 * 1000) { watching = null; return; }
    try {
      tizen.application.getAppsContext(function (list) {
        var running = false;
        for (var i = 0; i < list.length; i++) if (list[i].appId === watching) running = true;
        if (running) seen = true;
        else if (seen) { watching = null; front(); }
      }, noop);
    } catch (e) { watching = null; }
  }, 2000);

  /* ---- switched on? --------------------------------------------------------
     In standby this service is frozen, but the projector also wakes itself for
     a moment about every 50 minutes with the lamp off. Only a wake that reaches
     PowerState "on" counts, and only once the network is back. */
  var tick = Date.now(), asleep = false, misses = 0, checking = false;
  setInterval(function () {
    var now = Date.now(), gap = now - tick;
    tick = now;
    if (gap > SLEPT) { asleep = true; misses = 0; report('svc-wake', { gap: Math.round(gap / 1000) }); }
    if (checking) return;
    checking = true;
    get('http://127.0.0.1:8001/api/v2/', 4000, function (e, body) {
      checking = false;
      var power = null;
      try { power = JSON.parse(body).device.PowerState || null; } catch (x) {}
      if (power === 'standby') { asleep = true; return; }
      if (!asleep || (!power && ++misses < 5)) return;
      asleep = false;
      online(20, function (ok) { report('switched-on', { power: power, network: ok }); goHome(); heal(); });
    });
  }, ENV.slept ? 300 : 5000);
  function online(tries, cb) {
    get(server('/log?e=net'), 3000, function (e) {
      if (!e) return cb(true);
      if (tries <= 0) return cb(false);
      setTimeout(function () { online(tries - 1, cb); }, 1500);
    });
  }

  /* ---- the projector's own remote control ----------------------------------
     Samsung's local control socket. The first use shows an "Allow" question on
     the projector; the token it returns is kept on the projector. */
  var tv = null, tvReady = false, tvWait = [], ime = false, idle = 0;
  function token() { try { return JSON.parse(fs.readFileSync(TOKEN, 'utf8')).token || ''; } catch (e) { return ''; } }
  function tvDone(err) {
    var w = tvWait; tvWait = [];
    for (var i = 0; i < w.length; i++) w[i](err);
  }
  function connect(cb) {
    idle = Date.now();
    if (tv && tvReady) return cb(null);
    tvWait.push(cb);
    if (tv) return;
    var name = buf('Home Screen Remote', 'utf8').toString('base64'), tok = token(), me;
    var t = setTimeout(function () { if (tv === me && !tvReady) { tvDone('not-allowed'); me.close(); } }, 40000);
    me = tv = socket({ port: 8002, tls: true, path: '/api/v2/channels/samsung.remote.control?name=' + encodeURIComponent(name) + (tok ? '&token=' + tok : '') }, {
      open: noop,
      message: function (m) {
        var ev = m.event, d = m.data;
        if (ev === 'ms.channel.connect') {
          clearTimeout(t); tvReady = true;
          if (d && d.token && String(d.token) !== tok) try { fs.writeFileSync(TOKEN, JSON.stringify({ token: String(d.token) })); } catch (e) { report('token-fail', { error: text(e) }); }
          report('remote', { paired: true });
          tvDone(null);
        } else if (ev === 'ms.channel.unauthorized' || ev === 'ms.channel.timeOut') {
          report('remote', { event: ev });
          if (tok) try { fs.unlinkSync(TOKEN); } catch (e) {}      /* a stale token: ask again next time */
          tvDone('not-allowed'); me.close();
        } else if (ev === 'ms.remote.imeStart') ime = true;
        else if (ev === 'ms.remote.imeEnd') ime = false;
      },
      close: function (why) { clearTimeout(t); if (tv === me) { tv = null; tvReady = false; ime = false; } tvDone(why); }
    });
  }
  setInterval(function () { if (tv && tvReady && Date.now() - idle > 15 * 60000) tv.close(); }, 60000);
  function control(p) { tv.send({ method: 'ms.remote.control', params: p }); }

  function act(c, cb) {
    if (c.kind === 'home') { goHome(); return cb(null); }
    if (c.kind === 'youtube') { watching = null; front(); give({ cmd: 'youtube', q: c.value }); return cb(null); }
    connect(function (e) {
      if (e) return cb(e);
      if (c.kind === 'key') control({ Cmd: 'Click', DataOfCmd: c.value, Option: 'false', TypeOfRemote: 'SendRemoteKey' });
      else {
        control({ Cmd: buf(c.value, 'utf8').toString('base64'), DataOfCmd: 'base64', TypeOfRemote: 'SendInputString' });
        if (c.done) setTimeout(function () { if (tvReady) control({ TypeOfRemote: 'SendInputEnd' }); }, 400);
      }
      cb(null);
    });
  }
  (function poll() {
    get(server('/remote/poll?page=' + page + '&ime=' + (ime ? 1 : 0)), 35000, function (e, body) {
      var list = [];
      if (!e) try { list = JSON.parse(body).cmds || []; } catch (x) { e = x; }
      list.forEach(function (c) {
        get(server('/remote/ack?got=1&id=' + c.id), 5000, function () {
          act(c, function (err) { get(server('/remote/ack?id=' + c.id + (err ? '&err=' + encodeURIComponent(err) : '')), 5000, noop); });
        });
      });
      setTimeout(poll, e ? 5000 : 0);
    });
  })();

  /* ---- 127.0.0.1:8099 ----------------------------------------------------- */
  function send(res, code, body) {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body));
  }
  var srv = http.createServer(function (req, res) {
    try {                    /* a throw here would take TizenBrew's whole service down */
      var path = decodeURIComponent(req.url.split('?')[0]), m = /^\/launch\/(.+)$/.exec(path);
      if (path === '/ping') return send(res, 200, { ok: true, v: 3, tizen: typeof tizen !== 'undefined' && !!tizen.application });
      if (path === '/next') return next(res, /page=youtube/.test(req.url) ? 'youtube' : 'home');
      if (path === '/apps') {
        return tizen.application.getAppsInfo(function (list) {
          send(res, 200, list.map(function (a) { return { id: a.id, name: a.name }; }));
        }, function (e) { send(res, 500, { error: e.message }); });
      }
      if (m) {
        return tizen.application.launch(m[1], function () {
          watching = m[1]; seen = false; since = Date.now();
          send(res, 200, { ok: true });
        }, function (e) { send(res, 500, { error: e.message }); });
      }
      send(res, 404, { error: 'not found' });
    } catch (e) { try { send(res, 500, { error: text(e) }); } catch (x) {} }
  });
  srv.on('error', function (e) { report('svc-port', { error: text(e) }); });
  srv.listen(8099, '127.0.0.1');
  report('svc-start', { v: 3, node: process.version });
  setTimeout(function () { heal(); }, ENV.slept ? 500 : 30000);
})();
