export default async function handler(req, res) {
  const path = req.url.replace(/^\/api\/proxy/, '') || '/';
  const target = 'https://muhasib-online.osamasasa055.workers.dev' + path;
  const headers = { ...req.headers };
  delete headers.host;
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  const chunks = [];
  if (hasBody) for await (const c of req) chunks.push(c);
  const upstream = await fetch(target, {
    method: req.method,
    headers,
    body: hasBody ? Buffer.concat(chunks) : undefined,
  });
  res.status(upstream.status);
  upstream.headers.forEach((v, k) => {
    if (!['content-encoding', 'content-length', 'transfer-encoding'].includes(k))
      res.setHeader(k, v);
  });
  res.send(Buffer.from(await upstream.arrayBuffer()));
}
