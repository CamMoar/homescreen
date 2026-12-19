/* Home Screen launcher, run by TizenBrew's service (old Node, so ES5).
   Listens on 127.0.0.1:8099 only, for the home screen page:
     GET /ping          -> { ok: true }
     GET /apps          -> [{ id, name }] of every installed app
     GET /launch/<id>   -> opens that app; when it later closes (Back out of
                           Kayo, say), TizenBrew and the home screen come back
   It also brings the home screen up when the projector wakes from standby. */
var http = require('http');

/* after we open an app, watch it: once it has run and is gone, reopen TizenBrew
   (resuming it shows the home screen just as it was) */
var watching = null, seen = false, since = 0;
function tb() { return tizen.application.getAppInfo().packageId + '.TizenBrewStandalone'; }
function home() {
  try { tizen.application.launch(tb()); } catch (e) {}
}

/* diagnostics, to the same log the page writes to */
function report(ev, data) {
  try {
    http.get('http://10.0.3.8:8790/log?e=' + encodeURIComponent(ev) + '&d=' +
      encodeURIComponent(JSON.stringify(data || {})) + '&t=' + Date.now()).on('error', function () {});
  } catch (e) {}
}

/* Standby freezes this service. A tick that comes far later than due means the
   projector has just woken: open TizenBrew straight into the Home Screen module
   (a fresh TizenBrew opens it from this app-control data; a running one just
   comes forward, and the page in it takes itself home). */
function wake(gap) {
  watching = null;
  report('svc-wake', { gap: Math.round(gap / 1000) });
  try {
    var data = [new tizen.ApplicationControlData('module', [JSON.stringify({ moduleName: 'cammoar/homescreen', moduleType: 'gh' })])];
    tizen.application.launchAppControl(
      new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/default', null, null, null, data),
      tb(), function () {}, function (e) { report('svc-wake-fail', { error: e.message }); home(); });
  } catch (e) { report('svc-wake-fail', { error: String(e && e.message || e) }); home(); }
}
var tick = Date.now();
setInterval(function () {
  var now = Date.now(), gap = now - tick;
  tick = now;
  if (gap > 60000) setTimeout(function () { wake(gap); }, 3000);   /* let the system settle first */
}, 5000);
report('svc-start', {});
setInterval(function () {
  if (!watching) return;
  if (Date.now() - since > 6 * 3600 * 1000) { watching = null; return; }
  try {
    tizen.application.getAppsContext(function (list) {
      var running = false;
      for (var i = 0; i < list.length; i++) if (list[i].appId === watching) running = true;
      if (running) seen = true;
      else if (seen) { watching = null; home(); }
    }, function () {});
  } catch (e) { watching = null; }
}, 2000);

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(body));
}

var server = http.createServer(function (req, res) {
  var path = decodeURIComponent(req.url.split('?')[0]);
  var m = /^\/launch\/(.+)$/.exec(path);
  if (path === '/ping') return send(res, 200, { ok: true, tizen: typeof tizen !== 'undefined' && !!tizen.application });
  try {                      /* a throw here would take TizenBrew's whole service down */
    if (path === '/apps') {
      return tizen.application.getAppsInfo(function (list) {
        send(res, 200, list.map(function (a) { return { id: a.id, name: a.name }; }));
      }, function (e) { send(res, 500, { error: e.message }); });
    }
    if (m) {
      return tizen.application.launch(m[1], function () {
        watching = m[1]; seen = false; since = Date.now();
        send(res, 200, { ok: true });
      },
        function (e) { send(res, 500, { error: e.message }); });
    }
  } catch (e) { return send(res, 500, { error: String(e && e.message || e) }); }
  send(res, 404, { error: 'not found' });
});
server.on('error', function () { /* already listening from an earlier launch */ });
server.listen(8099, '127.0.0.1');
