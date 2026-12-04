import { createHash } from 'node:crypto';
import { kst } from './time.js';

const requestPrefix = 'finance-request:';
const budgetPrefix = 'finance-budget:';
const scheduleKey = 'finance-schedule';

export async function saveFinanceAction(client, familyId, action) {
  if (action.request) {
    const request = action.request;
    await client.query('insert into assistant.runtime(family_id,key,value) values($1,$2,$3) on conflict do nothing',
      [familyId, requestPrefix + request.requestId, {...request, submission:'pending'}]);
    return;
  }
  await client.query('select id from assistant.families where id=$1 for update', [familyId]);
  await client.query(`insert into assistant.runtime(family_id,key,value) values($1,$2,$3)
    on conflict(family_id,key) do update set value=excluded.value`, [familyId, scheduleKey, action.schedule]);
  await client.query(`update assistant.deliveries set status='cancelled' where family_id=$1 and id like 'finance-budget:%'
    and (status='pending' or status='sending' and result->'progress'->>'inFlight'='false'
      and result->'progress'->'messageIds'='[]'::jsonb)`, [familyId]);
}

export async function financeSubmissions(store, binding) {
  return (await store.pool.query(`select value from assistant.runtime where family_id=$1
    and key like 'finance-request:%' and value->>'binding'=$2
    and value->>'submission' in ('pending','submitting') order by key`,
  [store.familyId, binding])).rows.map(row => row.value);
}

export async function advanceFinanceSubmission(store, request, from, to) {
  const changed = await store.pool.query(`update assistant.runtime set value=jsonb_set(value,'{submission}',to_jsonb($5::text))
    where family_id=$1 and key=$2 and value->>'binding'=$3 and value->>'submission'=$4`,
  [store.familyId, requestPrefix + request.requestId, request.binding, from, to]);
  return !!changed.rowCount;
}

function deliveryResult(chatId, text, finance, actor) {
  return { delivery:{ chatId, ...(actor && {actor}), content:[{type:'text', text}], finance },
    progress:{ messageIds:[], inFlight:false } };
}

const failureMessage = '가계부 조회 중 오류가 났어요.';

async function queueFinanceResult(client, familyId, request, state, text, receipt) {
  await client.query(`insert into assistant.deliveries(family_id,id,text,result) values($1,$2,$3,$4)
    on conflict(family_id,id) do nothing`, [familyId, 'finance-result:' + request.requestId, text,
    deliveryResult(request.chatId, text, {binding:request.binding}, request.actor)]);
  await client.query('update assistant.runtime set value=$3 where family_id=$1 and key=$2',
    [familyId, requestPrefix + request.requestId, {binding:request.binding, submission:state, receipt}]);
}

export async function failFinanceSubmission(store, request, outcome) {
  await store.tx(async client => {
    const {rows:[row]} = await client.query('select value from assistant.runtime where family_id=$1 and key=$2 for update',
      [store.familyId, requestPrefix + request.requestId]);
    const current = row?.value;
    const expected = outcome === 'offline' ? 'pending' : 'submitting';
    if (current?.binding !== request.binding || current.submission !== expected) return;
    const text = outcome === 'offline' ? '가계부 AI가 연결되지 않았어요.' : failureMessage;
    await queueFinanceResult(client, store.familyId, current, outcome, text);
  });
}

export async function receiveFinanceResult(store, binding, {requestId, status, answer}) {
  const receipt = createHash('sha256').update(JSON.stringify([status, answer])).digest('hex');
  return store.tx(async client => {
    const {rows:[row]} = await client.query('select value from assistant.runtime where family_id=$1 and key=$2 for update',
      [store.familyId, requestPrefix + requestId]);
    const request = row?.value;
    if (request?.binding !== binding) return 404;
    if (request.submission === 'finished') return request.receipt === receipt ? 204 : 409;
    if (!['submitting','accepted'].includes(request.submission)) return 409;
    await queueFinanceResult(client, store.familyId, request, 'finished', status === 'completed' ? answer : failureMessage, receipt);
    return 204;
  });
}

async function currentBudget(client, familyId, settings, lock) {
  const {rows:[family]} = await client.query(`select active,chat_id,settings->>'timeZone' as zone
    from assistant.families where id=$1${lock ? ' for update' : ''}`, [familyId]);
  if (!family?.active || family.chat_id !== settings.chatId) return null;
  const {rows:[row]} = await client.query('select value from assistant.runtime where family_id=$1 and key=$2',
    [familyId, scheduleKey]);
  const schedule = row?.value;
  if (!schedule?.time || schedule.binding !== settings.binding) return null;
  const local = kst(new Date(), family.zone ?? undefined);
  if (local.slice(11,16) < schedule.time) return null;
  return {day:local.slice(0,10), version:schedule.version, binding:schedule.binding};
}

export async function dueFinanceBudget(store, settings) {
  const due = await currentBudget(store.pool, store.familyId, settings, false);
  if (!due) return null;
  const {rows:[row]} = await store.pool.query('select status from assistant.deliveries where family_id=$1 and id=$2',
    [store.familyId, budgetPrefix + due.day]);
  return !row || row.status === 'cancelled' ? due : null;
}

function sameBudget(due, expected) {
  return due?.day === expected.day && due.version === expected.version;
}

export async function enqueueFinanceBudget(store, settings, due, text) {
  await store.tx(async client => {
    const current = await currentBudget(client, store.familyId, settings, true);
    if (!sameBudget(current, due)) return;
    await client.query(`insert into assistant.deliveries(family_id,id,text,result) values($1,$2,$3,$4)
      on conflict(family_id,id) do update set text=excluded.text,result=excluded.result,status='pending',next_attempt=now()
      where assistant.deliveries.status='cancelled'`, [store.familyId, budgetPrefix + due.day, text,
      deliveryResult(settings.chatId, text, due)]);
  });
}

export async function canStartFinanceBudget(client, familyId, delivery) {
  const current = await currentBudget(client, familyId, {chatId:delivery.chatId, binding:delivery.finance.binding}, true);
  return sameBudget(current, delivery.finance);
}
