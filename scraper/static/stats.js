'use strict';

let statsData;
let statsRequest = 0;
let statsController;
let statsGuild = '';
let statsGuildName;
const statsServerLookup = {servers: [], controller: null, append: true};
const contributorState = {offset: 0, more: true, busy: false, request: 0, peak: 1, controller: null};
const serverState = {offset: 0, more: true, busy: false, request: 0, peak: 1, controller: null};
const chartPalette = ['#8abde8', '#8dd8b0', '#c2b5ec', '#7c9fb8', '#68ab97', '#a39ac4'];

function initStats() {
  $('refreshStats').addEventListener('click', () => { loadStats(true); loadStatsServerOptions(); });
  $('statsRange').addEventListener('change', () => loadStats(false));
  $('timelineType').addEventListener('change', () => { if (statsData) renderStatsCharts(statsData); });
  $('serverChartType').addEventListener('change', () => { if (statsData) renderStatsCharts(statsData); });
  $('moreContributors').addEventListener('click', () => loadContributors(false));
  $('moreServers').addEventListener('click', () => loadServers(false));
  $('statsServer').addEventListener('change', event => selectStatsServer(event.target.value));
  $('moreStatsServers').addEventListener('click', () => loadStatsServerOptions(statsServerLookup.append));
  $('statsMessageSearch').addEventListener('submit', event => {
    event.preventDefault();
    statsDrilldown({q: $('statsMessageQuery').value.trim()}, true);
  });
  let lookupTimer;
  $('statsServerQuery').addEventListener('input', () => {
    clearTimeout(lookupTimer);
    statsServerLookup.controller?.abort();
    statsServerLookup.servers = [];
    $('moreStatsServers').hidden = true;
    renderStatsServerOptions();
    lookupTimer = setTimeout(loadStatsServerOptions, 220);
  });
  $('serverLeaderboard').addEventListener('scroll', () => {
    const list = $('serverLeaderboard');
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 80) loadServers(false);
  }, {passive: true});
  $('leaderboard').addEventListener('scroll', () => {
    const list = $('leaderboard');
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 80) loadContributors(false);
  }, {passive: true});
  let timer;
  $('contributorSearch').addEventListener('input', () => {
    clearTimeout(timer);
    contributorState.controller?.abort();
    ++contributorState.request;
    contributorState.busy = false;
    contributorState.more = false;
    timer = setTimeout(() => loadContributors(true), 220);
  });
  let serverTimer;
  $('serverSearch').addEventListener('input', () => {
    clearTimeout(serverTimer);
    serverState.controller?.abort();
    ++serverState.request;
    serverState.busy = false;
    serverState.more = false;
    serverTimer = setTimeout(() => loadServers(true), 220);
  });
}

function statsViewUrl() {
  const params = new URLSearchParams();
  if (statsGuild) params.set('stats_guild_id', statsGuild);
  return `${location.pathname}${statsGuild ? '?' + params : ''}#stats`;
}

function selectStatsServer(id) {
  const name = statsServerLookup.servers.find(server => server.guild_id === id)?.guild_name;
  setStatsScope(id, name);
  if (!id && $('statsServerQuery').value) {
    $('statsServerQuery').value = '';
    loadStatsServerOptions();
  }
  history.replaceState({view: 'stats'}, '', statsViewUrl());
  $('statsServer').focus();
  loadStats();
}

function statsScopeFromUrl() {
  return new URLSearchParams(location.search).get('stats_guild_id') || '';
}

function openStats() {
  setStatsScope(statsScopeFromUrl());
  loadStats();
  loadStatsServerOptions();
}

function setStatsScope(id, name) {
  if (id === statsGuild) return;
  statsGuild = id;
  statsGuildName = name;
  statsData = undefined;
  $('statsContent').hidden = true;
  $('statsMessageSearch').hidden = true;
  $('statsMessageQuery').value = '';
  $('contributorSearch').value = '';
  $('statsTitle').textContent = id ? 'Server statistics' : 'Archive statistics';
  $('statsTotalsTitle').textContent = id ? 'Server totals' : 'Archive totals';
  $('view-stats').classList.toggle('stats-scoped', !!id);
  document.querySelectorAll('[data-global-stats]').forEach(section => { section.hidden = !!id; });
  serverState.controller?.abort();
  ++serverState.request;
  serverState.busy = false;
  serverState.more = false;
  renderStatsServerOptions();
}

function renderStatsServerOptions() {
  const select = $('statsServer');
  const options = [new Option('All servers', '')];
  const servers = statsServerLookup.servers;
  if (statsGuild && !servers.some(server => server.guild_id === statsGuild)) {
    options.push(new Option(statsGuildName ? `${statsGuildName} · ${statsGuild}` : statsGuild, statsGuild));
  }
  for (const {guild_id, guild_name} of servers) {
    options.push(new Option(`${guild_name || 'Unknown server'} · ${guild_id}`, guild_id));
  }
  select.replaceChildren(...options);
  select.value = statsGuild;
}

async function loadStatsServerOptions(append = false) {
  statsServerLookup.controller?.abort();
  const controller = new AbortController();
  statsServerLookup.controller = controller;
  const button = $('moreStatsServers');
  button.disabled = true;
  const q = $('statsServerQuery').value.trim();
  const params = new URLSearchParams({q, offset: append ? statsServerLookup.servers.length : 0, limit: 50, include_empty: true});
  try {
    const data = await api(`/api/stats/servers?${params}`, {signal: controller.signal});
    if (controller.signal.aborted) return;
    statsServerLookup.servers = append ? statsServerLookup.servers.concat(data.servers) : data.servers;
    renderStatsServerOptions();
    const matches = statsServerLookup.servers.length;
    $('statsServerStatus').textContent = q
      ? (matches ? `${n(matches)} matching ${matches === 1 ? 'server' : 'servers'} loaded` : 'No matching servers')
      : '';
    statsServerLookup.append = true;
    button.textContent = 'load more';
    button.hidden = !data.has_more;
  } catch (error) {
    if (controller.signal.aborted) return;
    statsServerLookup.append = append;
    $('statsServerStatus').textContent = 'Could not load the server selector.';
    button.textContent = 'retry';
    button.hidden = false;
  } finally {
    if (!controller.signal.aborted) button.disabled = false;
  }
}

async function loadStats(resetContributors = true) {
  statsController?.abort();
  statsController = new AbortController();
  const request = ++statsRequest;
  $('statsStatus').textContent = 'Loading archive statistics…';
  $('view-stats').setAttribute('aria-busy', 'true');
  if (resetContributors) {
    loadContributors(true);
    if (!statsGuild) loadServers(true);
  }
  const params = new URLSearchParams({days: $('statsRange').value});
  if (statsGuild) params.set('guild_id', statsGuild);
  try {
    const data = await api(`/api/stats?${params}`, {signal: statsController.signal});
    if (request !== statsRequest) return;
    statsData = data;
    for (const [id, key] of [['sTotal','total_messages'], ['sServers','total_servers'], ['sChannels','total_channels'], ['sUsers','total_users']]) {
      if (!(key in data)) continue;
      $(id).textContent = Intl.NumberFormat(undefined, {notation:'compact', maximumFractionDigits:1}).format(data[key]);
      $(id).title = n(data[key]);
    }
    if (statsGuild) {
      statsGuildName = data.guild_name;
      if (!statsServerLookup.servers.some(server => server.guild_id === statsGuild)) renderStatsServerOptions();
      $('statsMessageSearch').hidden = false;
    } else $('sDbSize').textContent = fmtBytes(data.db_size_bytes);
    $('statsContent').hidden = false;
    renderStatsCharts(data);
    $('statsStatus').textContent = typeof Chart === 'undefined' ? 'Charts could not load. The data tables below remain available.' : '';
  } catch (error) {
    if (error.name !== 'AbortError' && request === statsRequest) $('statsStatus').textContent = `Statistics unavailable: ${error.message}. Use refresh to retry.`;
  } finally {
    if (request === statsRequest) $('view-stats').removeAttribute('aria-busy');
  }
}

async function loadServers(reset = false) {
  if (statsGuild) return;
  if (!reset && (serverState.busy || !serverState.more)) return;
  if (reset) {
    serverState.controller?.abort();
    serverState.offset = 0; serverState.more = true;
    $('serverLeaderboard').replaceChildren(); $('serverLeaderboard').scrollTop = 0;
  }
  const request = ++serverState.request;
  serverState.busy = true;
  serverState.controller = new AbortController();
  $('moreServers').disabled = true;
  $('serverStatus').textContent = 'Loading servers…';
  const params = new URLSearchParams({offset: serverState.offset, limit: 50, q: $('serverSearch').value.trim()});
  try {
    const data = await api(`/api/stats/servers?${params}`, {signal: serverState.controller.signal});
    if (request !== serverState.request) return;
    if (reset) serverState.peak = data.servers[0]?.count || 1;
    data.servers.forEach((server, index) => {
      const row = ce('button', 'lb-item'); row.type = 'button';
      row.title = `View statistics for ${server.guild_name || server.guild_id}`;
      const share = data.total_messages ? 100 * server.count / data.total_messages : 0;
      const shareLabel = share > 0 && share < 0.1 ? '&lt;0.1%' : `${share.toFixed(1)}%`;
      row.innerHTML = `<span class="lb-rank">${n(serverState.offset + index + 1)}</span><span class="lb-info"><span class="lb-name">${esc(server.guild_name || 'Unknown server')}</span><span class="lb-uid">${esc(server.guild_id)}</span></span><span class="lb-bar-wrap" aria-hidden="true"><span class="lb-bar" style="display:block;width:${Math.min(100, 100 * server.count / serverState.peak)}%"></span></span><span class="lb-count">${n(server.count)}<small>${shareLabel} of archive</small></span>`;
      row.addEventListener('click', () => selectStatsServer(server.guild_id));
      $('serverLeaderboard').appendChild(row);
    });
    serverState.offset += data.servers.length;
    serverState.more = data.has_more;
    $('serverStatus').textContent = serverState.offset ? `${n(serverState.offset)} servers loaded${data.has_more ? ' · scroll for more' : ' · all shown'}` : 'No matching servers';
    $('moreServers').hidden = !data.has_more;
  } catch (error) {
    if (error.name !== 'AbortError' && request === serverState.request) {
      $('serverStatus').textContent = 'Could not load servers. Try again.';
      $('moreServers').hidden = false;
    }
  } finally {
    if (request === serverState.request) { serverState.busy = false; $('moreServers').disabled = false; }
  }
}

async function loadContributors(reset = false) {
  if (!reset && (contributorState.busy || !contributorState.more)) return;
  if (reset) {
    contributorState.controller?.abort();
    contributorState.offset = 0; contributorState.more = true;
    $('leaderboard').replaceChildren(); $('leaderboard').scrollTop = 0;
  }
  const request = ++contributorState.request;
  contributorState.busy = true;
  contributorState.controller = new AbortController();
  $('moreContributors').disabled = true;
  $('contributorStatus').textContent = 'Loading contributors…';
  const params = new URLSearchParams({offset: contributorState.offset, limit: 50, q: $('contributorSearch').value.trim()});
  if (statsGuild) params.set('guild_id', statsGuild);
  try {
    const data = await api(`/api/stats/contributors?${params}`, {signal: contributorState.controller.signal});
    if (request !== contributorState.request) return;
    if (reset) contributorState.peak = data.users[0]?.count || 1;
    data.users.forEach((user, index) => {
      const row = ce('button', 'lb-item'); row.type = 'button';
      row.title = `Search messages by ${user.author_name || user.author_id}`;
      row.innerHTML = `<span class="lb-rank">${n(contributorState.offset + index + 1)}</span><span class="lb-info"><span class="lb-name">${esc(user.author_name || 'Unknown author')}</span><span class="lb-uid">${esc(user.author_id)}</span></span><span class="lb-bar-wrap" aria-hidden="true"><span class="lb-bar" style="display:block;width:${Math.min(100, 100 * user.count / contributorState.peak)}%"></span></span><span class="lb-count">${n(user.count)}</span>`;
      row.addEventListener('click', () => statsDrilldown({author_id: user.author_id}));
      $('leaderboard').appendChild(row);
    });
    contributorState.offset += data.users.length;
    contributorState.more = data.has_more;
    $('contributorStatus').textContent = contributorState.offset ? `${n(contributorState.offset)} contributors loaded${data.has_more ? ' · scroll for more' : ' · all shown'}` : 'No matching contributors';
    $('moreContributors').hidden = !data.has_more;
  } catch (error) {
    if (error.name !== 'AbortError' && request === contributorState.request) {
      $('contributorStatus').textContent = 'Could not load contributors. Try again.';
      $('moreContributors').hidden = false;
    }
  } finally {
    if (request === contributorState.request) { contributorState.busy = false; $('moreContributors').disabled = false; }
  }
}

async function statsDrilldown(filters, showFilters = false) {
  if (statsGuild) {
    filters = {guild_id: statsGuild, ...filters};
  }
  for (const id of Object.values(searchFields)) { $(id).value = ''; $(id).setCustomValidity(''); $(id).removeAttribute('aria-invalid'); }
  for (const [key, value] of Object.entries(filters)) $(searchFields[key]).value = value;
  if (showFilters) {
    $('fGuild').value = [...S.guildMap].find(([, id]) => id === filters.guild_id)?.[0] || filters.guild_id;
  }
  populateChannelFilter(filters.guild_id || '');
  setFilterTrayExpanded(showFilters);
  await doSearch(1, !showFilters);
}

function renderStatsCharts(data) {
  if (data.messages_by_server) {
    const servers = data.messages_by_server;
    drawStatsChart('chartByServer', $('serverChartType').value, servers.map(row => row.guild_name || 'Direct messages'), servers.map(row => row.count), {
      horizontal: true, actions: servers.map(row => row.guild_id ? () => selectStatsServer(row.guild_id) : null),
    });
  }
  const channels = data.messages_by_channel;
  drawStatsChart('chartByChannel', 'bar', channels.map(row => `#${row.channel_name || row.channel_id}`), channels.map(row => row.count), {
    horizontal: true, actions: channels.map(row => () => statsDrilldown({channel_id: row.channel_id})),
  });
  const daily = new Map(data.messages_by_day.map(row => [row.date, row.count]));
  const dates = [];
  if (data.range_start && data.range_end) {
    for (let time = Date.parse(data.range_start + 'T00:00:00Z'); time <= Date.parse(data.range_end + 'T00:00:00Z'); time += 86400000) dates.push(new Date(time).toISOString().slice(0,10));
  }
  drawStatsChart('chartOverTime', $('timelineType').value, dates, dates.map(date => daily.get(date) || 0), {
    actions: dates.map(date => () => statsDrilldown({date_from:date, date_to:date})),
  });
  $('statsRangeLabel').textContent = data.range_end ? `${data.range_start} to ${data.range_end} · UTC · window ends at the latest archived message` : 'No messages indexed yet';
  const hours = new Map(data.messages_by_hour.map(row => [row.hour, row.count]));
  drawStatsChart('chartByHour', 'bar', Array.from({length:24}, (_,i) => `${String(i).padStart(2,'0')}:00`), Array.from({length:24},(_,i) => hours.get(i) || 0));
  drawStatsChart('chartByWeekday', 'bar', ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'], data.messages_by_weekday.map(row => row.count));
  const months = data.messages_by_month;
  drawStatsChart('chartByMonth', 'bar', months.map(row => row.month), months.map(row => row.count), {
    actions: months.map(row => () => {
      const [year, month] = row.month.split('-').map(Number);
      statsDrilldown({date_from: `${row.month}-01`, date_to:new Date(Date.UTC(year, month, 0)).toISOString().slice(0,10)});
    }),
  });
}

function drawStatsChart(id, type, labels, counts, {horizontal = false, actions = []} = {}) {
  const container = $(id + 'Data');
  const table = ce('table');
  table.innerHTML = '<thead><tr><th scope="col">Group</th><th scope="col">Messages</th></tr></thead>';
  const body = ce('tbody');
  labels.forEach((label, index) => {
    const row = ce('tr'), name = ce('td'), value = ce('td');
    if (actions[index]) {
      const button = ce('button','data-link'); button.type = 'button'; button.textContent = label;
      button.addEventListener('click', actions[index]); name.appendChild(button);
    } else name.textContent = label;
    value.textContent = n(counts[index]); row.append(name,value); body.appendChild(row);
  });
  table.appendChild(body); container.replaceChildren(table);
  if (!labels.length) container.textContent = 'No archived messages in this group.';
  if (typeof Chart === 'undefined') return;
  if (_charts[id]) _charts[id].destroy();
  const ring = type === 'doughnut';
  const axis = {border:{display:false},grid:{color:'#253a4e'},ticks:{color:'#aab9c8',font:{family:'Arial',size:11},maxTicksLimit:8},beginAtZero:true};
  const valueAxis = {...axis, ticks:{...axis.ticks,callback:value => Intl.NumberFormat(undefined,{notation:'compact'}).format(value)}};
  const labelAxis = {...axis, grid:{display:false},ticks:{...axis.ticks,callback:function(value){return truncate(String(this.getLabelForValue(value)),horizontal ? 18 : 12);}}};
  const options = {
    responsive:true, maintainAspectRatio:false, resizeDelay:60,
    animation: matchMedia('(prefers-reduced-motion: reduce)').matches ? false : {duration:280,easing:'easeOutQuart'},
    indexAxis: horizontal && !ring ? 'y' : 'x',
    interaction: {mode: ring ? 'nearest' : 'index', axis:horizontal && !ring ? 'y' : 'x',intersect: false},
    plugins:{legend:{display:ring,position:'bottom',labels:{color:'#aab9c8',boxWidth:12,padding:16}},tooltip:{backgroundColor:'#0e1624',titleColor:'#edf3f8',bodyColor:'#c1d3e2',borderColor:'#63778e',borderWidth:1,callbacks:{label:context => `${n(counts[context.dataIndex])} messages`}}},
    onClick: (_event, hits) => { if (hits.length) actions[hits[0].index]?.(); },
    onHover: (_event, hits, chart) => { chart.canvas.style.cursor = hits.length && actions[hits[0].index] ? 'pointer' : 'default'; },
  };
  if (!ring) options.scales = horizontal ? {x:valueAxis,y:labelAxis} : {x:labelAxis,y:valueAxis};
  _charts[id] = new Chart($(id), {type,data:{labels,datasets:[{
    label:'Messages',data:counts,
    backgroundColor:ring ? labels.map((_,i)=>chartPalette[i % chartPalette.length]) : type === 'line' ? '#8abde815' : '#8abde845',
    borderColor:ring ? '#0e1624' : id === 'chartByWeekday' ? '#8dd8b0' : '#8abde8',
    hoverBackgroundColor:'#c2b5ec',borderWidth:ring ? 3 : 1.5,borderRadius:0,borderSkipped:false,
    pointRadius:counts.length > 100 ? 0 : 2,pointHoverRadius:5,tension:.22,fill:type === 'line',
  }]},options});
}
