import http from 'node:http';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { listenEndpoint } from './runtime.js';
import { receiveFinanceResult } from './finance-store.js';

export function submitFinanceRequest(socketPath, {requestId, text, referenceDate}, beforeSend, signal) {
  const body = JSON.stringify({requestId, text, referenceDate});
  const timeout = AbortSignal.timeout(5000);
  return new Promise((resolve, reject) => {
    let connected = false;
    const request = http.request({
      socketPath, path:'/jobs', method:'POST', agent:false,
      signal:AbortSignal.any([signal, timeout]),
      headers:{'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(body)}
    }, response => {
      response.on('error', () => {});
      response.resume();
      const status = response.statusCode;
      if (status === 202) resolve('accepted');
      else if (status >= 400 && status < 500 && status !== 408 && status !== 429) resolve('rejected');
      else resolve('uncertain');
    });
    request.once('error', () => resolve(connected ? 'uncertain' : 'offline'));
    request.once('socket', socket => {
      const send = async () => {
        if (request.destroyed) return;
        connected = true;
        try {
          // Record possible delivery before writing any part of the request.
          const ready = await beforeSend();
          if (request.destroyed) return;
          if (ready) request.end(body);
          else { resolve('settled'); request.destroy(); }
        } catch (error) {
          reject(error);
          request.destroy();
        }
      };
      if (socket.connecting) socket.once('connect', send);
      else void send();
    });
  });
}

async function readResult(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({destroyOnReturn:false})) {
    bytes += chunk.length;
    // Allow a 200,000-code-unit answer even when JSON escapes every character.
    if (bytes > 1_250_000) return {error:413};
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return {error:400}; }
  if (!data || typeof data.requestId !== 'string' || !/^[a-f0-9]{64}$/.test(data.requestId)) {
    return {error:400};
  }
  const {requestId, status, answer} = data;
  if (status === 'failed' && (answer === undefined || answer === null)) return {requestId, status};
  if (status === 'completed' && typeof answer === 'string' && answer.trim() && answer.length <= 200000) {
    return {requestId, status, answer};
  }
  return {error:400};
}

export async function startFinanceResultServer(settings, families) {
  await mkdir(settings.socketDir, {recursive:true, mode:0o700});
  const directory = await lstat(settings.socketDir);
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) {
    throw Object.assign(new Error('설정: Finance 소켓 디렉터리 소유자와 권한을 확인하세요.'),
      {code:'FINANCE_SOCKET_CONFIG'});
  }

  const server = http.createServer({headersTimeout:5000, requestTimeout:10000, connectionsCheckingInterval:1000},
    async (request, response) => {
      request.on('error', () => {});
      const reply = status => {
        request.resume();
        response.writeHead(status, {'Connection':'close'}).end();
      };
      if (request.url !== '/finance/results') return reply(404);
      if (request.method !== 'POST') return reply(405);
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return reply(415);
      try {
        const result = await readResult(request);
        if (result.error) return reply(result.error);
        const family = await families.family(settings.chatId);
        if (!family) return reply(404);
        const status = await receiveFinanceResult(families.store(family), settings.binding, result);
        reply(status);
      } catch {
        console.error('가계부 결과 저장 보류.');
        if (!response.destroyed && !response.headersSent) reply(503);
      }
    });
  const close = () => new Promise(resolve => server.close(resolve));
  await listenEndpoint(server, settings.resultSocket);
  try { await chmod(settings.resultSocket, 0o600); }
  catch (error) { await close(); throw error; }
  return close;
}
