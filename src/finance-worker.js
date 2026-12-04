import { setTimeout as sleep } from 'node:timers/promises';
import { EventEmitter, once } from 'node:events';
import { advanceFinanceSubmission, dueFinanceBudget, enqueueFinanceBudget, failFinanceSubmission, financeSubmissions } from './finance-store.js';
import { submitFinanceRequest } from './finance-ipc.js';

const currency = new Intl.NumberFormat('ko-KR', {maximumFractionDigits:0});
const percent = new Intl.NumberFormat('ko-KR', {maximumFractionDigits:1});
const won = amount => amount !== 0 && amount % 10000 === 0
  ? `${currency.format(amount / 10000)}만 원` : `${currency.format(amount)}원`;

export function financeBudgetMessage(budget) {
  const {totalBudget, spent, usagePercent, remaining, dailyAllowance} = budget;
  if (![totalBudget, spent, remaining].every(Number.isFinite)) throw new Error('TAM 예산 응답 오류');
  const source = '\nTAM에 등록된 내역 기준';
  if (totalBudget <= 0) return '이번 달에 설정된 예산이 없어요.' + source;
  if (!Number.isFinite(usagePercent) || !Number.isFinite(dailyAllowance) || dailyAllowance < 0) throw new Error('TAM 예산 응답 오류');
  const summary = `이번 달 예산 총 ${won(totalBudget)} 중 ${won(spent)} 사용 (${percent.format(usagePercent)}%).`;
  if (remaining < 0) return `${summary} 예산을 ${won(-remaining)} 초과했어요.` + source;
  return `${summary} 남은 금액은 ${won(remaining)}이에요. 월말까지 하루 약 ${won(dailyAllowance)}씩 쓸 수 있어요.` + source;
}

async function processFinanceSubmissions(store, settings, signal) {
  let retry = false;
  for (const request of await financeSubmissions(store, settings.binding)) {
    if (signal.aborted) return false;
    const outcome = await submitFinanceRequest(settings.workerSocket, request,
      () => advanceFinanceSubmission(store, request, request.submission, 'submitting'), signal);
    if (signal.aborted) return false;
    switch (outcome) {
      case 'accepted':
        await advanceFinanceSubmission(store, request, 'submitting', 'accepted');
        break;
      case 'rejected':
        await failFinanceSubmission(store, request, outcome);
        break;
      case 'offline':
        if (request.submission === 'pending') await failFinanceSubmission(store, request, outcome);
        else retry = true;
        break;
      case 'uncertain':
        retry = true;
        break;
    }
  }
  return retry;
}

export function createFinanceSubmissionRunner(families, settings, signal) {
  const events = new EventEmitter();
  let notified = true;
  function notify() {
    notified = true;
    events.emit('work');
  }
  async function run() {
    let retry = false;
    while (!signal.aborted) {
      if (!notified) {
        const timer = retry ? setTimeout(notify, 3000) : undefined;
        try { await once(events, 'work', {signal}); }
        catch (error) { if (!signal.aborted) throw error; }
        finally { clearTimeout(timer); }
      }
      if (signal.aborted) break;
      notified = false;
      try {
        const family = await families.family(settings.chatId);
        retry = !!family?.active && await processFinanceSubmissions(families.store(family), settings, signal);
      } catch {
        retry = true;
        if (!signal.aborted) console.error('가계부 접수 상태 저장 보류.');
      }
    }
  }
  return {notify, run};
}

export async function processFinanceBudget(store, settings, api, signal) {
  const due = await dueFinanceBudget(store, settings);
  if (!due || signal?.aborted) return;
  const budget = await api.budget(due.day, signal);
  if (budget?.referenceDate !== due.day) return;
  await enqueueFinanceBudget(store, settings, due, financeBudgetMessage(budget));
}

export async function runFinanceBudget(families, settings, api, signal) {
  while (!signal.aborted) {
    try {
      const family = await families.family(settings.chatId);
      if (family?.active && !signal.aborted) await processFinanceBudget(families.store(family), settings, api, signal);
    } catch {
      if (!signal.aborted) console.error('가계부 예산 알림 처리 보류.');
    }
    await sleep(30000, undefined, {signal}).catch(() => {});
  }
}
