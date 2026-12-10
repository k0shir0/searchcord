'use strict';
const $ = selector => document.querySelector(selector);
const form = $('#searchForm');
const searchInput = $('#searchInput');
const filters = [...document.querySelectorAll('[data-param]')];
const dateFields = [$('#dateFrom'), $('#dateTo')];
const number = new Intl.NumberFormat();
const dateFormat = new Intl.DateTimeFormat(undefined, {dateStyle:'medium', timeStyle:'short'});
const searchPages = new SearchPages($('#pagination'), $('#resultStatus'),
  (params, {signal, priority}) => json(`/api/search?${params}`, signal, priority), navigatePage);
let request, generation = 0, current = null, page = 1;
let cursors = [null];
let activeProfile = null, profileRequest = 0;
const suggestionRequests = new Map();
const suggestionTimers = new Map();
const profileView = new SearchcordProfile($('#profileHost'), {
  onServer: (uid, guild) => {
    const params=new URLSearchParams({profile:uid,author_id:uid,guild_id:guild});
    if($('#profileMessageQuery').value.trim())params.set('q',$('#profileMessageQuery').value.trim());
    cursors=[null];run(params);
  }
});

function tray(open) {
  $('#queryBlock').classList.toggle('is-expanded', open);
  searchInput.setAttribute('aria-expanded', String(open));
  $('#filterTray').inert = !open;
}
function error(message = '') {
  $('#searchError').textContent = message;
  $('#searchError').hidden = !message;
}
async function json(url, signal, priority) {
  const response = await fetch(url, {signal, priority, cache:'no-store'});
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : 'Check your search and filters, then try again.');
  return data;
}
function filterId(input) {
  const value = input.value.trim();
  if (!value) return '';
  if (/^\d+$/.test(value)) return value;
  const match = value.match(/ · (\d+)$/);
  if (match) return match[1];
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', 'searchError');
  tray(true);
  input.focus();
  throw new Error(`Choose a ${input.dataset.kind} suggestion or enter its Discord ID.`);
}
function parameters() {
  const params = new URLSearchParams();
  const q = searchInput.value.trim();
  if (q) params.set('q', q);
  for (const input of filters) {
    const id = filterId(input);
    if (id) params.set(input.dataset.param, id);
  }
  for (const input of dateFields) if (input.value) params.set(input.name, input.value);
  if (dateFields[0].value && dateFields[1].value && dateFields[0].value > dateFields[1].value) {
    tray(true);
    dateFields[1].setAttribute('aria-invalid','true');
    dateFields[1].setAttribute('aria-describedby','searchError');
    dateFields[1].focus();
    throw new Error('From date must be on or before the to date.');
  }
  return params;
}
function putText(parent, text, regex) {
  // Text nodes keep archived HTML inert. Highlight only the literal search phrase.
  if (!regex) { parent.textContent = text; return; }
  let last = 0;
  let match;
  while ((match = regex.exec(text))) {
    if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
    const mark = document.createElement('mark');
    mark.textContent = match[0]; parent.append(mark);
    last = match.index + match[0].length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function messageAvatar(authorId, avatarUrl) {
  let hash = 0;
  for (const char of String(authorId)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const avatar = element('div', `message-avatar avatar-${'abcdef'[hash % 6]}`);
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

function render(messages, query) {
  const fragment = document.createDocumentFragment();
  const highlight = query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null;
  for (const message of messages) {
    const row = element('article', 'result-row');
    row.dataset.id = message.id;
    const body = element('div', 'message-body');
    const heading = element('div', 'message-heading');
    const author = element('button', 'message-author profile-author', message.author_name || message.author_id);
    author.type = 'button'; author.dataset.profileId = message.author_id;
    const timestamp = new Date(message.timestamp);
    const time = element('time', 'message-time', Number.isNaN(timestamp.valueOf()) ? 'Unknown date' : dateFormat.format(timestamp));
    if (!Number.isNaN(timestamp.valueOf())) time.dateTime = message.timestamp;
    const location = element('span', 'message-location', `${message.guild_name || 'Direct messages'} · #${message.channel_name || 'unknown channel'}`);
    const id = element('span', 'message-id', `id: ${message.author_id}`);
    heading.append(author, time, location, id);
    const text = element('p', 'result-copy');
    putText(text, message.content || '(no text content)', highlight);
    body.append(heading, text);
    if (message.attachment_files?.length || message.attachments?.length) {
      const attachments = element('div','rc-attachments');
      const files = message.attachment_files?.length ? message.attachment_files :
        message.attachments.map((url,index)=>({url,filename:`image ${index+1}`}));
      files.forEach(({url,filename}) => {
        const link = element('a','rc-att',filename);
        link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        attachments.append(link);
      });
      body.append(attachments);
    }
    row.append(messageAvatar(message.author_id, message.avatar_url), body);
    fragment.append(row);
  }
  $('#messages').replaceChildren(fragment);
  $('#emptyState').hidden = messages.length > 0;
}
$('#messages').addEventListener('click', event => {
  const author = event.target.closest('button[data-profile-id]');
  if (author) openProfile(author.dataset.profileId);
});
async function run(params, {push=true, cursor=null, offset=null, targetPage=1, scroll=true, paging=false} = {}) {
  const body = $('#resultBody');
  if (paging && body.getAttribute('aria-busy') === 'true') return;
  request?.abort();
  request = new AbortController();
  const version = ++generation;
  error();
  $('#results').hidden = false;
  body.setAttribute('aria-busy','true');
  body.classList.toggle('is-searching', !paging);
  if (!paging) {
    searchPages.reset();
    $('#resultStatus').textContent = 'Searching…';
    $('#pagination').hidden = true;
  }
  const url = new URLSearchParams(params);
  url.set('limit', SEARCH_PAGE_SIZE);
  if (cursor) url.set('before', cursor);
  if (offset != null) url.set('offset', offset);
  try {
    const data = await searchPages.load(url, request.signal);
    if (version !== generation) return;
    if (offset != null && current?.has('scan')) cursors = [cursors[0]];
    if (data.scan) { params.set('scan','true'); url.set('scan','true'); }
    current = new URLSearchParams(params);
    const nextCursor = data.next_cursor;
    page = targetPage;
    if (offset == null) cursors[page - 1] = cursor;
    if (nextCursor) cursors[page] = nextCursor;
    render(data.messages, params.get('q') || '');
    searchPages.summarize(data, page, url, {
      scopeBefore: cursors[0] ?? null,
      previousPage: cursors[page - 2] === undefined ? 1 : page - 1
    });
    $('#emptyState').hidden = data.partial || data.messages.length > 0;
    if (nextCursor && !data.partial) {
      const next = new URLSearchParams(url);
      next.delete('offset');
      next.set('before', nextCursor);
      searchPages.prefetch(next);
    }
    if (push) {
      const address = new URLSearchParams(url);
      address.delete('limit');
      address.set('search','1');
      address.set('page', page);
      if (cursors[0]) address.set('scope_before', cursors[0]);
      history.pushState({cursors, page}, '', `?${address}`);
    }
    if (scroll) {
      $('#resultsTitle').focus({preventScroll: true});
      $('#results').scrollIntoView({behavior:paging || matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block:'start'});
    }
  } catch (exception) {
    if (exception.name === 'AbortError' || version !== generation) return;
    error(exception.message || 'Could not connect. Check the display server and try again.');
    if (paging) {
      $('#resultStatus').textContent = `Page ${targetPage} could not load. ${exception.message}`;
    } else {
      $('#messages').replaceChildren();
      $('#emptyState').hidden = true;
      $('#resultStatus').textContent = 'Search failed. Try again using the search above.';
    }
  } finally {
    if (version === generation) {
      body.setAttribute('aria-busy','false');
      body.classList.remove('is-searching');
    }
  }
}
async function submitSearch(scroll = false) {
  const profileVersion=++profileRequest;
  request?.abort(); generation++;
  $('#resultBody').setAttribute('aria-busy','false');
  $('#resultBody').classList.remove('is-searching');
  try {
    const raw=searchInput.value.trim();
    if(raw.startsWith('@')) {
      const id=raw.match(/^@(?:.* · )?([0-9]+)$/)?.[1];
      if(id){await openProfile(id);return;}
      const name=raw.slice(1).trim();
      if(!name)throw new Error('Type a username or user ID after @.');
      const suggestions=await json(`/api/suggestions/author?q=${encodeURIComponent(name)}`);
      if(profileVersion!==profileRequest)return;
      const exact=suggestions.filter(row=>[row.username,row.name].some(value=>value?.toLocaleLowerCase()===name.toLocaleLowerCase()));
      const match=exact.length===1?exact[0]:(suggestions.length===1?suggestions[0]:null);
      if(!match)throw new Error('Choose an author suggestion to open their profile.');
      await openProfile(match.id);return;
    }
    closeProfile(false);
    const params = parameters();
    cursors = [null];
    run(params, {scroll});
  } catch (exception) { error(exception.message); }
}
form.addEventListener('submit', event => { event.preventDefault(); submitSearch(true); });
const banner = $('#queryBlock');
const filterTray = $('#filterTray');
const filterForm = $('#filterForm');
const filterControls = [...filterForm.querySelectorAll('label, button')];
const prompts = [searchInput.placeholder, 'try “bug reports”', 'try “meeting notes”', 'try “weekend plans”'];
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let promptIndex = 0;
setInterval(() => {
  if (reducedMotion.matches || document.hidden || searchInput.value || document.activeElement === searchInput) return;
  promptIndex = (promptIndex + 1) % prompts.length;
  searchInput.placeholder = prompts[promptIndex];
}, 4000);

filterForm.addEventListener('submit', e => { e.preventDefault(); submitSearch(true); });
searchInput.addEventListener('focus', () => tray(true));
searchInput.addEventListener('click', () => tray(true));
banner.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !filterTray.inert) {
    searchInput.focus();
    tray(false);
  }
});
document.addEventListener('pointerdown', e => {
  if (!banner.contains(e.target)) tray(false);
});
banner.addEventListener('click', e => {
  if (filterTray.inert || form.contains(e.target) || filterControls.some(control => control.contains(e.target))) return;
  const style = getComputedStyle(banner);
  const queryClearance = parseFloat(style.getPropertyValue('--query-clearance'));
  const filterClearance = parseFloat(style.getPropertyValue('--filter-clearance'));
  const near = (control, clearance) => {
    const {left, right, top, bottom} = control.getBoundingClientRect();
    return e.clientX >= left - clearance && e.clientX <= right + clearance &&
      e.clientY >= top - clearance && e.clientY <= bottom + clearance;
  };
  if (!near(form, queryClearance) && !filterControls.some(control => near(control, filterClearance))) {
    tray(false);
  }
});
banner.addEventListener('focusout', e => {
  if (e.relatedTarget && !banner.contains(e.relatedTarget)) tray(false);
});
document.addEventListener('keydown', event => {
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.closest('input,textarea,select,[contenteditable]')) {
    event.preventDefault(); focusSearch();
  }
});
for (const input of [searchInput, ...filters, ...dateFields]) input.addEventListener('input', () => {
  input.removeAttribute('aria-invalid'); error();
});
filterForm.addEventListener('reset', event => {
  event.preventDefault();
  for (const input of [...filters,...dateFields]) { input.value = ''; input.removeAttribute('aria-invalid'); }
  for (const controller of suggestionRequests.values()) controller.abort();
  for (const timer of suggestionTimers.values()) clearTimeout(timer);
  document.querySelectorAll('datalist').forEach(list => list.replaceChildren());
  $('#suggestionStatus').textContent = '';
  error(); submitSearch();
});
for (const input of filters) {
  const suggest = () => {
    clearTimeout(suggestionTimers.get(input));
    suggestionRequests.get(input)?.abort();
    input.list.replaceChildren();
    const value = input.value.trim();
    if (/ · \d+$/.test(value) || /^\d+$/.test(value)) return;
    suggestionTimers.set(input, setTimeout(async () => {
      const controller = new AbortController();
      suggestionRequests.set(input, controller);
      const params = new URLSearchParams({q:value});
      if (input.id === 'channel') {
        const guild = $('#guild').value.trim().match(/(?:^| · )(\d+)$/);
        if (guild) params.set('guild_id',guild[1]);
      }
      try {
        const rows = await json(`/api/suggestions/${input.dataset.kind}?${params}`,controller.signal);
        if (input.value.trim() !== value) return;
        input.list.replaceChildren(...rows.map(row => {
          const option = document.createElement('option');
          const name = row.name.normalize('NFKC').replace(/^[^\p{L}\p{N}]+/u, '') || row.name;
          option.value = `${input.id === 'channel' ? '#' : ''}${name} · ${row.id}`;
          option.label = row.name;
          return option;
        }));
        $('#suggestionStatus').textContent = '';
      } catch (exception) {
        if (exception.name !== 'AbortError') $('#suggestionStatus').textContent = 'Suggestions unavailable. You can still enter an ID.';
      }
    },180));
  };
  input.addEventListener('focus',suggest);
  input.addEventListener('input',suggest);
}
$('#guild').addEventListener('input', () => {
  $('#channel').value = ''; $('#channelOptions').replaceChildren();
  suggestionRequests.get($('#channel'))?.abort();
  clearTimeout(suggestionTimers.get($('#channel')));
});
for (const input of [...filters, ...dateFields]) input.addEventListener('change', () => submitSearch());
function navigatePage(targetPage, exact) {
  if (!current) return;
  const cursor = cursors[targetPage - 1];
  if (exact && (current.has('scan') || cursor === undefined)) {
    const params = new URLSearchParams(current);
    params.delete('scan');
    const offset = (targetPage - 1) * SEARCH_PAGE_SIZE;
    run(params, {cursor:cursors[0], offset, targetPage, paging:true});
  } else {
    run(current, {cursor, targetPage, paging:true});
  }
}
function focusSearch() {
  if(activeProfile)setProfileSearch(true);
  else searchInput.focus();
}
function setProfileSearch(open) {
  $('#profileMessageForm').hidden=!open;
  $('#profileSearchToggle').setAttribute('aria-expanded',String(open));
  if(open)$('#profileMessageQuery').focus();
}
$('#editSearch').addEventListener('click', focusSearch);
function restore() {
  const url = new URLSearchParams(location.search);
  const cursor = url.get('before');
  const addressPage = Number(url.get('page'));
  const targetPage = Number.isSafeInteger(addressPage) && addressPage > 0 ? addressPage : history.state?.page || 1;
  const offset = url.get('offset') ?? (targetPage > 1 && !cursor ? (targetPage - 1) * SEARCH_PAGE_SIZE : null);
  const scope = url.get('scope_before') ?? (targetPage === 1 ? cursor : null);
  cursors = history.state?.cursors || [scope];
  if (offset == null && cursor) cursors[targetPage - 1] = cursor;
  for (const key of ['before', 'offset', 'page', 'scope_before']) url.delete(key);
  searchInput.value = url.get('q') || '';
  filters.forEach(input => {input.value = url.get(input.dataset.param) || '';});
  dateFields.forEach(input => {input.value = url.get(input.name) || '';});
  error(); tray(false);
  if(url.has('profile')) {
    openProfile(url.get('profile'),{push:false,params:url,cursor,offset,targetPage,scroll:false});return;
  }
  closeProfile(false);
  if (!url.has('search') && !url.has('q')) {
    request?.abort(); generation++;
    searchPages.reset();
    $('#results').hidden = true;
    $('#resultBody').setAttribute('aria-busy','false');
    return;
  }
  url.delete('search');
  run(url, {push:false,cursor,offset,targetPage,scroll:false});
}
async function openProfile(uid,{push=true,params=null,cursor=null,offset=null,targetPage=1,scroll=true}={}) {
  profileRequest++; activeProfile=uid;
  request?.abort();generation++;
  document.body.classList.add('has-profile');$('#profileSection').hidden=false;$('#profileSearchToggle').hidden=false;
  $('#profileMessageQuery').value=params?.get('q')||'';
  setProfileSearch(false);
  searchInput.value=`@${uid}`;tray(false);
  if(!params)cursors=[null];
  const query=new URLSearchParams(params||{});query.delete('before');query.delete('search');
  query.set('profile',uid);query.set('author_id',uid);
  const profileLoading=profileView.open(uid);
  const resultsLoading=run(query,{push,cursor,offset,targetPage,scroll:false});
  if(scroll){
    $('#closeProfile').focus({preventScroll:true});
    $('#profileSection').scrollIntoView({behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth',block:'start'});
  }
  await Promise.all([profileLoading,resultsLoading]);
}
function closeProfile(reset=true) {
  activeProfile=null;profileView.close();$('#profileSection').hidden=true;$('#profileSearchToggle').hidden=true;$('#profileMessageForm').hidden=true;
  document.body.classList.remove('has-profile');
  if(reset){profileRequest++;request?.abort();generation++;searchPages.reset();searchInput.value='';$('#results').hidden=true;history.pushState(null,'',location.pathname);searchInput.focus();}
}
$('#closeProfile').addEventListener('click',()=>closeProfile());
$('#profileSearchToggle').addEventListener('click',()=>{
  setProfileSearch($('#profileMessageForm').hidden);
});
document.addEventListener('pointerdown',event=>{
  if(!$('#profileMessageForm').contains(event.target)&&!$('#profileSearchToggle').contains(event.target))setProfileSearch(false);
});
$('#profileMessageForm').addEventListener('keydown',event=>{
  if(event.key==='Escape'){event.preventDefault();setProfileSearch(false);$('#profileSearchToggle').focus();}
});
$('#profileMessageForm').addEventListener('submit',event=>{
  event.preventDefault();if(!activeProfile)return;
  const params=new URLSearchParams({profile:activeProfile,author_id:activeProfile});
  if($('#profileMessageQuery').value.trim())params.set('q',$('#profileMessageQuery').value.trim());
  setProfileSearch(false);$('#profileSearchToggle').focus();
  cursors=[null];run(params,{scroll:false});
});
let mentionTimer, mentionRequest;
searchInput.addEventListener('input',()=>{
  profileRequest++;clearTimeout(mentionTimer);mentionRequest?.abort();$('#profileOptions').replaceChildren();
  const value=searchInput.value.trim();if(!value.startsWith('@')||value.includes(' · '))return;
  mentionTimer=setTimeout(async()=>{
    mentionRequest=new AbortController();
    try{
      const rows=await json(`/api/suggestions/author?q=${encodeURIComponent(value.slice(1))}`,mentionRequest.signal);
      if(searchInput.value.trim()!==value)return;
      $('#profileOptions').replaceChildren(...rows.map(row=>{const option=document.createElement('option');option.value=`@${row.username||row.name} · ${row.id}`;option.label=row.name;return option;}));
    }catch(exception){if(exception.name!=='AbortError')error('Author suggestions unavailable. You can still enter @ followed by a user ID.');}
  },180);
});
window.addEventListener('popstate', restore);
json('/api/summary').then(data => {
  $('#messageTotal').textContent = number.format(data.messages);
  $('#serverTotal').textContent = number.format(data.servers);
  document.body.dataset.archiveReady = 'true';
}).catch(exception => {
  $('#messageTotal').textContent = 'Unavailable'; $('#serverTotal').textContent = 'Unavailable';
  $('#archiveError').textContent = exception.message;
  $('#archiveError').hidden = false;
});
restore();
