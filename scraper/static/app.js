'use strict';

// ── State ────────────────────────────────────────────────────
const S = {
  guilds:        [],
  guild:         null,
  guildLoad:     null,
  channelViewRevision: 0,
  accountRevision: 0,
  activeJobId:   null,
  activeJobKind: null,
  scrapeRun:     null,
  scrapePaused:  false,
  searchPage:    1,
  filterChans:   [],
  liveChannels:  new Set(),
  liveES:        null,
  // filter resolution maps: display text → id
  guildMap:      new Map(),
  channelMap:    new Map(),
  userMap:       new Map(),
};

const collectionQueue = createCollectionQueue({startBatch: executeScrape, appendBatch: appendScrapeChannels, changed: renderQueue});

// Chart.js instances — destroyed before re-render
const _charts = {};

// ── Boot ─────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  initNav();
  initCommands();
  initSettings();
  initQueue();
  restoreScrape();
  initCollectionAutomation();
  initSearch();
  initModal();
  initExportModal();
  initLive();
  initStats();
  initCounterSizing();
  initDialogFocus();
  boot();
  connectDiscord({automatic: true});
});

function initCounterSizing() {
  const fit = () => document.querySelectorAll('.index-number').forEach(number => {
    if (!number.clientWidth) return;
    number.style.fontSize = '';
    const available = number.parentElement.clientWidth - 2 * parseFloat(getComputedStyle(number.parentElement).paddingLeft);
    if (number.scrollWidth > available) number.style.fontSize = `${parseFloat(getComputedStyle(number).fontSize) * available / number.scrollWidth}px`;
  });
  const observer = new ResizeObserver(() => requestAnimationFrame(fit));
  document.querySelectorAll('.index-stat').forEach(panel => observer.observe(panel));
  new MutationObserver(fit).observe($('homeMessages'), {childList:true});
  new MutationObserver(fit).observe($('homeServers'), {childList:true});
}

function initDialogFocus() {
  for (const id of ['modalBg', 'exportModalBg']) {
    const overlay = $(id), dialog = overlay.querySelector('.modal');
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.tabIndex = -1;
    dialog.setAttribute('aria-label', id === 'modalBg' ? 'Collection progress' : 'Export conversation');
    let previousFocus;
    new MutationObserver(() => {
      if (overlay.classList.contains('visible')) {
        previousFocus = document.activeElement;
        (dialog.querySelector('button:not(:disabled)') || dialog).focus();
      } else if (previousFocus?.isConnected) previousFocus.focus();
    }).observe(overlay, {attributes:true, attributeFilter:['class']});
    dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') { overlay.classList.remove('visible'); return; }
      if (event.key !== 'Tab') return;
      const targets = [...dialog.querySelectorAll('button,input,textarea')].filter(el => !el.disabled && el.getClientRects().length);
      if (!targets.length) { event.preventDefault(); dialog.focus(); return; }
      if (event.shiftKey && document.activeElement === targets[0]) { event.preventDefault(); targets.at(-1).focus(); }
      else if (!event.shiftKey && document.activeElement === targets.at(-1)) { event.preventDefault(); targets[0].focus(); }
    });
  }
}

async function boot() {
  await loadSearchFilters();
  await switchView(location.hash.slice(1) || 'browse', true, false);
  if (activeView === 'browse') await restoreBrowse();
}

function initNav() {
  document.querySelectorAll('.tab').forEach(t =>
    t.addEventListener('click', () => navigateView(t.dataset.view))
  );
  const restoreView = event => {
    const name = location.hash.slice(1) || 'browse';
    const changed = name !== activeView;
    if (changed || (name === 'stats' && statsScopeFromUrl() !== statsGuild)) switchView(name, false);
    // A traversal can also fire hashchange after popstate has restored the view.
    if (name === 'browse' && (changed || event.type === 'popstate')) restoreBrowse();
  };
  window.addEventListener('popstate', restoreView);
  window.addEventListener('hashchange', restoreView);
  $('connectDiscord').addEventListener('click', () => connectDiscord());
  $('collectionSearch').addEventListener('input', filterCollection);
  document.querySelectorAll('[data-source]').forEach(button => {
    button.addEventListener('click', () => switchSource(button.dataset.source));
    button.addEventListener('keydown', event => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const source = event.key === 'Home' ? 'channels' : event.key === 'End' ? 'dms' : button.dataset.source === 'channels' ? 'dms' : 'channels';
      switchSource(source); document.querySelector(`[data-source="${source}"]`).focus();
    });
  });
  $('showScrapeProgress').addEventListener('click', () => $('modalBg').classList.add('visible'));
}

let lastBrowseUrl;
function navigateView(name) {
  if (activeView !== name) {
    if (activeView === 'browse') lastBrowseUrl = `${location.pathname}${location.search}#browse`;
    const url = name === 'stats' ? statsViewUrl() : name === 'browse' && lastBrowseUrl
      ? lastBrowseUrl : `${location.pathname}#${name}`;
    history.pushState({view: name}, '', url);
  }
  return switchView(name, false);
}

function initCommands() {
  const menu = $('commandMenu');
  const input = $('commandQuery');
  const buttons = [...menu.querySelectorAll('[data-command]')];
  const filter = () => {
    const query = input.value.trim().toLowerCase();
    for (const button of buttons) button.parentElement.hidden = !button.textContent.toLowerCase().includes(query);
    $('commandEmpty').hidden = buttons.some(button => !button.parentElement.hidden);
  };
  const open = () => {
    input.value = '';
    filter();
    menu.showModal();
  };
  const focusSearch = async () => {
    await navigateView('browse');
    $('searchInput').focus();
  };
  input.addEventListener('input', filter);
  menu.addEventListener('keydown', event => {
    const choices = [input, ...buttons.filter(button => !button.parentElement.hidden)];
    if (event.key === 'Enter' && event.target === input) choices[1]?.click();
    if (!['ArrowUp', 'ArrowDown'].includes(event.key) || !choices.includes(event.target)) return;
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    choices.at((choices.indexOf(event.target) + step) % choices.length).focus();
  });
  for (const button of buttons) button.addEventListener('click', () => {
    menu.close();
    const action = button.dataset.command;
    if (action === 'search') focusSearch();
    else if (action === 'settings') openSettings();
    else {
      navigateView(action);
      document.querySelector(`.surface-tab[data-view="${action}"]`).focus();
    }
  });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || $('settingsPanel').classList.contains('open') ||
        $('modalBg').classList.contains('visible') || $('exportModalBg').classList.contains('visible')) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (menu.open) menu.close();
      else open();
    } else if (event.key === '/' && !menu.open && !event.ctrlKey && !event.metaKey && !event.altKey &&
               !event.target.closest('input, textarea, select, [contenteditable]')) {
      event.preventDefault();
      focusSearch();
    }
  });
}

let activeView = 'browse';
async function switchView(name, updateUrl = true, animate = true) {
  const source = name === 'dms' ? 'dms' : null;
  if (name === 'dms' || name === 'live') name = 'scrape';
  if (!['browse', 'scrape', 'stats'].includes(name)) name = 'browse';
  const changed = activeView !== name;
  const apply = () => {
    activeView = name;
    document.querySelectorAll('.tab').forEach(t => {
      t.classList.toggle('active', t.dataset.view === name);
      t.setAttribute('aria-pressed', String(t.dataset.view === name));
    });
    document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${name}`));
    $('homeOverview').hidden = name !== 'browse';
    if (changed) window.scrollTo(0, 0);
    if (updateUrl) history.replaceState({view: name}, '', `${location.pathname}${location.search}#${name}`);
    if (name === 'stats') openStats();
    if (name === 'scrape') {
      refreshLiveStatus();
      if (source) switchSource(source);
    }
  };
  document.querySelectorAll('.view, #homeOverview').forEach(element =>
    element.getAnimations().forEach(animation => animation.cancel())
  );
  apply();
  if (changed && animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const entering = name === 'browse' ? $('homeOverview') : $(`view-${name}`);
    entering.animate([{opacity:0,transform:'translateY(8px)'},{opacity:1,transform:'none'}], {duration:180,easing:'ease-out'});
  }
}

function switchSource(source) {
  document.querySelectorAll('[data-source]').forEach(button => {
    const selected = button.dataset.source === source;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    $('source-' + button.dataset.source).hidden = !selected;
  });
  renderProfileIndex();
  if (source === 'dms') loadDms();
  filterCollection();
}

function filterCollection() {
  const query = $('collectionSearch').value.trim().toLocaleLowerCase();
  document.querySelectorAll('#cpBody .ch-item, #dmBody .ch-item').forEach(row => {
    row.hidden = !row.querySelector('.ch-name').textContent.toLocaleLowerCase().includes(query);
  });
}

async function refreshLiveStatus() {
  try {
    const data = await api('/api/live/status');
    S.liveChannels = new Set(data.channels.map(channel => channel.channel_id));
    updateLiveBadge(); renderMonitorList();
    if (S.liveChannels.size) connectLiveSSE();
  } catch (error) { $('liveMonitorList').textContent = `Could not load monitors: ${error.message}`; }
}

async function connectDiscord({automatic = false} = {}) {
  if (!collectionQueue.view().canLoadSources) return;
  const revision = S.accountRevision;
  $('connectDiscord').disabled = true;
  try {
    const v = await api('/api/token/validate');
    if (S.accountRevision !== revision) return;
    if (!v.valid) {
      if (!automatic) {
        openSettings();
        setTokenStatus('Paste your Discord token to connect.', 'fail');
      }
      return;
    }
    $('connectionStatus').textContent = `Connected as ${v.username}`;
    await loadGuilds(revision);
  } catch (error) {
    if (S.accountRevision === revision) $('connectionStatus').textContent = error.message;
  } finally { $('connectDiscord').disabled = false; }
}

// ── Settings panel ───────────────────────────────────────────
function initSettings() {
  const btn     = $('menuBtn');
  const overlay = $('overlay');
  const panel   = $('settingsPanel');

  btn.addEventListener('click',     () => panel.classList.contains('open') ? closeSettings() : openSettings());
  overlay.addEventListener('click', closeSettings);
  $('closeSettings').addEventListener('click', closeSettings);
  $('mediaDownloadMode').addEventListener('change', e => syncMediaSettings(e.currentTarget.value));
  initDatabaseLink('revealDb', 'revealDbStatus');
  initArchiveCompaction();
  panel.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); closeSettings(); }
    if (e.key === 'Tab') {
      const items = [...panel.querySelectorAll('button, input, select, summary')]
        .filter(el => !el.disabled && el.getClientRects().length &&
          (el.matches('summary') || !el.closest('details:not([open])')));
      const first = items[0], last = items.at(-1);
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  // Token show/hide
  const inp = $('tokenInput');
  const tog = $('tokenToggle');
  tog.addEventListener('click', () => {
    const hide = inp.type === 'text';
    inp.type = hide ? 'password' : 'text';
    tog.textContent = hide ? 'show' : 'hide';
    tog.setAttribute('aria-label', hide ? 'Show new token' : 'Hide new token');
  });

  inp.addEventListener('keydown', e => { if (e.key === 'Enter') $('saveToken').click(); });

  $('savedTokenSelect').addEventListener('change', async e => {
    const select = e.currentTarget;
    const selectedId = select.value;
    const revision = S.accountRevision + 1;
    setTokenStatus('switching token…', '');
    try {
      await changeSavedAccount(async revision => {
        const saved = await api('/api/settings', { method: 'POST', body: { active_token_id: selectedId } });
        if (S.accountRevision !== revision) return;
        renderSavedTokens(saved);
        await verifyActiveToken(revision);
      });
    } catch (error) {
      if (S.accountRevision !== revision) return;
      setTokenStatus(`Could not switch token: ${error.message}`, 'fail');
      await loadSavedTokens(revision);
    }
  });

  $('saveToken').addEventListener('click', async () => {
    const token = inp.value.trim();
    if (!token) { setTokenStatus('Enter a token to save.', 'fail'); return; }
    const tokenLabel = $('tokenName').value.trim();
    const revision = S.accountRevision + 1;
    setTokenStatus('saving token…', '');
    try {
      await changeSavedAccount(async revision => {
        const saved = await api('/api/settings', { method: 'POST', body: { token, token_label: tokenLabel } });
        if (S.accountRevision !== revision) return;
        renderSavedTokens(saved);
        inp.value = '';
        $('tokenName').value = '';
        inp.type = 'password';
        tog.textContent = 'show';
        tog.setAttribute('aria-label', 'Show new token');
        await verifyActiveToken(revision);
      });
    } catch (error) {
      if (S.accountRevision !== revision) return;
      setTokenStatus(`Could not save token: ${error.message}`, 'fail');
      await loadSavedTokens(revision);
    }
  });

  $('clearTokens').addEventListener('click', async () => {
    const clear = $('clearTokens');
    if (!clear.classList.contains('pending-confirm')) {
      clear.classList.add('pending-confirm');
      clear.textContent = 'confirm removal of every saved token';
      return;
    }
    clear.classList.remove('pending-confirm');
    const revision = S.accountRevision + 1;
    try {
      await changeSavedAccount(async revision => {
        const saved = await api('/api/settings/tokens?confirm=true', {method: 'DELETE'});
        if (S.accountRevision !== revision) return;
        renderSavedTokens(saved);
        inp.value = '';
        $('tokenName').value = '';
        inp.type = 'password';
        tog.textContent = 'show';
        tog.setAttribute('aria-label', 'Show new token');
        refreshInvites();
        $('dmBody').innerHTML = '<p class="placeholder-msg">Save a new token to load conversations.</p>';
        $('connectionStatus').textContent = 'No token saved. Add a new token to connect.';
        setTokenStatus('Saved tokens removed. Add a new token to connect. Older backups are unchanged.', 'ok');
      }, {removed: true});
    } catch (error) {
      if (S.accountRevision !== revision) return;
      setTokenStatus(`Could not remove saved tokens: ${error.message}`, 'fail');
      await loadSavedTokens(revision);
    }
  });

  $('savedTokenRemovalList').addEventListener('click', async e => {
    const button = e.target.closest('button[data-token-id]');
    if (!button || tokenControlsBusy) return;
    const {tokenId, tokenLabel} = button.dataset;
    if (!window.confirm(`Remove saved token “${tokenLabel}”?`)) return;
    const activeId = $('savedTokenSelect').dataset.activeId;
    const returnFocus = document.activeElement === button;
    const remove = async () => {
      const query = new URLSearchParams({confirm: 'true', token_id: tokenId});
      return api(`/api/settings/tokens?${query}`, {method: 'DELETE'});
    };
    setTokenStatus('removing token…', '');
    try {
      if (tokenId === activeId) {
        await changeSavedAccount(async revision => {
          const saved = await remove();
          renderSavedTokens(saved);
          refreshInvites();
          if (saved.active_token_id) {
            await verifyActiveToken(revision);
          } else {
            $('dmBody').innerHTML = '<p class="placeholder-msg">Save a new token to load conversations.</p>';
            $('connectionStatus').textContent = 'No token saved. Add a new token to connect.';
            setTokenStatus('Saved token removed. Add a new token to connect.', 'ok');
          }
        }, {removed: true});
      } else {
        setTokenControlsBusy(true);
        renderSavedTokens(await remove());
        refreshInvites();
        setTokenStatus('Saved token removed.', 'ok');
      }
    } catch (error) {
      setTokenStatus(`Could not remove saved token: ${error.message}`, 'fail');
    } finally {
      setTokenControlsBusy(false);
      const focused = document.activeElement;
      if (returnFocus && !panel.inert && (focused === button || focused === document.body)) {
        const removal = $('savedTokenRemoval');
        (removal.hidden ? inp : removal.querySelector('summary')).focus();
      }
    }
  });

  $('clearDb').addEventListener('click', async () => {
    const clear = $('clearDb');
    if (!clear.classList.contains('pending-confirm')) {
      clear.classList.add('pending-confirm');
      clear.textContent = 'confirm removal of messages, profiles and cached media';
      return;
    }
    clear.classList.remove('pending-confirm');
    clear.textContent = 'deleting…';
    clear.disabled = true;
    try {
      await api('/api/messages?confirm=true', { method: 'DELETE' });
      searchController?.abort(); ++searchRequest;
      searchPages.reset();
      $('searchResults').replaceChildren(); $('resultsStatus').textContent = 'Archive cleared';
      $('searchResults').removeAttribute('aria-busy');
      $('pagination').hidden = true;
      await Promise.all([loadDbStats(), loadSearchFilters()]);
      if (activeView === 'stats') await loadStats(true);
    } catch (error) { $('dbStats').textContent = `Could not clear archive: ${error.message}`; }
    finally { clear.disabled = false; clear.textContent = 'Clear All Data'; }
  });
}

function initDatabaseLink(id, statusId, copy = false) {
  const link = $(id);
  const status = $(statusId);
  async function reveal() {
    if (link.getAttribute('aria-disabled') === 'true') return;
    link.setAttribute('aria-disabled', 'true');
    status.textContent = '';
    try {
      await api('/api/database/reveal', {method: 'POST', body: copy ? {copy: link.textContent} : {}});
    } catch (error) {
      status.textContent = error.message;
    } finally {
      link.removeAttribute('aria-disabled');
    }
  }
  if (!copy) {
    link.addEventListener('click', reveal);
    return;
  }

  let revealTimer;
  const cancelReveal = () => clearTimeout(revealTimer);
  async function copyPath() {
    cancelReveal();
    try {
      await navigator.clipboard.writeText(link.textContent);
      status.textContent = 'File path copied.';
    } catch {
      status.textContent = 'Could not copy the file path.';
    }
  }

  link.addEventListener('click', event => {
    cancelReveal();
    if (event.detail === 0) reveal();
    if (event.detail !== 1) return;
    const path = link.textContent;
    // Give a second click time to cancel the Explorer action.
    revealTimer = setTimeout(() => {
      if (link.textContent === path) reveal();
    }, 500);
  });
  link.addEventListener('dblclick', copyPath);
  link.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      copyPath();
    }
  });
  link.closest('dialog').addEventListener('close', cancelReveal);
}

function initArchiveCompaction() {
  const dialog = $('archiveCompactDialog');
  const confirmation = $('archiveCompactConfirm');
  const create = $('askArchiveCompact');
  const status = $('archiveCompactStatus');
  const savings = $('archiveCompactSavings');
  const path = $('archiveCompactPath');
  const pathStatus = $('archiveCompactRevealStatus');
  let state;
  let pending = false;
  let poll;
  initDatabaseLink('archiveCompactPath', 'archiveCompactRevealStatus', true);

  function formatSize(bytes) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const unit = bytes ? Math.min(Math.floor(Math.log10(bytes) / 3), units.length - 1) : 0;
    const size = bytes / 1000 ** unit;
    return `${size.toLocaleString(undefined, {maximumFractionDigits: 2})} ${units[unit]}`;
  }

  function render() {
    const {before_bytes: before, after_bytes: after, destination} = state;
    const scale = Math.max(before, after ?? 0, 1);
    $('archiveCompactBefore').textContent = formatSize(before);
    $('archiveCompactAfter').textContent = after != null ? formatSize(after)
      : state.supported === false ? 'Unavailable' : 'Measured after compaction';
    $('archiveCompactBeforeBar').style.width = `${100 * before / scale}%`;
    $('archiveCompactAfterBar').style.width = `${100 * (after ?? 0) / scale}%`;
    path.textContent = destination || '';
    $('archiveCompactLocation').hidden = !destination;
    pathStatus.textContent = '';
    savings.hidden = after == null;
    create.textContent = destination ? 'create another copy…' : 'create compact copy…';

    let message = '';
    if (state.status === 'running') {
      message = 'Creating and verifying the copy. You can close this dialog and check back.';
    } else if (state.status === 'failed') {
      message = `Could not create the copy. ${state.detail}`;
    } else if (state.supported === false) {
      message = 'Compaction is available for standard v11 archives.';
    } else if (after != null) {
      const difference = Math.abs(before - after);
      const percent = (100 * difference / before).toLocaleString(undefined, {maximumFractionDigits: 1});
      const smaller = after < before;
      savings.classList.toggle('no-savings', !smaller);
      savings.textContent = difference ? `${percent}% ${smaller ? 'smaller' : 'larger'}` : 'Same size';
      if (difference) message = `${formatSize(difference)} ${smaller ? 'saved' : 'added'}.`;
    }
    if (status.textContent !== message) status.textContent = message;
  }

  async function sync(start = false) {
    if (pending) return;
    clearTimeout(poll);
    pending = true;
    create.disabled = true;
    if (start || !state) {
      status.textContent = start ? 'Starting compaction…' : 'Reading archive size…';
    }
    try {
      state = await api('/api/settings/compact', start ? {method: 'POST', body: {confirm: true}} : {});
      render();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      pending = false;
      create.disabled = !state || state.status === 'running' || state.supported === false;
      if (dialog.open && state?.status === 'running') poll = setTimeout(sync, 1200);
    }
  }

  for (const popup of [dialog, confirmation]) {
    let pressedBackdrop = false;
    popup.addEventListener('pointerdown', event => { pressedBackdrop = event.target === popup; });
    popup.addEventListener('click', event => {
      if (pressedBackdrop && event.target === popup) popup.close();
    });
  }
  dialog.addEventListener('close', () => clearTimeout(poll));
  $('openArchiveCompact').addEventListener('click', () => {
    dialog.showModal();
    sync();
  });
  create.addEventListener('click', () => confirmation.showModal());
  $('confirmArchiveCompact').addEventListener('click', () => {
    confirmation.close();
    dialog.querySelector('[autofocus]').focus();
    sync(true);
  });
}

let tokenControlsBusy = false;
let tokenLoad = 0;

function setTokenControlsBusy(busy) {
  tokenControlsBusy = busy;
  const clear = $('clearTokens');
  if (busy) {
    ++tokenLoad;
    clear.classList.remove('pending-confirm');
    clear.textContent = 'remove all saved tokens';
  }
  const select = $('savedTokenSelect');
  select.disabled = busy || !select.dataset.activeId;
  $('saveToken').disabled = busy;
  clear.disabled = busy;
  $('savedTokenRemovalList').querySelectorAll('button').forEach(button => { button.disabled = busy; });
}

function renderSavedTokens(saved) {
  const select = $('savedTokenSelect');
  const list = $('savedTokenRemovalList');
  select.replaceChildren();
  list.replaceChildren();
  if (!saved.tokens.length) {
    select.add(new Option('no saved tokens', ''));
  } else {
    for (const token of saved.tokens) {
      select.add(new Option(token.label, token.id));
      const row = ce('li');
      const label = ce('span');
      label.textContent = token.label;
      const button = ce('button', 'btn-danger');
      button.type = 'button';
      button.textContent = 'Remove';
      button.setAttribute('aria-label', `Remove saved token ${token.label}`);
      button.dataset.tokenId = token.id;
      button.dataset.tokenLabel = token.label;
      button.disabled = tokenControlsBusy;
      row.append(label, button);
      list.append(row);
    }
    select.value = saved.active_token_id;
  }
  select.dataset.activeId = saved.active_token_id || '';
  select.disabled = tokenControlsBusy || !select.dataset.activeId;
  $('savedTokenRemoval').hidden = !saved.tokens.length;
  if (!saved.tokens.length) $('savedTokenRemoval').open = false;
}

async function loadSavedTokens(revision = S.accountRevision) {
  if (tokenControlsBusy || !collectionQueue.view().canLoadSources || S.accountRevision !== revision) return;
  const load = ++tokenLoad;
  try {
    const saved = await api('/api/settings');
    if (tokenLoad === load && S.accountRevision === revision) renderSavedTokens(saved);
  } catch (error) {
    if (tokenLoad === load && S.accountRevision === revision) setTokenStatus(`Could not load saved tokens: ${error.message}`, 'fail');
  }
}

async function changeSavedAccount(change, options) {
  const revision = ++S.accountRevision;
  setTokenControlsBusy(true);
  S.guild = null;
  renderProfileIndex();
  S.guilds = [];
  S.guildLoad?.controller?.abort();
  S.guildLoad = null;
  S.channelViewRevision++;
  $('scanStatus').textContent = '';
  $('serverList').replaceChildren();
  $('cpBody').replaceChildren();
  $('channelsPane').classList.remove('visible');
  $('emptyState').style.display = '';
  $('dmBody').innerHTML = '<p class="placeholder-msg">Open direct messages to load conversations.</p>';
  try {
    return await collectionQueue.changeAccount(() => change(revision), options);
  } finally {
    if (S.accountRevision === revision) setTokenControlsBusy(false);
  }
}

async function verifyActiveToken(revision = S.accountRevision) {
  if (S.accountRevision !== revision) return;
  try {
    const verified = await api('/api/token/validate');
    if (S.accountRevision !== revision) return;
    if (!verified.valid) {
      setTokenStatus('Selected token could not be verified by Discord.', 'fail');
      $('connectionStatus').textContent = 'Selected token could not connect to Discord.';
      return;
    }
    setTokenStatus(`connected as ${verified.username}`, 'ok');
    $('connectionStatus').textContent = `Connected as ${verified.username}`;
    loadGuilds(revision);
  } catch (error) {
    if (S.accountRevision === revision) setTokenStatus(`Could not verify selected token: ${error.message}`, 'fail');
  }
}

let mediaSettingsBusy = false;
let mediaSettings;
async function syncMediaSettings(mode) {
  if (mediaSettingsBusy) return;
  mediaSettingsBusy = true;
  const select = $('mediaDownloadMode');
  const status = $('mediaDownloadStatus');
  const restoreFocus = document.activeElement === select;
  select.disabled = true;
  status.textContent = mode ? 'Saving…' : '';
  try {
    mediaSettings = await api('/api/settings/media', mode
      ? {method: 'POST', body: {mode}}
      : {});
    status.textContent = mediaSettings.locked
      ? 'Media downloads are disabled for this launch.'
      : mode ? 'Saved.' : '';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    select.value = mediaSettings?.mode || '';
    select.disabled = !mediaSettings || mediaSettings.locked;
    mediaSettingsBusy = false;
    if (restoreFocus && document.activeElement === document.body && !$('settingsPanel').inert) select.focus();
  }
}

function openSettings() {
  $('menuBtn').classList.add('open');
  $('overlay').classList.add('visible');
  $('settingsPanel').classList.add('open');
  $('settingsPanel').inert = false;
  $('menuBtn').setAttribute('aria-expanded', 'true');
  $('tokenInput').focus();
  syncMediaSettings();
  loadSavedTokens();
  loadDbStats();
}
function closeSettings() {
  $('revealDbStatus').textContent = '';
  $('savedTokenRemoval').open = false;
  $('clearTokens').classList.remove('pending-confirm');
  if (!$('clearTokens').disabled) $('clearTokens').textContent = 'remove all saved tokens';
  $('clearDb').classList.remove('pending-confirm');
  if (!$('clearDb').disabled) $('clearDb').textContent = 'Clear All Data';
  $('menuBtn').classList.remove('open');
  $('overlay').classList.remove('visible');
  $('settingsPanel').classList.remove('open');
  $('settingsPanel').inert = true;
  $('menuBtn').setAttribute('aria-expanded', 'false');
  $('menuBtn').focus();
}
function setTokenStatus(msg, cls) {
  const el = $('tokenStatus');
  el.textContent = msg;
  el.className = 'token-status' + (cls ? ` ${cls}` : '');
}
async function loadDbStats() {
  try {
    const f = await api('/api/search/filters?include_users=false');
    $('dbStats').textContent =
      `${n(f.total_messages)} messages · ${f.guilds.length} servers · ${f.channels.length} channels`;
  } catch { $('dbStats').textContent = '—'; }
}

// ── Guilds ───────────────────────────────────────────────────
async function loadGuilds(revision) {
  if (revision === undefined) {
    if (!collectionQueue.view().canLoadSources) return;
    revision = S.accountRevision;
  }
  if (S.accountRevision !== revision) return;
  const list = $('serverList');
  list.innerHTML = spinnerHTML();
  try {
    const guilds = await api('/api/guilds');
    if (S.accountRevision !== revision) return;
    S.guilds = guilds;
    renderGuilds();
  } catch {
    if (S.accountRevision === revision) list.innerHTML = '<div class="error-msg">Failed to load servers</div>';
  }
}

function renderGuilds() {
  const list = $('serverList');
  list.innerHTML = '';
  S.guilds.forEach(g => {
    const el = ce('button', 'server-item');
    el.type = 'button';
    el.dataset.id = g.id;

    const icon = ce('div', 'server-icon');
    if (g.icon) {
      const img = new Image();
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = g.icon;
      img.alt = g.name;
      img.onerror = () => { img.remove(); icon.textContent = initial(g.name); };
      icon.appendChild(img);
    } else {
      icon.textContent = initial(g.name);
    }

    const name = ce('div', 'server-name');
    name.textContent = g.name;
    name.title = g.name;

    el.append(icon, name);
    el.addEventListener('click', () => selectGuild(g));
    el.addEventListener('dblclick', () => scanGuild(g));
    el.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); scanGuild(g); }
    });
    el.title = 'Select server. Double-click or Shift+Enter to scan and scrape.';
    el.setAttribute('aria-describedby', 'scanHint');
    el.classList.toggle('active', S.guild?.id === g.id);
    list.appendChild(el);
  });
}

async function selectGuild(guild, includeThreads = false) {
  if (!collectionQueue.view().canLoadSources) return;
  const revision = S.accountRevision;
  const viewRevision = ++S.channelViewRevision;
  S.guild = guild;
  renderProfileIndex();
  $('scanServer').disabled = collectionQueue.view().scanning.includes(String(guild.id));
  document.querySelectorAll('.server-item').forEach(el =>
    el.classList.toggle('active', el.dataset.id === guild.id)
  );

  $('emptyState').style.display = 'none';
  const pane = $('channelsPane');
  pane.classList.add('visible');
  $('cpHead').textContent = guild.name;
  $('cpBody').innerHTML = spinnerHTML();

  if (S.guildLoad?.id !== guild.id || S.guildLoad.revision !== revision || S.guildLoad.includeThreads !== includeThreads) {
    S.guildLoad?.controller?.abort();
    const controller = includeThreads ? null : new AbortController();
    const load = {id: guild.id, revision, includeThreads, controller};
    load.promise = api(`/api/guilds/${encodeURIComponent(guild.id)}/channels${includeThreads ? '?include_threads=true' : ''}`, {signal: controller?.signal})
      .finally(() => { if (S.guildLoad === load) S.guildLoad = null; });
    S.guildLoad = load;
  }
  const load = S.guildLoad;
  try {
    const channels = await load.promise;
    if (S.guild?.id !== guild.id || S.accountRevision !== revision || S.channelViewRevision !== viewRevision) return channels;
    renderChannels(channels, guild);
    return channels;
  } catch (error) {
    if (error.name === 'AbortError') return null;
    if (S.guild?.id === guild.id && S.accountRevision === revision && S.channelViewRevision === viewRevision) {
      $('cpBody').replaceChildren();
      const message = ce('div', 'error-msg'); message.textContent = `Could not check channels: ${error.message}`;
      $('cpBody').appendChild(message);
    }
    return null;
  }
}

// ── Direct Messages / Group DMs ───────────────────────────────
async function loadDms() {
  if (!collectionQueue.view().canLoadSources) return;
  const revision = S.accountRevision;
  const body = $('dmBody');
  body.innerHTML = spinnerHTML();

  try {
    const dms = await api('/api/dms');
    if (S.accountRevision !== revision) return;
    renderDmList(dms, body);
  } catch {
    if (S.accountRevision === revision) body.innerHTML = '<div class="error-msg">Failed to load DMs</div>';
  }
}

function renderDmList(dms, body) {
  const queuedIds = new Set(collectionQueue.view().sources.map(source => source.id));
  body.innerHTML = '';

  if (!dms.length) {
    body.innerHTML = '<div class="placeholder-msg">No DMs or group chats found.</div>';
    return;
  }

  dms.forEach(dm => {
    const el = ce('div', 'ch-item');
    el.dataset.id = dm.id;
    if (queuedIds.has(dm.id)) el.classList.add('queued');

    const hash = ce('div', 'ch-hash');
    hash.textContent = dm.type === 3 ? 'group' : '@';

    const name = ce('div', 'ch-name');
    name.textContent = dm.name;

    const btn = ce('button', 'ch-btn');
    btn.setAttribute('aria-label', 'Toggle scrape queue');
    btn.textContent = el.classList.contains('queued') ? 'queued' : 'queue';

    const exportBtn = ce('button', 'ch-btn');
    exportBtn.setAttribute('aria-label', 'Export to ChatML JSONL');
    exportBtn.title = 'Export to ChatML JSONL';
    exportBtn.textContent = 'export';

    // DM deletion has a separate confirmation step.
    const clearBtn = ce('button', 'ch-btn ch-clear-btn');
    clearBtn.setAttribute('aria-label', 'Delete your messages in this DM');
    clearBtn.title = 'Delete your messages in this DM';
    clearBtn.textContent = 'delete';

    el.append(hash, name, btn, exportBtn, clearBtn);

    // DMs share the channel queue but have no guild ID.
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const guild = { id: null, name: dm.type === 3 ? 'Group DM' : 'Direct Message' };
      toggleQueue(dm, guild);
    });
    exportBtn.addEventListener('click', e => {
      e.stopPropagation();
      openExportModal(dm);
    });
    clearBtn.addEventListener('click', e => {
      e.stopPropagation();
      handleDmClearClick(dm, el, clearBtn);
    });

    body.appendChild(el);
  });
  filterCollection();
  renderQueue();
}

// DM Clear state
let dmClearPending = null; // { dm, el, clearBtn, confirmed: boolean }

function handleDmClearClick(dm, el, clearBtn) {
  if (!collectionQueue.view().canRunOtherJob) {
    if (S.activeJobKind === 'dm-clear') $('modalBg').classList.add('visible');
    else $('queueProgress').scrollIntoView({block: 'nearest'});
    return;
  }
  if (dmClearPending && dmClearPending.dm.id === dm.id && dmClearPending.confirmed) {
    // Already confirmed and running — do nothing (progress modal is open)
    return;
  }

  if (dmClearPending && dmClearPending.dm.id === dm.id && !dmClearPending.confirmed) {
    // Second click = confirm
    dmClearPending.confirmed = true;
    clearBtn.textContent = 'starting';
    clearBtn.disabled = true;
    clearBtn.title = 'Starting…';
    startDmClear(dm);
    return;
  }

  // First click on this DM (or different DM) — show inline confirm
  if (dmClearPending) {
    // Reset previous pending DM's button
    dmClearPending.clearBtn.textContent = 'delete';
    dmClearPending.clearBtn.disabled = false;
    dmClearPending.clearBtn.title = 'Delete your messages in this DM';
    dmClearPending.clearBtn.classList.remove('pending-confirm');
  }

  dmClearPending = { dm, el, clearBtn, confirmed: false };
  clearBtn.textContent = 'confirm';
  clearBtn.title = 'Click again to confirm deletion';
  clearBtn.classList.add('pending-confirm');

  // Auto-cancel after 5 seconds
  setTimeout(() => {
    if (dmClearPending && dmClearPending.dm.id === dm.id && !dmClearPending.confirmed) {
      clearBtn.textContent = 'delete';
      clearBtn.disabled = false;
      clearBtn.title = 'Delete your messages in this DM';
      clearBtn.classList.remove('pending-confirm');
      dmClearPending = null;
    }
  }, 5000);
}

async function startDmClear(dm) {
  if (!collectionQueue.beginOtherJob()) return;
  S.activeJobKind = 'dm-clear';
  renderQueue();
  const modal = $('modalBg');
  const modalTitle = modal.querySelector('.modal-title');
  modalTitle.textContent = 'deleting your messages';
  modal.classList.add('visible');
  $('modalFoot').classList.remove('visible');
  $('stopScrapeBtn').disabled = false;
  $('moLog').innerHTML = '';
  $('moBar').style.width = '0%';
  $('moStats').textContent = `Deleting your messages in ${dm.name}…`;
  $('moChannel').textContent = 'Starting…';

  $('scrapePill').classList.add('visible');
  $('scrapeStatus').textContent = 'deleting messages…';
  $('showScrapeProgress').textContent = 'view deletion';

  let resp;
  try {
    resp = await api('/api/dm-clear/start', { method: 'POST', body: { channel_id: dm.id } });
  } catch (e) {
    finishDmClear(`Failed to start: ${e.message}`);
    return;
  }

  const { job_id } = resp;
  S.activeJobId = job_id;

  const es = new EventSource(`/api/dm-clear/progress/${job_id}`);

  es.onmessage = e => {
    const ev = JSON.parse(e.data);
    const log = $('moLog');

    switch (ev.type) {
      case 'progress':
        $('moChannel').textContent = `Deleted ${n(ev.deleted)} messages…`;
        $('moStats').textContent = `${n(ev.deleted)} deleted · ${n(ev.failed || 0)} failed · ${n(ev.already_missing || 0)} already missing · ${n(ev.scanned)} scanned`;
        break;

      case 'warning':
        logLine(log, `Notice: ${ev.message}`, 'err');
        break;

      case 'complete':
        es.close();
        $('moBar').style.width = '100%';
        $('moChannel').textContent = 'Done.';
        $('moStats').textContent = `${n(ev.deleted)} deleted · ${n(ev.failed || 0)} failed · ${n(ev.already_missing || 0)} already missing`;
        logLine(log, `Complete — ${n(ev.deleted)} messages deleted`, 'ok');
        finishDmClear();
        break;

      case 'cancelled':
        es.close();
        $('moChannel').textContent = 'Stopped.';
        $('moStats').textContent = `Deleted ${n(ev.deleted)} messages before stopping`;
        logLine(log, `Stopped — ${n(ev.deleted)} messages deleted`, 'ok');
        finishDmClear();
        break;

      case 'error':
        es.close();
        $('moStats').textContent = `${n(ev.deleted || 0)} deleted · ${n(ev.failed || 0)} failed · ${n(ev.already_missing || 0)} already missing`;
        logLine(log, `${ev.message}`, 'err');
        finishDmClear(ev.message);
        break;
    }
  };

  es.onerror = () => {
    es.close();
    finishDmClear('Connection lost');
  };
}

function finishDmClear(errMsg) {
  $('modalFoot').classList.add('visible');
  $('stopScrapeBtn').disabled = true;
  $('scrapePill').classList.remove('visible');
  $('showScrapeProgress').textContent = 'view progress';
  S.activeJobId = null;
  S.activeJobKind = null;
  renderQueue();

  // Reset the DM clear button
  if (dmClearPending) {
    dmClearPending.clearBtn.textContent = 'delete';
    dmClearPending.clearBtn.disabled = false;
    dmClearPending.clearBtn.title = 'Delete your messages in this DM';
    dmClearPending.clearBtn.classList.remove('pending-confirm');
    dmClearPending = null;
  }

  if (errMsg) logLine($('moLog'), `Error: ${errMsg}`, 'err');
  collectionQueue.finishOtherJob();
}

// ── Channels ─────────────────────────────────────────────────
function renderChannels(channels, guild) {
  const queuedIds = new Set(collectionQueue.view().sources.map(source => source.id));
  const body = $('cpBody');
  body.innerHTML = '';
  if (!channels.length) body.innerHTML = '<p class="placeholder-msg">No readable message channels found. Complete any server screening in Discord, then try again.</p>';

  const categories = {};
  const uncategorised = [];

  channels.forEach(c => {
    if (c.category_id) {
      if (!categories[c.category]) categories[c.category] = [];
      categories[c.category].push(c);
    } else {
      uncategorised.push(c);
    }
  });

  const makeRow = ch => {
    const el = ce('div', 'ch-item');
    el.dataset.id = ch.id;
    if (queuedIds.has(ch.id)) el.classList.add('queued');
    if (S.liveChannels.has(ch.id)) el.classList.add('live');

    const hash = ce('div', 'ch-hash');
    hash.textContent = '#';

    const name = ce('div', 'ch-name');
    name.textContent = ch.name;

    // live pulsing dot (only visible when .live)
    const dot = ce('div', 'ch-live-dot');

    // scrape queue toggle
    const btn = ce('button', 'ch-btn');
    btn.setAttribute('aria-label', 'Toggle scrape queue');
    btn.textContent = el.classList.contains('queued') ? 'queued' : 'queue';

    // live monitor toggle
    const liveBtn = ce('button', 'ch-btn ch-live-btn');
    liveBtn.setAttribute('aria-label', 'Toggle live monitor');
    liveBtn.textContent = S.liveChannels.has(ch.id) ? 'stop monitor' : 'monitor';
    liveBtn.title = S.liveChannels.has(ch.id) ? 'Stop live monitor' : 'Start live monitor';

    el.append(hash, name, dot, btn, liveBtn);

    btn.addEventListener('click', e => {
      e.stopPropagation();
      toggleQueue(ch, guild);
    });
    liveBtn.addEventListener('click', e => {
      e.stopPropagation();
      toggleLiveChannel(ch, guild, el, liveBtn);
    });

    return el;
  };

  uncategorised.forEach(c => body.appendChild(makeRow(c)));

  Object.entries(categories).forEach(([cat, chs]) => {
    const lbl = ce('div', 'category-label');
    lbl.textContent = cat;
    body.appendChild(lbl);
    chs.forEach(c => body.appendChild(makeRow(c)));
  });
  filterCollection();
  renderQueue();
}

// ── Scrape queue ─────────────────────────────────────────────
function toggleQueue(ch, guild) {
  collectionQueue.toggle({id: ch.id, name: ch.name, guild_id: guild.id, guild_name: guild.name});
}

function initQueue() {
  let undoClear;
  let undoTimeout;
  const undo = $('queueUndo');
  const undoButton = $('undoClearQueue');
  const undoStatus = $('queueUndoStatus');
  $('clearQueue').addEventListener('click', () => {
    const count = collectionQueue.view().sources.length;
    undoClear = collectionQueue.clear();
    undo.hidden = false;
    undoButton.hidden = false;
    undoStatus.textContent = `Removed ${n(count)} from the queue`;
    undoButton.focus();
    clearTimeout(undoTimeout);
    undoTimeout = setTimeout(() => {
      undoClear = null;
      if (document.activeElement === undoButton) $('collectionSearch').focus();
      undo.hidden = true;
    }, 12000);
  });
  undoButton.addEventListener('click', () => {
    const restored = undoClear?.();
    clearTimeout(undoTimeout);
    undoClear = null;
    undoStatus.textContent = restored ? 'Queue restored' : 'The queue changed. Undo is unavailable.';
    undoButton.hidden = true;
    undoTimeout = setTimeout(() => { undo.hidden = true; }, 4000);
    (restored ? $('clearQueue') : $('collectionSearch')).focus();
  });
  $('startScrape').addEventListener('click', startScraping);
  for (const id of ['harvestProfiles', 'fastScrape']) {
    $(id).addEventListener('click', e => {
      const button = e.currentTarget;
      button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
    });
  }
  $('stopQueueScrape').addEventListener('click', stopQueueScrape);
  $('pauseQueueScrape').addEventListener('click', toggleScrapePause);
  $('dismissQueueProgress').addEventListener('click', () => {
    $('queueProgress').hidden = true;
    renderQueue();
  });
  renderQueue();
}

function renderQueue() {
  const {sources, active, canEdit, canStart, scanning} = collectionQueue.view();
  $('scanServer').disabled = !S.guild || scanning.includes(String(S.guild.id));
  const bar   = $('queueBar');
  const chips = $('queueChips');
  $('queueCount').textContent = sources.length;
  const showSetup = !active && sources.length > 0;
  bar.querySelectorAll('[data-scrape-setup]').forEach(control => { control.hidden = !showSetup; });
  chips.hidden = sources.length === 0 && !$('queueProgress').hidden;
  document.querySelectorAll('.ch-item').forEach(row => {
    const queued = sources.some(ch => ch.id === row.dataset.id);
    row.classList.toggle('queued', queued);
    const button = row.querySelector('[aria-label="Toggle scrape queue"]');
    if (button) { button.textContent = queued ? 'queued' : 'queue'; button.setAttribute('aria-pressed', String(queued)); button.disabled = !canEdit; }
  });
  $('clearQueue').disabled = !canEdit;
  $('scrapeLimit').disabled = !!active;
  $('harvestProfiles').disabled = !!active;
  $('fastScrape').disabled = !!active;
  $('startScrape').disabled = !canStart;
  if (sources.length === 0) {
    bar.classList.toggle('visible', !$('queueProgress').hidden);
    chips.innerHTML = '<p class="queue-empty">Select channels or conversations to build a queue.</p>';
    return;
  }
  bar.classList.add('visible');

  chips.innerHTML = '';
  sources.forEach(ch => {
    const chip = ce('div', 'qb-chip');
    chip.innerHTML =
      `<span>#</span><span>${esc(ch.name)}</span>` +
      `<span class="qb-chip-server">${esc(ch.guild_name)}</span>` +
      `<button class="qb-chip-x" data-id="${ch.id}" ${canEdit ? '' : 'disabled'}>Remove</button>`;
    chip.querySelector('.qb-chip-x').setAttribute('aria-label', `Remove ${ch.name} from queue`);
    chip.querySelector('.qb-chip-x').addEventListener('click', () => {
      collectionQueue.remove(ch.id);
    });
    chips.appendChild(chip);
  });
}

// ── Scraping ─────────────────────────────────────────────────
async function startScraping() {
  await collectionQueue.start();
}

async function executeScrape(channels) {
  S.activeJobKind = 'scrape';
  renderQueue();

  const limitVal = parseInt($('scrapeLimit').value, 10);
  const limit = (!isNaN(limitVal) && limitVal > 0) ? limitVal : 0;
  prepareScrapeProgress(channels, limit);

  let resp;
  try {
    resp = await api('/api/scrape/start', { method: 'POST', body: {
      channels, limit, harvest_profiles: $('harvestProfiles').getAttribute('aria-pressed') === 'true',
      fast_pacing: $('fastScrape').getAttribute('aria-pressed') === 'true',
    } });
  } catch (error) {
    finishScrape(`Could not start: ${error.message}`, 'Scrape could not start', false);
    return;
  }
  connectScrapeProgress(resp.job_id);
}

async function appendScrapeChannels(channels) {
  const jobId = S.activeJobKind === 'scrape' && S.activeJobId;
  if (!jobId) return false;
  const url = `/api/scrape/${encodeURIComponent(jobId)}/append`;
  const batchSize = 2000; // Collector limit per request.
  for (let offset = 0; offset < channels.length; offset += batchSize) {
    if (S.activeJobId !== jobId) return false;
    const {channels: updated} = await api(url, {method: 'POST', body: {channels: channels.slice(offset, offset + batchSize)}});
    if (!updated) return false;
    if (S.activeJobId === jobId) updateScrapeChannels(updated);
  }
  return true;
}

function updateScrapeChannels(channels) {
  if (channels.length <= S.scrapeRun.channels.length) return;
  S.scrapeRun.channels = channels;
  appendScrapeRows(channels);
  collectionQueue.updateActive(channels);
}

let scrapeBreakTimer;

function setScrapeBreakCountdown(seconds = 0) {
  clearTimeout(scrapeBreakTimer);
  const countdown = $('scrapeBreakCountdown');
  const deadline = performance.now() + seconds * 1000;
  function tick() {
    const remaining = deadline - performance.now();
    countdown.hidden = !(remaining > 0);
    if (countdown.hidden) return;
    const secondsLeft = Math.ceil(remaining / 1000);
    countdown.textContent = `Mandatory scrape break · ${n(secondsLeft)}s remaining`;
    scrapeBreakTimer = setTimeout(tick, Math.ceil(remaining - (secondsLeft - 1) * 1000));
  }
  tick();
}

function prepareScrapeProgress(channels, limit) {
  setScrapeBreakCountdown();
  S.scrapeRun = {index: -1, total: 0, completed: 0, channels};
  S.scrapePaused = false;
  $('queueProgress').hidden = false;
  $('queueProgressTitle').textContent = 'Starting scrape…';
  $('queueProgressSummary').textContent = limit ? `Limit: ${n(limit)} messages per channel` : 'Waiting for the first channel.';
  $('queueProgressBar').value = 0;
  $('stopQueueScrape').hidden = false;
  $('stopQueueScrape').disabled = true;
  $('pauseQueueScrape').hidden = false;
  $('pauseQueueScrape').disabled = true;
  $('pauseQueueScrape').textContent = 'pause scraping';
  $('dismissQueueProgress').hidden = true;
  $('queueProgressRows').replaceChildren();
  appendScrapeRows(channels);
  renderQueue();
}

function appendScrapeRows(channels) {
  const rows = $('queueProgressRows');
  const offset = rows.children.length;
  $('queueProgressBar').max = channels.length;
  channels.slice(offset).forEach((channel, index) => {
    const row = ce('div', 'queue-progress-row'); row.dataset.index = offset + index;
    const name = ce('span'); name.textContent = `${channel.guild_name || 'Direct messages'} · #${channel.name}`;
    const count = ce('strong'); count.textContent = 'waiting';
    row.append(name, count); rows.appendChild(row);
  });
}

async function restoreScrape() {
  try {
    await collectionQueue.recover(async () => {
      const jobs = await api('/api/scrape/active');
      return jobs.find(item => item.job_id === sessionStorage.getItem('searchcord.scrapeJob')) || jobs[0];
    }, job => {
      S.activeJobKind = 'scrape';
      $('scrapeLimit').value = job.limit || '';
      $('harvestProfiles').setAttribute('aria-pressed', String(job.harvest_profiles === true));
      $('fastScrape').setAttribute('aria-pressed', String(job.fast_pacing === true));
      prepareScrapeProgress(collectionQueue.view().active, job.limit);
      setScrapeBreakCountdown(job.break_seconds);
      connectScrapeProgress(job.job_id);
    });
  } catch (error) {
    $('queueProgress').hidden = false;
    $('queueProgressTitle').textContent = 'Could not reconnect to scrape';
    $('queueProgressSummary').textContent = `${error.message}. Reload to reconnect before starting another scrape.`;
  } finally {
    renderQueue();
  }
}

function showScrapePaused(paused) {
  S.scrapePaused = paused;
  $('pauseQueueScrape').textContent = paused ? 'resume scraping' : 'pause scraping';
  $('pauseQueueScrape').disabled = false;
  $('queueProgressTitle').textContent = paused ? 'Scrape paused' : 'Scraping';
  $('queueProgressSummary').textContent = paused
    ? `${n(S.scrapeRun.total)} messages saved. Resume whenever you are ready.`
    : 'Continuing from the saved position. Mandatory pacing and breaks still apply.';
}

function connectScrapeProgress(job_id) {
  S.activeJobId = job_id;
  sessionStorage.setItem('searchcord.scrapeJob', job_id);
  $('stopQueueScrape').disabled = false;
  $('pauseQueueScrape').disabled = false;

  function subscribe() {
    const es = new EventSource(`/api/scrape/progress/${job_id}`);
    es.onmessage = event => onMessage(es, event);
    es.onerror = () => onError(es);
  }

  function onMessage(es, e) {
    const ev = JSON.parse(e.data);
    const run = S.scrapeRun;
    const channels = run.channels;
    const total = channels.length;
    if ((ev.type === 'channel_start' && (ev.index > total || ev.total > total)) ||
        (ev.type === 'complete' && ev.channels > total)) {
      // The replacement stream starts with the job's saved queue and progress.
      es.close();
      $('queueProgressSummary').textContent = 'Reconnecting to refresh scrape progress.';
      subscribe();
      return;
    }
    const row = () => $('queueProgressRows').querySelector(`[data-index="${run.index}"]`);

    switch (ev.type) {
      case 'snapshot':
        if (ev.channels) updateScrapeChannels(ev.channels);
        run.index = ev.index - 1;
        run.total = ev.total_messages;
        run.completed = ev.completed;
        $('queueProgressBar').value = run.completed;
        ev.rows.forEach((state, index) => {
          const savedRow = $('queueProgressRows').children[index];
          savedRow.classList.toggle('failed', state.type === 'channel_error');
          savedRow.querySelector('strong').textContent = state.type === 'channel_error' ? 'error'
            : state.messages !== undefined ? `${n(state.messages)} saved`
            : state.type === 'channel_start' ? 'scraping…' : 'waiting';
        });
        showScrapePaused(ev.paused);
        setScrapeBreakCountdown(ev.break_seconds);
        if (ev.pause_requested && !ev.paused) {
          $('pauseQueueScrape').disabled = true;
          $('queueProgressTitle').textContent = 'Pausing scrape…';
          $('queueProgressSummary').textContent = 'Finishing the current request and saving its progress.';
        }
        break;

      case 'channels_appended':
        updateScrapeChannels(ev.channels);
        break;

      case 'paused':
        showScrapePaused(true);
        break;

      case 'resumed':
        showScrapePaused(false);
        setScrapeBreakCountdown(ev.break_seconds);
        break;

      case 'scrape_break':
        setScrapeBreakCountdown(ev.wait_seconds);
        break;

      case 'scrape_break_end':
        setScrapeBreakCountdown();
        break;

      case 'channel_start':
        run.index = ev.index - 1;
        $('queueProgressTitle').textContent = `Scraping #${ev.channel}`;
        row().querySelector('strong').textContent = 'scraping…';
        break;

      case 'progress':
        run.total = ev.total_messages;
        row().querySelector('strong').textContent = `${n(ev.messages)} messages`;
        $('queueProgressSummary').textContent = `${n(run.total)} messages saved across ${total} queued channels`;
        break;

      case 'retry_wait':
        row().querySelector('strong').textContent = `retry ${ev.attempt} in ${n(ev.wait_seconds)}s`;
        $('queueProgressSummary').textContent =
          `${ev.reason} in #${channels[run.index].name}; retrying the same page in ${n(ev.wait_seconds)}s.`;
        break;

      case 'retry_resumed':
        row().querySelector('strong').textContent = 'scraping…';
        $('queueProgressSummary').textContent = `Connection recovered; continuing #${channels[run.index].name}.`;
        break;

      case 'channel_complete':
        run.completed++;
        $('queueProgressBar').value = run.completed;
        if (!row().classList.contains('failed')) row().querySelector('strong').textContent = `${n(ev.messages)} saved`;
        break;

      case 'profiles':
        $('queueProgressSummary').textContent = `${n(run.total)} messages · ${n(ev.saved)} new profiles saved in #${ev.channel}`;
        break;

      case 'profile_progress':
        $('queueProgressSummary').textContent = `${n(run.total)} messages · ${n(ev.saved)} new profiles saved`;
        break;

      case 'profile_warning':
        $('queueProgressSummary').textContent = `Profile notice: ${ev.message}`;
        break;

      case 'profile_retry':
        $('queueProgressSummary').textContent =
          `${ev.reason}; waiting ${n(ev.wait_seconds)}s for profile ${ev.user_id}. Saved messages are kept.`;
        break;

      case 'channel_error':
        row().classList.add('failed');
        row().querySelector('strong').textContent = 'error';
        row().title = ev.message;
        $('queueProgressSummary').textContent = `#${ev.channel}: ${ev.message}`;
        break;

      case 'complete':
        es.close();
        $('queueProgressBar').value = total;
        if (ev.failed_channels) {
          finishScrape(`${n(ev.total_messages)} messages saved; ${n(ev.failed_channels)} ${ev.failed_channels === 1 ? 'channel needs' : 'channels need'} attention. The queue is ready to retry from saved cursors.`,
            'Scrape finished with errors', false, true);
        } else {
          finishScrape(`${n(ev.total_messages)} messages saved across ${ev.channels} ${ev.channels === 1 ? 'channel' : 'channels'}.`);
        }
        break;

      case 'cancelled':
        es.close();
        $('queueProgressRows').querySelectorAll('strong').forEach(count => {
          if (count.textContent === 'scraping…') count.textContent = '0 saved';
          else if (count.textContent.endsWith(' messages')) count.textContent = count.textContent.replace(' messages', ' saved');
          else if (count.textContent === 'waiting') count.textContent = 'not started';
        });
        finishScrape(`Stopped. ${n(ev.total_messages)} messages saved. The queue is ready to resume.`,
          'Scrape stopped', false, true);
        break;

      case 'error':
        es.close();
        finishScrape(ev.message, 'Scrape failed', false, true);
        break;
    }
  }

  function onError(es) {
    if (es.readyState === EventSource.CONNECTING) {
      $('queueProgressSummary').textContent = 'Progress connection lost; reconnecting while the server continues scraping.';
      return;
    }
    es.close();
    finishScrape('Progress connection lost. Check the terminal before restarting the saved queue.',
      'Progress disconnected', false, true);
  }

  subscribe();
}

function finishScrape(message, title = 'Scrape finished', success = true, refreshData = success) {
  setScrapeBreakCountdown();
  S.activeJobId = null;
  S.activeJobKind = null;
  S.scrapePaused = false;
  sessionStorage.removeItem('searchcord.scrapeJob');
  $('queueProgressTitle').textContent = title;
  $('queueProgressSummary').textContent = message;
  $('stopQueueScrape').hidden = true;
  $('pauseQueueScrape').hidden = true;
  $('dismissQueueProgress').hidden = false;
  if (refreshData) {
    loadSearchFilters();
    if (activeView === 'stats') loadStats(true);
  }
  collectionQueue.finish(success);
}

async function toggleScrapePause() {
  if (!S.activeJobId || S.activeJobKind !== 'scrape') return;
  const action = S.scrapePaused ? 'resume' : 'pause';
  const button = $('pauseQueueScrape');
  button.disabled = true;
  try {
    await api(`/api/scrape/${S.activeJobId}/${action}`, {method: 'POST'});
    if (action === 'pause' && !S.scrapePaused && S.activeJobId) {
      $('queueProgressTitle').textContent = 'Pausing scrape…';
      $('queueProgressSummary').textContent = 'Finishing the current request and saving its progress.';
    }
  } catch (error) {
    $('queueProgressSummary').textContent = `Could not ${action}: ${error.message}. Try again.`;
    button.disabled = false;
  }
}

async function stopQueueScrape() {
  if (!S.activeJobId || S.activeJobKind !== 'scrape') return;
  collectionQueue.stop();
  $('stopQueueScrape').disabled = true;
  $('pauseQueueScrape').disabled = true;
  $('queueProgressTitle').textContent = 'Stopping scrape…';
  try {
    await api(`/api/scrape/${S.activeJobId}/stop`, {method: 'POST'});
  } catch (error) {
    $('queueProgressTitle').textContent = 'Scraping';
    $('queueProgressSummary').textContent = `Could not stop: ${error.message}. Try again.`;
    $('stopQueueScrape').disabled = false;
    $('pauseQueueScrape').disabled = false;
  }
}

function initModal() {
  $('dismissModal').addEventListener('click', () => $('modalBg').classList.remove('visible'));
  $('stopScrapeBtn').addEventListener('click', async () => {
    if (!S.activeJobId) return;
    $('stopScrapeBtn').disabled = true;
    $('moChannel').textContent = 'Stopping…';
    try {
      await api(`/api/${S.activeJobKind}/${S.activeJobId}/stop`, { method: 'POST' });
    } catch (error) {
      $('stopScrapeBtn').disabled = false;
      $('moChannel').textContent = `Could not stop: ${error.message}. Try again.`;
    }
  });
}

function logLine(container, text, cls = '') {
  const d = ce('div', cls ? `log-${cls}` : '');
  d.textContent = text;
  container.appendChild(d);
  container.scrollTop = container.scrollHeight;
}

// ── Search ────────────────────────────────────────────────────
const searchFields = {q: 'searchInput', guild_id: 'fGuild', channel_id: 'fChannel', author_id: 'fUser', date_from: 'fDateFrom', date_to: 'fDateTo'};
let searchController;
let searchRequest = 0;
let submittedSearch = new URLSearchParams();
let searchCursors = [null];
const searchPages = new SearchPages($('pagination'), $('resultsStatus'),
  (params, options) => api(`/api/search?${params}`, options),
  (page, exact) => doSearch(page, true, true, exact));

function setFilterTrayExpanded(expanded) {
  $('queryBlock').classList.toggle('is-expanded', expanded);
  $('searchInput').setAttribute('aria-expanded', String(expanded));
  $('filterTray').inert = !expanded;
}

function initSearch() {
  const input = $('searchInput');
  const banner = $('queryBlock');
  const queryForm = $('queryForm');
  const filterForm = $('filterForm');
  const filterTray = $('filterTray');
  const filterControls = [...filterForm.querySelectorAll('label, button')];
  const prompts = [input.placeholder, 'try “bug reports”', 'try “meeting notes”', 'try “weekend plans”'];
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let promptIndex = 0;
  setInterval(() => {
    if (reducedMotion.matches || document.hidden || activeView !== 'browse' || input.value || document.activeElement === input) return;
    promptIndex = (promptIndex + 1) % prompts.length;
    input.placeholder = prompts[promptIndex];
  }, 4000);

  queryForm.addEventListener('submit', e => { e.preventDefault(); doSearch(1, true); });
  filterForm.addEventListener('submit', e => { e.preventDefault(); doSearch(1, true); });
  input.addEventListener('focus', () => setFilterTrayExpanded(true));
  input.addEventListener('click', () => setFilterTrayExpanded(true));
  banner.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !filterTray.inert) {
      input.focus();
      setFilterTrayExpanded(false);
    }
  });
  // Closing the tray shifts the page. Let the outside control receive its click first.
  document.addEventListener('click', e => {
    if (!banner.contains(e.target)) setFilterTrayExpanded(false);
  });
  banner.addEventListener('click', e => {
    if (filterTray.inert || queryForm.contains(e.target) || filterControls.some(control => control.contains(e.target))) return;
    const style = getComputedStyle(banner);
    const queryClearance = parseFloat(style.getPropertyValue('--query-clearance'));
    const filterClearance = parseFloat(style.getPropertyValue('--filter-clearance'));
    const near = (control, clearance) => {
      const {left, right, top, bottom} = control.getBoundingClientRect();
      return e.clientX >= left - clearance && e.clientX <= right + clearance &&
        e.clientY >= top - clearance && e.clientY <= bottom + clearance;
    };
    if (!near(queryForm, queryClearance) && !filterControls.some(control => near(control, filterClearance))) {
      setFilterTrayExpanded(false);
    }
  });
  banner.addEventListener('focusout', e => {
    if (e.relatedTarget && !banner.contains(e.relatedTarget)) setFilterTrayExpanded(false);
  });
  filterForm.addEventListener('reset', () => {
    queueMicrotask(() => {
      document.querySelectorAll('.filter-form input').forEach(el => { el.setCustomValidity(''); el.removeAttribute('aria-invalid'); });
      populateChannelFilter('');
      doSearch(1);
    });
  });
  document.querySelectorAll('.filter-form input').forEach(input => {
    input.addEventListener('input', () => { input.setCustomValidity(''); input.removeAttribute('aria-invalid'); });
    input.addEventListener('change', () => {
      if (input.id === 'fGuild') {
        $('fChannel').value = '';
        populateChannelFilter(resolveFilter(S.guildMap, input.value));
      }
      doSearch(1);
    });
  });
  let authorTimer;
  let authorRequest = 0;
  $('fUser').addEventListener('input', e => {
    clearTimeout(authorTimer);
    const query = e.target.value.trim();
    const request = ++authorRequest;
    if (query.length < 2 || S.userMap.has(query) || /^\d{1,20}$/.test(query)) return;
    authorTimer = setTimeout(async () => {
      try {
        const users = await api(`/api/search/authors?q=${encodeURIComponent(query)}`);
        if (request !== authorRequest || $('fUser').value.trim() !== query) return;
        const dl = $('dl-users');
        dl.replaceChildren();
        S.userMap.clear();
        users.forEach(u => {
          const display = `${u.author_name} · ${u.author_id}`;
          S.userMap.set(display, u.author_id);
          const option = document.createElement('option');
          option.value = display;
          dl.appendChild(option);
        });
      } catch { /* Raw IDs remain usable when suggestions are unavailable. */ }
    }, 150);
  });
}

async function loadSearchFilters() {
  try {
    const f = await api('/api/search/filters?include_users=false');
    S.filterChans = f.channels;
    S.guildMap.clear();
    $('dl-guilds').replaceChildren();
    f.guilds.forEach(g => {
      const display = `${g.guild_name} · ${g.guild_id}`;
      S.guildMap.set(display, g.guild_id);
      const option = document.createElement('option');
      option.value = display;
      $('dl-guilds').appendChild(option);
    });
    $('homeMessages').textContent = n(f.total_messages);
    $('homeMessages').title = n(f.total_messages);
    $('homeServers').textContent = n(f.guilds.length);
    $('homeServers').title = n(f.guilds.length);
    populateChannelFilter(resolveFilter(S.guildMap, $('fGuild').value));
    document.body.dataset.archiveReady = 'true';
    $('archiveStatus').hidden = true;
  } catch {
    $('archiveStatus').textContent = 'Archive unavailable. Check the server, then reload.';
    $('archiveStatus').hidden = false;
    $('homeMessages').textContent = '—'; $('homeServers').textContent = '—';
  }
}

function populateChannelFilter(guildId) {
  const dl = $('dl-channels');
  dl.replaceChildren();
  S.channelMap.clear();
  const list = guildId ? S.filterChans.filter(c => c.guild_id === guildId) : S.filterChans;
  list.forEach(c => {
    const name = c.channel_name.normalize('NFKC').replace(/^[^\p{L}\p{N}]+/u, '') || c.channel_name;
    const display = `#${name} · ${c.channel_id}`;
    S.channelMap.set(display, c.channel_id);
    const option = document.createElement('option');
    option.value = display;
    dl.appendChild(option);
  });
}

function resolveFilter(map, rawValue) {
  const value = rawValue.trim();
  return map.get(value) || (/^\d{1,20}$/.test(value) ? value : '');
}

function searchPageParams(params, page, {paging = false, exact = false} = {}) {
  const target = new URLSearchParams(params);
  if (paging) target.delete('offset');
  if (exact && (target.get('scan') === 'true' || searchCursors[page - 1] === undefined)) {
    target.set('cursor', 'true');
    target.set('offset', (page - 1) * SEARCH_PAGE_SIZE);
    target.delete('scan');
  }
  if (target.get('cursor') === 'true') {
    target.delete('before');
    if (!target.has('offset') && searchCursors[page - 1]) target.set('before', searchCursors[page - 1]);
  }
  target.set('page', page);
  target.set('limit', SEARCH_PAGE_SIZE);
  return target;
}

function restoreBrowse() {
  const params = new URLSearchParams(location.search);
  lastBrowseUrl = `${location.pathname}${location.search}#browse`;
  for (const [key, id] of Object.entries(searchFields)) {
    const input = $(id);
    input.value = params.get(key) || '';
    input.setCustomValidity('');
    input.removeAttribute('aria-invalid');
  }
  const guildId = resolveFilter(S.guildMap, $('fGuild').value);
  if (guildId) $('fGuild').value = [...S.guildMap].find(([, id]) => id === guildId)?.[0] || guildId;
  populateChannelFilter(guildId);
  submittedSearch = params;
  searchCursors = [null];
  if (!params.has('search') && !Object.keys(searchFields).some(key => params.has(key))) {
    searchController?.abort();
    ++searchRequest;
    searchPages.reset();
    $('resultsSection').hidden = true;
    $('pagination').hidden = true;
    $('searchResults').removeAttribute('aria-busy');
    $('searchResults').replaceChildren();
    $('resultsStatus').textContent = '';
    return;
  }
  const requestedPage = Number(params.get('page'));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  if (params.get('cursor') === 'true') {
    if (params.has('before')) searchCursors[page - 1] = params.get('before');
    else if (page > 1 && !params.has('offset')) params.set('offset', (page - 1) * SEARCH_PAGE_SIZE);
  }
  return doSearch(page, false, true);
}

async function doSearch(page, shouldScroll = false, reuseSubmitted = false, exact = false) {
  const paging = reuseSubmitted && shouldScroll;
  if (paging && $('searchResults').hasAttribute('aria-busy')) return;
  searchController?.abort();
  const request = ++searchRequest;
  $('searchResults').removeAttribute('aria-busy');
  const params = reuseSubmitted ? new URLSearchParams(submittedSearch) : new URLSearchParams();
  if (!paging) {
    searchPages.reset();
    $('pagination').hidden = true;
  }
  if (!reuseSubmitted) {
    for (const [key, id] of Object.entries(searchFields)) {
      const input = $(id);
      input.setCustomValidity(''); input.removeAttribute('aria-invalid');
      let value = input.value.trim();
      const map = {guild_id: S.guildMap, channel_id: S.channelMap, author_id: S.userMap}[key];
      if (map && value) {
        value = resolveFilter(map, value);
        if (!value) {
          input.setCustomValidity('Choose an indexed suggestion or enter a Discord ID.');
          input.setAttribute('aria-invalid', 'true');
          setFilterTrayExpanded(true);
          $('resultsSection').hidden = false;
          $('resultsStatus').textContent = 'Choose a suggestion or enter an ID for each filter.';
          $('searchResults').replaceChildren();
          input.focus();
          return;
        }
      }
      if (value) params.set(key, value);
    }
    if ($('fDateFrom').value && $('fDateTo').value && $('fDateFrom').value > $('fDateTo').value) {
      setFilterTrayExpanded(true);
      $('fDateTo').setCustomValidity('To date must be on or after the from date.');
      $('fDateTo').setAttribute('aria-invalid', 'true');
      $('fDateTo').reportValidity();
      $('resultsSection').hidden = false;
      $('resultsStatus').textContent = 'To date must be on or after the from date.';
      $('searchResults').replaceChildren();
      return;
    }
  }
  if (!reuseSubmitted) {
    params.set('cursor', 'true');
    searchCursors = [null];
  }
  const target = searchPageParams(params, page, {paging, exact});
  $('resultsSection').hidden = false;
  if (!paging) {
    $('resultsStatus').textContent = 'Searching…';
    $('searchResults').innerHTML = '<div class="result-skeleton" aria-hidden="true"><span></span><span></span><span></span></div>';
  }
  $('searchResults').setAttribute('aria-busy', 'true');
  if (activeView !== 'browse') await navigateView('browse');
  if (request !== searchRequest) return;
  if (activeView !== 'browse') { $('searchResults').removeAttribute('aria-busy'); return; }
  const url = new URLSearchParams(target); url.delete('limit'); url.set('search', '1');
  if (!paging) history.replaceState({view: 'browse'}, '', `${location.pathname}?${url}#browse`);
  searchController = new AbortController();
  try {
    const data = await searchPages.load(target, searchController.signal);
    if (request !== searchRequest) return;
    if (submittedSearch.get('scan') === 'true' && target.has('offset')) searchCursors = [null];
    submittedSearch = target;
    S.searchPage = page;
    if (target.get('cursor') === 'true') {
      if (data.next_cursor) searchCursors[page] = data.next_cursor;
      if (data.scan) {
        submittedSearch.set('scan', 'true'); url.set('scan', 'true');
      }
    }
    lastBrowseUrl = `${location.pathname}?${url}#browse`;
    if (activeView === 'browse') history.replaceState({view: 'browse'}, '', lastBrowseUrl);
    renderResults(data, params.get('q') || '');
    const previousPage = target.get('cursor') === 'true' && searchCursors[page - 2] === undefined ? 1 : page - 1;
    searchPages.summarize(data, page, target, {previousPage});
    if ((data.has_more ?? page < data.pages) && !data.partial) {
      searchPages.prefetch(searchPageParams(target, page + 1, {paging: true}));
    }
    if (shouldScroll && activeView === 'browse') {
      $('results-title').focus({preventScroll: true});
      $('resultsSection').scrollIntoView({behavior: paging || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start'});
    }
  } catch (error) {
    if (error.name === 'AbortError' || request !== searchRequest) return;
    $('resultsStatus').textContent = `Search failed: ${error.message}`;
    if (!paging) $('searchResults').innerHTML = '<p class="no-results">Search is unavailable. Submit again to retry.</p>';
  } finally {
    if (request === searchRequest) $('searchResults').removeAttribute('aria-busy');
  }
}

function messageAvatar(authorId, avatarUrl) {
  let hash = 0;
  for (const char of String(authorId)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const avatar = ce('div', `message-avatar avatar-${'abcdef'[hash % 6]}`);
  avatar.setAttribute('aria-hidden', 'true');
  const fallback = () => { avatar.innerHTML = '<span class="shape-one"></span><span class="shape-two"></span><span class="shape-three"></span><span class="shape-four"></span>'; };
  fallback();
  if (avatarUrl) {
    const img = new Image(); img.alt = ''; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
    img.onload = () => avatar.replaceChildren(img);
    img.onerror = fallback; avatar.appendChild(img); img.src = avatarUrl;
  }
  return avatar;
}

const resultDate = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});

function renderResults(data, query) {
  const results = $('searchResults');
  const fragment = document.createDocumentFragment();
  const regex = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null;
  if (!data.messages.length) {
    const empty = ce('p', 'no-results');
    empty.textContent = data.partial ? 'No matches in this part of the archive. More history remains; search older.' : 'No results found. Try another query or clear the filters.';
    fragment.appendChild(empty);
  }
  data.messages.forEach(msg => {
    const row = ce('article', 'result-row');
    const content = ce('div', 'message-body');
    const heading = ce('div', 'message-heading');
    const author = ce('button', 'message-author profile-author'); author.type = 'button'; author.dataset.profileId = msg.author_id; author.textContent = msg.author_name || msg.author_id;
    const time = ce('time', 'message-time'); time.dateTime = msg.timestamp;
    const timestamp = new Date(msg.timestamp);
    time.textContent = Number.isNaN(timestamp.valueOf()) ? 'Invalid Date' : resultDate.format(timestamp);
    const location = ce('span', 'message-location');
    location.textContent = `${msg.guild_name || 'Direct messages'} · #${msg.channel_name}`;
    const id = ce('span', 'message-id'); id.textContent = `id: ${msg.author_id}`;
    heading.append(author, time, location, id);
    const text = ce('p', 'result-copy');
    if (msg.content && regex) text.innerHTML = highlight(msg.content, regex);
    else text.textContent = msg.content || '(no text content)';
    content.append(heading, text);
    if (msg.attachment_files?.length || msg.attachments?.length) {
      const attachments = ce('div', 'rc-attachments');
      const files = msg.attachment_files?.length ? msg.attachment_files : msg.attachments.map((url, i) => ({url, filename: `image ${i + 1}`}));
      files.forEach(file => {
        const link = ce('a', 'rc-att'); link.href = file.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = file.filename || 'attachment';
        attachments.appendChild(link);
      });
      content.appendChild(attachments);
    }
    row.append(messageAvatar(msg.author_id, msg.avatar_url), content); fragment.appendChild(row);
  });
  results.replaceChildren(fragment);
}


function fmtBytes(b) {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(i > 0 ? 1 : 0)} ${u[i]}`;
}

function truncate(str, len) {
  return str.length > len ? str.slice(0, len - 1) + '…' : str;
}

// ── Live monitoring ───────────────────────────────────────────

function initLive() {
  $('stopAllLive').addEventListener('click', () => stopLiveChannels([]));
  $('clearFeed').addEventListener('click', () => {
    $('liveFeed').innerHTML = '<div class="live-feed-empty">Feed cleared.</div>';
  });
}

async function toggleLiveChannel(ch, guild, rowEl, btnEl) {
  btnEl.disabled = true;
  if (S.liveChannels.has(ch.id)) {
    await stopLiveChannels([ch.id]);
  } else {
    await startLiveChannels([{ id: ch.id, name: ch.name, guild_id: guild.id, guild_name: guild.name }]);
  }
  btnEl.disabled = false;
}

async function startLiveChannels(channels) {
  try {
    await api('/api/live/start', { method: 'POST', body: { channels } });
    channels.forEach(ch => S.liveChannels.add(ch.id));
    updateLiveBadge();
    renderMonitorList();
    connectLiveSSE();
    // Update any visible channel rows
    channels.forEach(ch => {
      const row = document.querySelector(`.ch-item[data-id="${ch.id}"]`);
      if (row) {
        row.classList.add('live');
        const lb = row.querySelector('.ch-live-btn');
        if (lb) { lb.title = 'Stop live monitor'; lb.textContent = 'stop monitor'; }
      }
    });
  } catch (e) { $('connectionStatus').textContent = `Could not start monitor: ${e.message}`; }
}

async function stopLiveChannels(channelIds) {
  try {
    await api('/api/live/stop', { method: 'POST', body: { channel_ids: channelIds } });
    const stopped = channelIds.length ? channelIds : [...S.liveChannels];
    stopped.forEach(cid => {
      S.liveChannels.delete(cid);
      const row = document.querySelector(`.ch-item[data-id="${cid}"]`);
      if (row) {
        row.classList.remove('live');
        const lb = row.querySelector('.ch-live-btn');
        if (lb) { lb.title = 'Start live monitor'; lb.textContent = 'monitor'; }
      }
    });
    updateLiveBadge();
    renderMonitorList();
  } catch (e) { $('connectionStatus').textContent = `Could not stop monitor: ${e.message}`; }
}

function connectLiveSSE() {
  if (S.liveES) return; // already connected
  const es = new EventSource('/api/live/events');
  S.liveES = es;

  es.onmessage = e => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'ping') return;

    if (ev.type === 'monitor_start' || ev.type === 'monitor_paused') {
      S.liveChannels.add(ev.channel_id);
      updateLiveBadge();
      renderMonitorList();
      const row = document.querySelector(`.ch-item[data-id="${ev.channel_id}"]`);
      if (row) row.classList.add('live');
    }
    if (ev.type === 'monitor_stop') {
      S.liveChannels.delete(ev.channel_id);
      updateLiveBadge();
      renderMonitorList();
      const row = document.querySelector(`.ch-item[data-id="${ev.channel_id}"]`);
      if (row) row.classList.remove('live');
    }
    if (ev.type === 'message') {
      appendLiveMessage(ev);
    }
  };

  es.onerror = () => {
    S.liveES = null;
    es.close();
    // Reconnect after 5s if there are still monitored channels
    if (S.liveChannels.size > 0) {
      setTimeout(connectLiveSSE, 5000);
    }
  };
}

function renderMonitorList() {
  const list = $('liveMonitorList');
  if (S.liveChannels.size === 0) {
    list.innerHTML = '<div class="live-empty-msg">No channels monitored. Use the monitor button beside a channel to start.</div>';
    return;
  }
  list.innerHTML = '';
  // Build from current live_monitors state (we track in S.liveChannels + guild data from SSE)
  // Re-fetch status for display names
  api('/api/live/status').then(data => {
    list.innerHTML = '';
    data.channels.forEach(ch => {
      const item = ce('div', 'live-monitor-item');
      item.dataset.cid = ch.channel_id;
      item.innerHTML =
        `<div class="lm-dot"></div>` +
        `<div class="lm-info"><div class="lm-channel">#${esc(ch.channel_name)}</div>` +
        `<div class="lm-guild">${esc(ch.guild_name)}</div></div>` +
        `<button class="lm-stop" title="Stop monitoring" data-cid="${ch.channel_id}">stop</button>`;
      item.querySelector('.lm-stop').addEventListener('click', () =>
        stopLiveChannels([ch.channel_id])
      );
      if (ch.paused) {
        item.querySelector('.lm-guild').textContent += ' · recovered, paused';
        const resume = ce('button', 'lm-stop'); resume.type = 'button'; resume.textContent = 'resume';
        resume.addEventListener('click', () => startLiveChannels([{id: ch.channel_id, name: ch.channel_name, guild_id: ch.guild_id, guild_name: ch.guild_name}]));
        item.appendChild(resume);
      }
      list.appendChild(item);
    });
    if (!data.channels.length) {
      list.innerHTML = '<div class="live-empty-msg">No channels monitored. Use the monitor button beside a channel to start.</div>';
    }
  }).catch(() => {});
}

function appendLiveMessage(ev) {
  const feed = $('liveFeed');
  // Remove empty placeholder
  const empty = feed.querySelector('.live-feed-empty');
  if (empty) empty.remove();

  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  const card = ce('article', 'live-msg');
  const body = ce('div', 'message-body');
  const heading = ce('div', 'message-heading');
  const author = ce('strong', 'message-author'); author.textContent = ev.author || ev.author_id;
  const time = ce('time', 'message-time'); time.dateTime = ev.timestamp;
  time.textContent = new Date(ev.timestamp).toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit', second: '2-digit'});
  const location = ce('span', 'message-location'); location.textContent = `${ev.guild} · #${ev.channel}`;
  heading.append(author, time, location);
  const text = ce('div', `live-msg-body${ev.content ? '' : ' empty'}`);
  text.textContent = ev.content || '(no text content)';
  body.append(heading, text);
  if (ev.attachments?.length) {
    const attachments = ce('div', 'live-msg-atts');
    ev.attachments.forEach(url => {
      const link = ce('a', 'rc-att'); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'image';
      attachments.appendChild(link);
    });
    body.appendChild(attachments);
  }
  card.append(messageAvatar(ev.author_id, ev.avatar_url), body);
  feed.appendChild(card);

  // Keep scroll anchored to bottom if user hasn't scrolled up
  if (atBottom) feed.scrollTop = feed.scrollHeight;

  // Cap feed at 200 cards to avoid memory bloat
  while (feed.children.length > 200) feed.removeChild(feed.firstChild);
}

function updateLiveBadge() {
  const badge = $('liveBadge');
  const count = S.liveChannels.size;
  if (count > 0) {
    badge.textContent = count;
    badge.classList.add('visible');
  } else {
    badge.classList.remove('visible');
    // Disconnect SSE when nothing is monitored
    if (S.liveES) {
      S.liveES.close();
      S.liveES = null;
    }
  }
}

// ── ChatML export ──────────────────────────────────────────────

let exportTarget = null; // { channelId, targetId, targetName }

function initExportModal() {
  $('closeExportModal').addEventListener('click', closeExportModal);
  $('runExportBtn').addEventListener('click', runExport);
}

function closeExportModal() {
  $('exportModalBg').classList.remove('visible');
  exportTarget = null;
}

async function openExportModal(dm) {
  exportTarget = { channelId: dm.id, targetId: null, targetName: null };
  $('exportOtherName').value = '';
  $('exportSystemPrompt').value = '';
  $('runExportBtn').disabled = true;
  $('exportParticipants').innerHTML = spinnerHTML();
  $('exportModalBg').classList.add('visible');

  try {
    const participants = await api(`/api/export/participants?channel_id=${encodeURIComponent(dm.id)}`);
    renderExportParticipants(participants);
  } catch {
    $('exportParticipants').innerHTML = '<div class="error-msg">Failed to load participants</div>';
  }
}

function renderExportParticipants(participants) {
  const box = $('exportParticipants');
  box.innerHTML = '';

  if (!participants.length) {
    box.innerHTML = '<div class="placeholder-msg">No scraped messages for this channel yet.</div>';
    return;
  }

  participants.forEach(p => {
    const el = ce('button', 'persona-item');
    el.type = 'button';
    el.setAttribute('aria-pressed', 'false');
    el.dataset.id = p.author_id;
    el.innerHTML =
      `<span class="persona-name">${esc(p.author_name)}</span>` +
      `<span class="persona-uid">${esc(p.author_id)}</span>`;
    el.addEventListener('click', () => {
      document.querySelectorAll('.persona-item').forEach(x => { x.classList.remove('selected'); x.setAttribute('aria-pressed', 'false'); });
      el.classList.add('selected');
      el.setAttribute('aria-pressed', 'true');
      exportTarget.targetId = p.author_id;
      exportTarget.targetName = p.author_name;
      $('runExportBtn').disabled = false;
    });
    box.appendChild(el);
  });
}

async function runExport() {
  if (!exportTarget?.targetId) return;
  const btn = $('runExportBtn');
  btn.disabled = true;
  btn.textContent = 'exporting…';

  const body = {
    channel_id:     exportTarget.channelId,
    target_id:      exportTarget.targetId,
    other_name:     $('exportOtherName').value.trim() || null,
    system_prompt:  $('exportSystemPrompt').value.trim() || null,
  };

  try {
    // Not using the shared api() helper here: that always parses the
    // response as JSON, but this endpoint returns a raw .jsonl file.
    const r = await fetch('/api/export/chatml', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.detail || `HTTP ${r.status}`);
    }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `chatml_${exportTarget.channelId}.jsonl`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    closeExportModal();
  } catch (e) {
    alert(`Export failed: ${e.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'export .jsonl';
  }
}

// ── Utilities ────────────────────────────────────────────────
function $(id)           { return document.getElementById(id); }
function ce(tag, cls)    { const el = document.createElement(tag); if (cls) el.className = cls; return el; }
function esc(s)          { return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function n(x)            { return Number(x).toLocaleString(); }
function initial(name)   { return (name || '?').replace(/^The\s+/i,'').charAt(0).toUpperCase(); }
function spinnerHTML()   { return '<div class="spinner-wrap"><div class="spinner"></div></div>'; }

// Match on the raw text, then escape each piece — highlighting escaped HTML
// instead would let a query like "amp" or "lt" match inside an entity and
// tear it apart on screen.
function highlight(raw, regex) {
  let out = '';
  let last = 0;
  let m;
  while ((m = regex.exec(raw))) {
    out += esc(raw.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  return out + esc(raw.slice(last));
}

async function api(url, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {}, signal: opts.signal, priority: opts.priority };
  if (opts.body) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const r = await fetch(url, init);
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.detail || `HTTP ${r.status}`);
  }
  return r.json();
}
