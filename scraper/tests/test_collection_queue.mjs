// Run from the repository root with node --test scraper/tests/test_collection_queue.mjs.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createContext, runInContext, runInNewContext} from 'node:vm';
import test from 'node:test';

const create = runInNewContext(readFileSync(new URL('../static/collection-queue.js', import.meta.url), 'utf8') + '\ncreateCollectionQueue;');
const guild = {id: '10', name: 'Fixture'};
const channel = id => ({id, name: 'channel-' + id});
const source = id => ({...channel(id), guild_id: guild.id, guild_name: guild.name});
const ids = items => Array.from(items, item => item.id);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve = yes; reject = no;});
  return {promise, resolve, reject};
};

function buttonFixture() {
  const elements = new Map();
  function element() {
    const handlers = new Map(), selectors = new Map(), attrs = new Map();
    return {
      value: '', style: {}, dataset: {}, children: [], classList: {add() {}, toggle() {}, contains() { return false; }},
      addEventListener(type, handler) { handlers.set(type, handler); },
      click() { if (!this.disabled) handlers.get('click')?.(); },
      querySelector(selector) {
        if (selector === 'strong') return this.children[1];
        const row = selector.match(/^\[data-index="(\d+)"\]$/);
        if (row) return this.children.find(child => child.dataset.index === Number(row[1]));
        if (!selectors.has(selector)) selectors.set(selector, element());
        return selectors.get(selector);
      },
      querySelectorAll() { return []; },
      setAttribute(name, value) { attrs.set(name, value); },
      getAttribute(name) { return attrs.get(name) ?? null; },
      after() {},
      set innerHTML(_) { this.replaceChildren(); },
      replaceChildren() { this.children = []; },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.append(node); },
    };
  }
  const byId = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const initial = [source('20'), source('21')];
  const activeResponse = deferred(), scanned = deferred(), requests = [], streams = [];
  const context = createContext({
    document: {body: element(), getElementById: byId, createElement: element, querySelectorAll: () => [], addEventListener() {}},
    performance, clearTimeout, URLSearchParams, SearchPages: class {},
    sessionStorage: {getItem() {}, setItem() {}, removeItem() {}},
    EventSource: class {
      constructor(url) { this.url = url; streams.push(this); }
      send(event) { if (!this.closed) this.onmessage({data: JSON.stringify(event)}); }
      close() { this.closed = true; }
    },
    async fetch(url, {method, body}) {
      const channels = body ? JSON.parse(body).channels : undefined;
      requests.push({url, method, channels});
      let payload;
      if (url === '/api/scrape/active') payload = await activeResponse.promise;
      else if (url === '/api/invites/status') payload = {job: null};
      else if (url === '/api/guilds/10/channels?include_threads=true') payload = await scanned.promise;
      else if (url === '/api/scrape/active/append') payload = {channels: [...initial, ...channels]};
      else if (url === '/api/search/filters?include_users=false') payload = {guilds: [], channels: [], total_messages: 7};
      else throw new Error(`Unexpected request ${method} ${url}`);
      return {ok: true, json: async () => payload};
    },
  });
  for (const file of ['collection-queue.js', 'app.js', 'collection.js']) {
    runInContext(readFileSync(new URL(`../static/${file}`, import.meta.url), 'utf8'), context);
  }
  const restoring = runInContext("S.guild = {id: '10', name: 'Fixture'}; renderQueue(); const restoring = restoreScrape(); initCollectionAutomation(); restoring;", context);
  return {byId, initial, activeResponse, scanned, requests, streams, context, restoring};
}

async function checkActiveAppend({delayed, paused}) {
  const {byId, initial, activeResponse, scanned, requests, streams, context, restoring} = buttonFixture();
  const showActive = async () => {
    activeResponse.resolve([{job_id: 'active', channels: initial, limit: 0, break_seconds: 0}]);
    await restoring;
    streams[0].send({type: 'snapshot', channels: initial, index: 1, total_messages: 7, completed: 0,
      rows: [{type: 'progress', messages: 7}, {}], paused, break_seconds: 0});
  };
  if (!delayed) await showActive();
  assert.equal(byId('scanServer').disabled, false);
  byId('scanServer').click();
  scanned.resolve([channel('21'), channel('40'), channel('40'), channel('41'), {id: '42', name: 'Bot log'}]);
  if (delayed) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(byId('queueCount').textContent, 3);
    assert.equal(requests.filter(({method}) => method === 'POST').length, 0);
    await showActive();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(byId('queueCount').textContent, 4);
  assert.deepEqual(Array.from(runInContext('collectionQueue.view().sources', context), item => item.id), ['20', '21', '40', '41']);
  assert.deepEqual(requests.filter(({method}) => method === 'POST').map(({url, channels}) => [url, ids(channels)]),
    [['/api/scrape/active/append', ['40', '41']]]);
  assert.match(byId('scanStatus').textContent, /Added to the current scrape/);
  assert.equal(byId('queueProgressRows').children.length, 4);
  assert.equal(byId('queueProgressRows').children[0].children[1].textContent, '7 saved');
  assert.equal(byId('pauseQueueScrape').textContent, paused ? 'resume scraping' : 'pause scraping');
  streams[0].send({type: 'channels_appended', channels: [...initial, source('40'), source('41')]});
  assert.equal(byId('queueProgressRows').children.length, 4);
  if (paused) streams[0].send({type: 'resumed', break_seconds: 0});
  streams[0].send({type: 'channel_start', index: 3, channel: 'channel-40'});
  streams[0].send({type: 'progress', messages: 1, total_messages: 8});
  assert.equal(byId('queueProgressRows').children[2].children[1].textContent, '1 messages');
  assert.match(byId('queueProgressSummary').textContent, /4 queued channels/);
  streams[0].send({type: 'complete', total_messages: 8, channels: 4, failed_channels: 0});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(byId('queueCount').textContent, 0);
  assert.equal(requests.filter(({method}) => method === 'POST').length, 1);
}

test('Scan and Scrape immediately queues new channels in order while a scrape is active', () =>
  checkActiveAppend({delayed: false, paused: true}));

for (const paused of [false, true]) {
  test(`Scan and Scrape appends after delayed recovery of a ${paused ? 'paused' : 'running'} scrape`, () =>
    checkActiveAppend({delayed: true, paused}));
}

for (const terminal of [false, true]) {
  test(`progress reconnects after a missed append before the ${terminal ? 'completion' : 'next channel'} event`, async () => {
    const {byId, initial, activeResponse, requests, streams, restoring} = buttonFixture();
    activeResponse.resolve([{job_id: 'active', channels: initial, limit: 0, break_seconds: 0}]);
    await restoring;
    const [staleStream] = streams;
    staleStream.send({type: 'snapshot', channels: initial, index: 2, total_messages: 7, completed: 1,
      rows: [{messages: 7}, {}], paused: false, pause_requested: !terminal, break_seconds: 0});
    const complete = {type: 'complete', total_messages: terminal ? 9 : 10, channels: 4, failed_channels: 0};

    // The append announcement was lost on this tab. In the terminal case
    // the channel-start events were also lost before completion arrived.
    staleStream.send(terminal ? complete : {type: 'channel_start', index: 3, total: 4, channel: 'channel-40'});
    assert.equal(staleStream.closed, true);
    assert.equal(streams.length, 2);
    assert.equal(streams[1].url, staleStream.url);
    assert.equal(byId('pauseQueueScrape').disabled, !terminal);
    assert.equal(byId('queueCount').textContent, 2);

    const channels = [...initial, source('40'), source('41')];
    streams[1].send({type: 'snapshot', channels, index: terminal ? 4 : 3, total_messages: 9,
      completed: terminal ? 4 : 2, rows: [{messages: 7}, {messages: 1}, {messages: 1}, {}],
      paused: !terminal, break_seconds: 0});
    assert.equal(byId('queueCount').textContent, 4);
    assert.equal(byId('queueProgressRows').children[2].children[1].textContent, '1 saved');
    if (!terminal) {
      assert.equal(byId('pauseQueueScrape').textContent, 'resume scraping');
      streams[1].send({type: 'resumed', break_seconds: 0});
      streams[1].send({type: 'progress', channel: 'channel-40', messages: 2, total_messages: 10});
      assert.equal(byId('queueProgressRows').children[2].children[1].textContent, '2 messages');
    }
    streams[1].send(complete);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(byId('queueCount').textContent, 0);
    assert.equal(streams.length, 2);
    assert.equal(requests.filter(({method}) => method === 'POST').length, 0);
  });
}

async function fixture(appendBatch) {
  const starts = [];
  const queue = create({startBatch: async items => {starts.push(items);}, appendBatch, changed() {}});
  await queue.recover(async () => null);
  return {queue, starts};
}

for (const extra of [[], [channel('41')]]) {
  test(`a failed append can be retried ${extra.length ? 'with new results' : 'with the same results'}`, async () => {
    const calls = [];
    const {queue, starts} = await fixture(async items => {
      calls.push(ids(items));
      if (calls.length === 1) throw new Error('synthetic append failure');
      queue.updateActive([...queue.view().active, ...items]);
      return true;
    });
    await queue.scan(guild, async () => [channel('20')]);
    assert.equal((await queue.scan(guild, async () => [channel('40')])).state, 'append_failed');
    assert.deepEqual(ids(queue.view().pending), ['40']);
    assert.equal((await queue.scan(guild, async () => [channel('40'), ...extra])).state, 'appended');
    const pending = ['40', ...ids(extra)];
    assert.deepEqual(calls, [['40'], pending]);
    assert.deepEqual(ids(queue.view().active), ['20', ...pending]);
    await queue.finish(true);
    assert.equal(starts.length, 1);
    assert.deepEqual(ids(queue.view().sources), []);
  });
}

test('a scrape that finishes during append releases the pending batch once', async () => {
  const append = deferred(), entered = deferred();
  const {queue, starts} = await fixture(() => {entered.resolve(); return append.promise;});
  await queue.scan(guild, async () => [channel('20')]);
  const scan = queue.scan(guild, async () => [channel('40')]);
  await entered.promise;
  await queue.finish(true);
  append.resolve(false);
  await scan;
  assert.deepEqual(starts.map(ids), [['20'], ['40']]);
});

test('undo restores an idle queue once and cannot overwrite later queue changes', async () => {
  const {queue} = await fixture();
  queue.toggle(source('20'));
  queue.toggle(source('21'));
  const undo = queue.clear();
  assert.deepEqual(ids(queue.view().sources), []);
  assert.equal(undo(), true);
  assert.deepEqual(ids(queue.view().sources), ['20', '21']);
  assert.equal(undo(), false);
  const stale = queue.clear();
  queue.toggle(source('30'));
  assert.equal(stale(), false);
  assert.deepEqual(ids(queue.view().sources), ['30']);
});

test('manual/scanned acceptance deduplicates stable IDs, preserves names and allows manual bots', async () => {
  const {queue, starts} = await fixture();
  queue.toggle({...source('24'), name: 'RoBOT-commands'});
  queue.toggle({...source(20), name: 'manual name'});
  const result = await queue.scan(guild, async () => [channel('20'), channel('20'), channel('21'), {id: '24', name: 'RoBOT-commands'}]);
  assert.equal(result.added, 1);
  assert.equal(result.skipped, 1);
  assert.equal(starts.length, 1);
  assert.deepEqual(ids(starts[0]), ['24', '20', '21']);
  assert.equal(starts[0][1].name, 'manual name');
  assert.equal(starts[0][0].guild_name, guild.name);
});

test('later scans cannot mutate the active batch and successful completion removes only that batch', async () => {
  const {queue, starts} = await fixture();
  await queue.scan(guild, async () => [channel('20')]);
  const active = queue.view().active;
  assert.throws(() => {active[0].name = 'changed';}, TypeError);
  assert.throws(() => {queue.view().sources.push(source('99'));}, {name: 'TypeError'});
  await queue.scan({id: '11', name: 'Second'}, async () => [channel('40')]);
  queue.remove('20'); queue.toggle(source('50'));
  assert.deepEqual(ids(active), ['20']);
  assert.deepEqual(ids(queue.view().pending), ['40']);
  await queue.finish(true);
  assert.equal(starts.length, 2);
  assert.deepEqual(ids(starts[1]), ['40']);
  assert.deepEqual(ids(queue.view().sources), ['40']);
  await queue.finish(true);
  assert.equal(queue.view().sources.length, 0);
});

for (const action of ['stop', 'clear']) {
  test(`scan completion after ${action} accepts sources without automatically starting`, async () => {
    const {queue, starts} = await fixture();
    queue.toggle(source('manual'));
    const load = deferred();
    const scan = queue.scan(guild, () => load.promise);
    queue[action]();
    load.resolve([channel('20')]);
    assert.equal((await scan).state, 'suspended');
    assert.deepEqual(ids(queue.view().sources), action === 'clear' ? ['20'] : ['manual', '20']);
    assert.equal(starts.length, 0);
    await queue.start();
    assert.equal(starts.length, 1);
  });
  test(`${action} during an active batch prevents a late scan from restarting after completion`, async () => {
    const {queue, starts} = await fixture();
    await queue.scan(guild, async () => [channel('20')]);
    const load = deferred();
    const scan = queue.scan({id: '11', name: 'Second'}, () => load.promise);
    queue[action]();
    await queue.finish(true);
    load.resolve([channel('40')]);
    assert.equal((await scan).state, 'suspended');
    assert.equal(starts.length, 1);
    assert.deepEqual(ids(queue.view().sources), ['40']);
  });
}

test('account changes reject old results and block starts while the settings request is in flight', async () => {
  const {queue, starts} = await fixture();
  const load = deferred(), settings = deferred();
  queue.toggle(source('manual'));
  const scan = queue.scan(guild, () => load.promise);
  const change = queue.changeAccount(() => settings.promise);
  assert.equal(await queue.start(), false);
  assert.equal((await queue.scan(guild, async () => [channel('wrong-account')])).state, 'ignored');
  load.resolve([channel('old-account')]);
  assert.equal((await scan).state, 'stale');
  settings.resolve(); await change;
  assert.equal(starts.length, 0);
  assert.equal(queue.view().sources.length, 0);
  await queue.scan(guild, async () => [channel('new-account')]);
  assert.deepEqual(ids(starts[0]), ['new-account']);
});

test('an old scan cannot remove the new account scan for the same server', async () => {
  const {queue} = await fixture();
  const oldLoad = deferred(), newLoad = deferred();
  const oldScan = queue.scan(guild, () => oldLoad.promise);
  await queue.changeAccount(async () => {});
  const newScan = queue.scan(guild, () => newLoad.promise);
  oldLoad.resolve([channel('old')]); await oldScan;
  assert.deepEqual(ids(queue.view().scanning.map(id => ({id}))), ['10']);
  newLoad.resolve([channel('new')]); await newScan;
  assert.deepEqual(ids(queue.view().sources), ['new']);
});

test('overlapping account changes only release starts when the newest one finishes', async () => {
  const {queue, starts} = await fixture();
  const first = deferred(), second = deferred();
  const one = queue.changeAccount(() => first.promise);
  const two = queue.changeAccount(() => second.promise);
  first.resolve(); await one;
  assert.equal((await queue.scan(guild, async () => [channel('wrong')])).state, 'ignored');
  second.resolve(); await two;
  await queue.scan(guild, async () => [channel('right')]);
  assert.deepEqual(ids(starts[0]), ['right']);
});

test('account changes retain the server-owned active batch and discard only pending work', async () => {
  const {queue, starts} = await fixture();
  await queue.scan(guild, async () => [channel('20')]);
  await queue.scan({id: '11', name: 'Second'}, async () => [channel('40')]);
  await queue.changeAccount(async () => {});
  assert.deepEqual(ids(queue.view().active), ['20']);
  assert.deepEqual(ids(queue.view().sources), ['20']);
  await queue.finish(true);
  assert.equal(starts.length, 1);
});

test('removing all saved accounts clears stale sources while retaining progress until server cancellation', async () => {
  const {queue, starts} = await fixture();
  await queue.scan(guild, async () => [channel('20')]);
  await queue.changeAccount(async () => {}, {removed: true});
  assert.deepEqual(ids(queue.view().active), ['20']);
  assert.equal(queue.view().sources.length, 0);
  await queue.finish(false);
  assert.equal(queue.view().sources.length, 0);
  assert.equal(starts.length, 1);
});

test('failed token removal retains the active batch for a stopped/error retry', async () => {
  const {queue} = await fixture();
  await queue.scan(guild, async () => [channel('20')]);
  await assert.rejects(queue.changeAccount(async () => {throw new Error('removal failure');}, {removed: true}), /removal failure/);
  await queue.finish(false);
  assert.deepEqual(ids(queue.view().sources), ['20']);
});

test('failed token removal preserves idle manually queued sources', async () => {
  const {queue, starts} = await fixture();
  queue.toggle(source('20'));
  await assert.rejects(queue.changeAccount(async () => {throw new Error('busy');}, {removed: true}), /busy/);
  assert.deepEqual(ids(queue.view().sources), ['20']);
  assert.equal(starts.length, 0);
});

test('account mutation waits for an already-reserved start to bind its original saved account', async () => {
  const request = deferred(), events = [];
  const queue = create({startBatch: async () => {events.push('start'); await request.promise; events.push('bound');}, changed() {}});
  await queue.recover(async () => null);
  queue.toggle(source('20'));
  const start = queue.start();
  const change = queue.changeAccount(async () => {events.push('account');});
  await Promise.resolve();
  assert.deepEqual(events, ['start']);
  request.resolve(); await Promise.all([start, change]);
  assert.deepEqual(events, ['start', 'bound', 'account']);
});

test('rapid account mutations cannot complete out of order or release starts over an older request', async () => {
  const {queue, starts} = await fixture();
  const first = deferred(), second = deferred(), events = [];
  const one = queue.changeAccount(async () => {events.push('first-start'); await first.promise; events.push('first-end');});
  const two = queue.changeAccount(async () => {events.push('second-start'); await second.promise; events.push('second-end');});
  second.resolve();
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(events, ['first-start']);
  assert.equal((await queue.scan(guild, async () => [channel('wrong')])).state, 'ignored');
  first.resolve(); await Promise.all([one, two]);
  assert.deepEqual(events, ['first-start', 'first-end', 'second-start', 'second-end']);
  await queue.scan(guild, async () => [channel('right')]);
  assert.deepEqual(ids(starts[0]), ['right']);
});

test('a failed account mutation does not strand a newer account change or release it early', async () => {
  const {queue} = await fixture();
  const next = deferred();
  const one = queue.changeAccount(async () => {throw new Error('settings failure');});
  const two = queue.changeAccount(() => next.promise);
  await assert.rejects(one, /settings failure/);
  assert.equal((await queue.scan(guild, async () => [channel('wrong')])).state, 'ignored');
  next.resolve(); await two;
  await queue.scan(guild, async () => [channel('right')]);
  assert.deepEqual(ids(queue.view().active), ['right']);
});

for (const scanFirst of [true, false]) {
  test(`batch completion and another scan resolving in ${scanFirst ? 'scan-first' : 'finish-first'} order starts once`, async () => {
    const {queue, starts} = await fixture();
    await queue.scan(guild, async () => [channel('20')]);
    const load = deferred();
    const scan = queue.scan({id: '11', name: 'Second'}, () => load.promise);
    if (scanFirst) { load.resolve([channel('40')]); await scan; await queue.finish(true); }
    else { await queue.finish(true); load.resolve([channel('40')]); await scan; }
    assert.equal(starts.length, 2);
    assert.deepEqual(ids(starts[1]), ['40']);
    await queue.start();
    assert.equal(starts.length, 2);
  });
}

test('multiple server scans accepted together reserve starts synchronously without losing sources', async () => {
  const {queue, starts} = await fixture();
  const first = deferred(), second = deferred();
  const one = queue.scan(guild, () => first.promise);
  const two = queue.scan({id: '11', name: 'Second'}, () => second.promise);
  assert.equal((await queue.scan(guild, async () => [])).state, 'ignored');
  first.resolve([channel('20')]); second.resolve([channel('40')]);
  await Promise.all([one, two]);
  assert.equal(starts.length, 1);
  await queue.finish(true);
  assert.equal(starts.length, 2);
  assert.deepEqual(ids(starts[1]), ['40']);
});

test('scrape failure preserves work and suspends scans still in flight, then manual retry succeeds', async () => {
  const {queue, starts} = await fixture();
  await queue.scan(guild, async () => [channel('20')]);
  await queue.scan({id: '11', name: 'Second'}, async () => [channel('40')]);
  const load = deferred();
  const scan = queue.scan({id: '12', name: 'Third'}, () => load.promise);
  await queue.finish(false);
  load.resolve([channel('50')]);
  assert.equal((await scan).state, 'suspended');
  assert.equal(starts.length, 1);
  assert.deepEqual(ids(queue.view().sources), ['20', '40', '50']);
  await queue.start();
  await queue.finish(true);
  assert.equal(starts.length, 2);
  assert.equal(queue.view().sources.length, 0);
});

test('a failed scan preserves manually queued work without starting a partial scrape', async () => {
  const {queue, starts} = await fixture();
  queue.toggle(source('manual'));
  assert.equal((await queue.scan(guild, async () => null)).state, 'failed');
  assert.equal(starts.length, 0);
  assert.deepEqual(ids(queue.view().sources), ['manual']);
});

test('DM cleanup blocks starts and releases accepted collection work on completion', async () => {
  const {queue, starts} = await fixture();
  assert.equal(queue.beginOtherJob(), true);
  await queue.scan(guild, async () => [channel('20')]);
  assert.equal(await queue.start(), false);
  assert.equal(starts.length, 0);
  await queue.finishOtherJob();
  assert.equal(starts.length, 1);
  assert.equal(queue.beginOtherJob(), false);
});

test('stop during DM cleanup suspends late scans when cleanup releases its reservation', async () => {
  const {queue, starts} = await fixture();
  queue.beginOtherJob();
  const load = deferred();
  const scan = queue.scan(guild, () => load.promise);
  queue.stop(); load.resolve([channel('20')]); await scan;
  await queue.finishOtherJob();
  assert.equal(starts.length, 0);
  assert.deepEqual(ids(queue.view().sources), ['20']);
});

test('server recovery blocks starts, reconstructs its active batch and keeps later pending sources', async () => {
  const starts = [], snapshot = deferred();
  const queue = create({startBatch: async items => {starts.push(items);}, changed() {}});
  const recovery = queue.recover(() => snapshot.promise);
  queue.toggle(source('manual'));
  const scan = queue.scan(guild, async () => [channel('40')]);
  assert.equal(await queue.start(), false);
  assert.equal(queue.beginOtherJob(), false);
  snapshot.resolve({channels: [source('20')], paused: true, needs_account: true});
  await Promise.all([recovery, scan]);
  assert.equal(starts.length, 0);
  assert.deepEqual(ids(queue.view().active), ['20']);
  assert.deepEqual(ids(queue.view().pending), ['manual', '40']);
  assert.equal(await queue.start(), false);
  await queue.finish(true);
  assert.equal(starts.length, 1);
  assert.deepEqual(ids(starts[0]), ['manual', '40']);
});

test('a duplicate-only scan during recovery does not start manually queued work', async () => {
  const starts = [], appends = [], snapshot = deferred();
  const queue = create({
    startBatch: async items => {starts.push(items);},
    appendBatch: async items => {appends.push(items);},
    changed() {},
  });
  const recovery = queue.recover(() => snapshot.promise);
  queue.toggle(source('manual'));
  const scan = queue.scan(guild, async () => [channel('20'), channel('20')]);
  await Promise.resolve();
  snapshot.resolve({channels: [source('20')]});
  await recovery;
  assert.equal((await scan).added, 0);
  assert.equal(appends.length, 0);
  await queue.finish(true);
  assert.equal(starts.length, 0);
  assert.deepEqual(ids(queue.view().sources), ['manual']);
});

test('recovery with no job releases a scan once, while failed recovery keeps starts blocked', async () => {
  const starts = [], snapshot = deferred();
  const queue = create({startBatch: async items => {starts.push(items);}, changed() {}});
  const recovery = queue.recover(() => snapshot.promise);
  const scan = queue.scan(guild, async () => [channel('20')]);
  await Promise.resolve();
  snapshot.resolve(null);
  await Promise.all([recovery, scan]);
  assert.equal(starts.length, 1);
  const offline = deferred();
  const failed = create({startBatch: async items => {starts.push(items);}, changed() {}});
  const failedRecovery = assert.rejects(failed.recover(() => offline.promise), /offline/);
  const kept = failed.scan(guild, async () => [channel('40')]);
  await Promise.resolve();
  offline.reject(new Error('offline'));
  await failedRecovery;
  assert.equal((await kept).state, 'waiting');
  assert.deepEqual(ids(failed.view().sources), ['40']);
  assert.equal(await failed.start(), false);
  assert.equal(starts.length, 1);
});

test('invite results can be dismissed locally and are empty after reopening', async () => {
  const {byId, context} = buttonFixture();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  const entries = [
    {code: 'joined-code', guild_name: 'Joined guild', status: 'joined', message: 'Joined'},
    {code: 'failed-code', status: 'failed', message: 'Unavailable'},
    {code: 'pending-code', status: 'pending', message: 'Waiting'},
  ];
  const job = {id: 'fixture/job', items: entries, running: false, message: 'Stopped'};
  const calls = [];
  context.inviteFixture = job;
  context.dismissFixture = async (url, options) => {
    calls.push({url, ...options});
    job.items = job.items.filter(item => item.code !== options.body.code);
    return {job};
  };
  runInContext('api = dismissFixture; inviteJoined = 1; renderInvites(inviteFixture);', context);
  const rows = byId('inviteResults');
  const name = i => rows.children[i].children[0];
  assert.match(name(0).getAttribute('aria-label'), /Remove Joined guild/);
  assert.match(name(1).getAttribute('aria-label'), /Remove failed-code/);
  assert.equal(name(2).getAttribute('aria-label'), null);
  name(2).click();
  assert.equal(calls.length, 0);
  name(0).click();
  await flush();
  name(0).click();
  await flush();
  assert.deepEqual(calls.map(call => [call.url, call.method, call.body.code]), [
    ['/api/invites/fixture%2Fjob/dismiss', 'POST', 'joined-code'],
    ['/api/invites/fixture%2Fjob/dismiss', 'POST', 'failed-code'],
  ]);
  assert.equal(rows.children.length, 1);
  runInContext('api = async () => ({job: null});', context);
  await runInContext('refreshInvites();', context);
  assert.equal(rows.children.length, 0);
  assert.equal(rows.hidden, true);
  assert.equal(byId('inviteStatus').textContent, '');
});
