import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { ScheduledDeliveryRetry } from '../lib/delivery-retry.js';
const minute = 60000;

test('persistent failures back off and preserve the final minute of the delivery window', async () => {
  const retry = new ScheduledDeliveryRetry(), attempts = [];
  for (let i = 0; i < 60; i++) {
    try { await retry.run('daily', async () => { attempts.push(i); throw Error('failed'); }, { now: i * minute, deadline: 60 * minute }); } catch {}
  }
  assert.deepEqual(attempts, [0, 1, 3, 7, 15, 30, 45, 59]);
  assert.equal(await retry.run('daily', () => { throw Error('outside window'); }, { now: 60 * minute, deadline: 60 * minute }), false);
});
test('success clears backoff and other report identities remain independent', async () => {
  const retry = new ScheduledDeliveryRetry();
  await assert.rejects(retry.run('a', async () => { throw Error('failed'); }, { now: 0 }));
  assert.equal(await retry.run('a', () => assert.fail('cooldown'), { now: 30000 }), false);
  assert.equal(await retry.run('b', async () => {}, { now: 30000 }), true);
  assert.equal(await retry.run('a', async () => {}, { now: minute }), true);
  assert.equal(retry.failures.size, 0);
});
test('short report windows retain their final minute and never extend past the configured window', async () => {
  const retry = new ScheduledDeliveryRetry(), attempts = [];
  for (let i = 0; i <= 5; i++) {
    try { await retry.run('morning', async () => { attempts.push(i); throw Error('failed'); }, { now: i * minute, deadline: 5 * minute }); } catch {}
  }
  assert.deepEqual(attempts, [0, 1, 3, 4]);
});
test('old failures expire and state remains bounded', async () => {
  const retry = new ScheduledDeliveryRetry();
  for (let i = 0; i < 1005; i++) try { await retry.run(String(i), async () => { throw Error('failed'); }, { now: 0 }); } catch {}
  assert.equal(retry.failures.size, 1000);
  await retry.run('healthy', async () => {}, { now: 121 * minute });
  assert.equal(retry.failures.size, 0);
});

const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const sendStart = source.indexOf('async function sendToChat(');
const send = source.slice(sendStart, source.indexOf('\nfunction warningTime(', sendStart));
const start = source.indexOf('  static async pushDaily() {');
const method = source.slice(start, source.lastIndexOf('\n}'));
function schedule({ morning = false, recoverAt = Infinity } = {}) {
  const base = Date.parse('2026-12-07T07:00:00+08:00'); let clock = base;
  const counters = { requests: 0, renders: 0, attempts: [], marked: 0, errors: 0 };
  const location = { name: '测试', latitude: 1, longitude: 2, timezone: 'Asia/Shanghai' };
  const sub = { botId: 'fixture-bot', type: 'private', targetId: 'fixture-chat', location, time: '07:00', lastSentDate: null };
  let preferences = { theme: 'ocean', defaultLocation: location, ...(morning ? { chat: { botId: sub.botId, type: sub.type, targetId: sub.targetId }, morningTime: '07:00' } : {}) };
  const fakeDate = class extends Date { static now() { return clock; } };
  const scope = {
    Date: fakeDate, scheduledDeliveryRetry: new ScheduledDeliveryRetry(),
    subscriptionKey: t => `${t.botId}:${t.type}:${t.targetId}`,
    store: { all: async () => morning ? [] : [sub], markSent: async (_, date) => { counters.marked++; sub.lastSentDate = date; } },
    preferencesStore: { all: async () => morning ? [preferences] : [], get: async () => preferences,
      set: async (_, patch) => { counters.marked++; preferences = { ...preferences, ...patch }; return preferences; } },
    settingsStore: { get: async () => ({ source: 'bing' }) },
    getWeather: async () => { counters.requests++; return { days: [{}] }; },
    getWeatherAlerts: async () => [], fetch: async () => assert.fail('network is stubbed'),
    localDateTime: () => ({ date: '2026-12-07', time: new Date(clock + 8 * 60 * minute).toISOString().slice(11, 16) }),
    imageOfWeather: async () => { counters.renders++; return 'image'; },
    imageOfInfo: async () => { counters.renders++; return 'image'; },
    weatherDescription: () => '晴', precipitationForecastText: () => '测试',
    segment: { image: value => value },
    Bot: { bots: { 'fixture-bot': {} }, sendFriendMsg: async () => {
      const tick = (clock - base) / minute; counters.attempts.push(tick);
      return tick >= recoverAt ? { message_id: ['fixture'], data: [{}], error: [] }
        : { message_id: [], data: [], error: [Error('expired')] };
    } },
    logger: { error: () => counters.errors++ },
  };
  const panel = vm.runInNewContext(`${send}\nclass WeatherPanel { static pushing = false; static lastAlertCheck = 0; ${method}\n}\nWeatherPanel`, scope);
  return { counters, sub, tick: async i => { clock = base + i * minute; await panel.pushDaily(); }, preferences: () => preferences };
}
test('real pushDaily avoids repeated downloads, renders and sends while QQBot reports failed delivery', async () => {
  const s = schedule(); for (let i = 0; i <= 60; i++) await s.tick(i);
  assert.deepEqual(s.counters.attempts, [0, 1, 3, 7, 15, 30, 45, 59]);
  assert.equal(s.counters.requests, 8); assert.equal(s.counters.renders, 8);
  assert.equal(s.counters.marked, 0); assert.equal(s.sub.lastSentDate, null);
});
test('real pushDaily retries after recovery and marks success exactly once', async () => {
  const s = schedule({ recoverAt: 2 }); for (let i = 0; i < 60; i++) await s.tick(i);
  assert.deepEqual(s.counters.attempts, [0, 1, 3]);
  assert.equal(s.counters.marked, 1); assert.equal(s.sub.lastSentDate, '2026-12-07');
});
test('healthy scheduled delivery keeps its original time and sends once', async () => {
  const s = schedule({ recoverAt: 0 }); await s.tick(0); await s.tick(1);
  assert.deepEqual(s.counters.attempts, [0]); assert.equal(s.counters.marked, 1);
});
test('real morning reports retain the five-minute window and confirmed-success marker', async () => {
  const s = schedule({ morning: true, recoverAt: 4 }); for (let i = 0; i <= 5; i++) await s.tick(i);
  assert.deepEqual(s.counters.attempts, [0, 1, 3, 4]);
  assert.equal(s.counters.marked, 1); assert.equal(s.preferences().lastMorningDate, '2026-12-07');
});
