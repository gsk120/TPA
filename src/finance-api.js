import { createHash } from 'node:crypto';
import path from 'node:path';

export function financeSettings(env = process.env) {
  if (env.TPA_FINANCE_ENABLED !== 'true') return null;
  const url = URL.parse(env.TPA_FINANCE_URL ?? '');
  const chatId = env.TPA_FINANCE_CHAT_ID;
  const secret = env.TPA_FINANCE_SECRET;
  const socketDir = env.TPA_FINANCE_SOCKET_DIR;
  if (url?.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || !/^-\d+$/.test(chatId ?? '') || typeof secret !== 'string' || !/^\S{32,}$/.test(secret)) {
    throw new Error('설정: TPA_FINANCE_URL, TPA_FINANCE_CHAT_ID, TPA_FINANCE_SECRET을 확인하세요.');
  }
  if (process.platform === 'win32' || !socketDir || !path.isAbsolute(socketDir) || socketDir.includes('\0')) {
    throw Object.assign(new Error('설정: TPA_FINANCE_SOCKET_DIR에 Unix 소켓 디렉터리의 절대 경로를 입력하세요.'),
      {code:'FINANCE_SOCKET_CONFIG'});
  }
  const resultSocket = path.join(socketDir, 'tpa-results.sock');
  if (Buffer.byteLength(resultSocket) > 103) {
    throw Object.assign(new Error('설정: Finance Unix 소켓 경로가 너무 깁니다.'), {code:'FINANCE_SOCKET_CONFIG'});
  }
  return { origin:url.origin, chatId, secret,
    socketDir:path.dirname(resultSocket), workerSocket:path.join(socketDir, 'worker.sock'), resultSocket,
    binding:createHash('sha256').update(JSON.stringify([url.origin, chatId, secret])).digest('hex') };
}

export function createFinanceApi(settings, fetcher = fetch) {
  return {
    async budget(day, signal) {
      const timeout = AbortSignal.timeout(15000);
      const url = new URL('/api/ai/tpa/budget?' + new URLSearchParams({date:day}), settings.origin);
      const response = await fetcher(url, {
        redirect:'error', headers:{Authorization:'Bearer ' + settings.secret},
        signal:signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      if (!response.ok) throw new Error('TAM 예산 API 오류');
      return response.json();
    }
  };
}
