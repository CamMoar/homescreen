/* Home Screen launcher, run by TizenBrew's service (old Node, so ES5).
   Listens on 127.0.0.1:8099 only, for the home screen page:
     GET /ping          -> { ok: true }
     GET /apps          -> [{ id, name }] of every installed app
     GET /launch/<id>   -> opens that app; when it later closes (Back out of
                           Kayo, say), TizenBrew and the home screen come back */
var http = require('http');

/* after we open an app, watch it: once it has run and is gone, reopen TizenBrew
   (resuming it shows the home screen just as it was) */
var watching = null, seen = false, since = 0;
function home() {
  try { tizen.application.launch(tizen.application.getAppInfo().packageId + '.TizenBrewStandalone'); } catch (e) {}
}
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
