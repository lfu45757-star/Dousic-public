import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const port = Number(process.env.PORT || 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
const allowed = new Map([
  ['index.html', 'text/html'], ['styles.css', 'text/css'], ['library.js', 'text/javascript'],
  ['library-model.js', 'text/javascript'], ['storage.js', 'text/javascript'],
  ['music-queue.js', 'text/javascript'], ['music-viewport.js', 'text/javascript'], ['icons/128.png', 'image/png']
]);
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https:; connect-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
const server = createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', csp);
  if (request.headers.host !== `127.0.0.1:${port}`) { response.writeHead(403).end(); return; }
  if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
  const path = request.url.split('?')[0];
  const file = path === '/' ? 'index.html' : path.slice(1);
  if (!allowed.has(file)) { response.writeHead(404).end('Not found'); return; }
  try {
    const body = await readFile(new URL(`../extension/${file}`, import.meta.url));
    response.writeHead(200, { 'Content-Type': file.endsWith('.png') ? 'image/png' : `${allowed.get(file)}; charset=utf-8`, 'Cache-Control': 'no-store' });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch {
    response.writeHead(500).end('Preview file unavailable');
  }
});
server.listen(port, '127.0.0.1', () => process.stdout.write(`Dousic preview: http://127.0.0.1:${port}/?source=demo\n`));
