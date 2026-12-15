const http = require('http');
const port = process.env.PORT || 10000;
http.createServer(async (req, res) => {
  try {
    const target = 'https://muhasib-online.osamasasa055.workers.dev' + req.url;
    const headers = { ...req.headers };
    delete headers.host;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? Buffer.concat(chunks) : undefined,
      redirect: 'manual',
    });
    res.writeHead(upstream.status, Object.fromEntries(
      [...upstream.headers].filter(([k]) =>
        !['content-encoding', 'content-length', 'transfer-encoding'].includes(k))));
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch (e) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'proxy error' }));
  }
}).listen(port, () => console.log('proxy on', port));
