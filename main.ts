Deno.serve(async (req) => {
  const url = new URL(req.url);
  const target = 'https://muhasib-online.osamasasa055.workers.dev' +
    url.pathname + url.search;
  const headers = new Headers(req.headers);
  headers.delete('host');
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  return fetch(target, {
    method: req.method,
    headers,
    body: hasBody ? await req.arrayBuffer() : undefined,
    redirect: 'manual',
  });
});
