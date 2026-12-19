/* Home Screen launcher, run by TizenBrew's service (old Node, so ES5).
   Listens on 127.0.0.1:8099 only, for the home screen page:
     GET /ping          -> { ok: true }
     GET /apps          -> [{ id, name }] of every installed app
     GET /launch/<id>   -> opens that app */
var http = require('http');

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
      return tizen.application.launch(m[1], function () { send(res, 200, { ok: true }); },
        function (e) { send(res, 500, { error: e.message }); });
    }
  } catch (e) { return send(res, 500, { error: String(e && e.message || e) }); }
  send(res, 404, { error: 'not found' });
});
server.on('error', function () { /* already listening from an earlier launch */ });
server.listen(8099, '127.0.0.1');
