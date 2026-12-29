'use strict';

const SEARCH_PAGE_SIZE = 50;

function messageAvatar(authorId, avatarUrl) {
  let hash = 0;
  for (const char of String(authorId)) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const avatar = document.createElement('div');
  avatar.className = `message-avatar avatar-${'abcdef'[hash % 6]}`;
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

// Keep all text inert and bound the number of nodes even for repeated hits.
function putText(parent, text, regex) {
  if (!regex) { parent.textContent = text; return; }
  regex.lastIndex = 0;
  let end = 0;
  let match = regex.exec(text);
  for (let spans = 0; match && spans < 64; spans++) {
    const start = match.index;
    if (start > end) parent.append(document.createTextNode(text.slice(end, start)));
    do {
      end = regex.lastIndex;
      match = regex.exec(text);
    } while (match && match.index === end);
    const mark = document.createElement('mark');
    mark.textContent = text.slice(start, end);
    parent.append(mark);
  }
  if (end < text.length) parent.append(document.createTextNode(text.slice(end)));
}

// Shared by Browse and the read-only search viewer.
class SearchPages {
  constructor(pagination, status, fetchPage, navigate) {
    this.pagination = pagination;
    this.status = status;
    this.fetchPage = fetchPage;
    this.pages = new Map();
    this.number = new Intl.NumberFormat();
    this.navigate = navigate;
    this.previous = this.button('Previous', 'previousPage');
    this.next = this.button('Next', 'nextPage');
    this.numbers = document.createElement('div');
    this.numbers.className = 'page-numbers';
    this.position = document.createElement('span');
    this.position.id = 'pageNumber';
    this.position.className = 'page-readout';
    this.previous.addEventListener('click', () => {
      const {data, page, previousPage} = this.visible;
      const exact = this.total != null && !data.scan;
      this.navigate(exact ? page - 1 : previousPage, exact);
    });
    this.next.addEventListener('click', () => this.navigate(this.visible.page + 1, false));
    this.pagination.replaceChildren(this.previous, this.numbers, this.next, this.position);
  }

  button(text, id) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'page-control';
    button.textContent = text;
    if (id) button.id = id;
    return button;
  }

  editJump(button, pages) {
    const input = document.createElement('input');
    const position = this.position.textContent;
    const range = `1 to ${this.number.format(pages)}`;
    input.className = 'page-control';
    input.style.inlineSize = button.style.inlineSize;
    input.type = 'text';
    input.autocomplete = 'off';
    input.inputMode = 'numeric';
    input.placeholder = '…';
    input.setAttribute('aria-label', `Page number, ${range}`);
    const restore = () => {
      if (!input.isConnected) return;
      input.replaceWith(button);
      this.position.textContent = position;
    };
    input.addEventListener('blur', restore, {once: true});
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
      this.position.textContent = position;
    });
    input.addEventListener('keydown', event => {
      if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
      event.preventDefault();
      const target = Number(input.value);
      if (event.key === 'Enter' && (!/^\d+$/.test(input.value) || !Number.isSafeInteger(target) || target < 1 || target > pages)) {
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute('aria-describedby', this.position.id);
        this.position.textContent = `Enter a page from ${range}`;
        input.select();
        return;
      }
      restore();
      button.focus({preventScroll: true});
      if (event.key === 'Enter') this.navigate(target, true);
    });
    button.replaceWith(input);
    input.focus({preventScroll: true});
  }

  renderPagination(data, page, pages) {
    const hasMore = data.has_more ?? page < data.pages;
    const numbered = pages != null && !data.scan;
    this.pagination.hidden = page === 1 && !hasMore && !pages;
    this.previous.disabled = page === 1;
    this.previous.textContent = !numbered && this.visible.previousPage < page - 1 ? 'First page' : 'Previous';
    this.next.disabled = !hasMore;
    this.next.textContent = data.partial ? 'Search older' : 'Next';
    this.position.textContent = numbered ? `Page ${this.number.format(page)} of ${this.number.format(pages)}`
      : pages == null ? `Page ${this.number.format(page)}` : `${this.number.format(pages)} pages`;
    this.numbers.replaceChildren();
    if (!pages) return;

    const start = Math.max(1, Math.min(page - 1, pages - 2));
    const displayed = new Set([1, start, start + 1, start + 2, pages]);
    let previous = 0;
    for (const target of displayed) {
      if (target > pages) continue;
      if (target - previous > 1) {
        const jump = this.button('…');
        jump.setAttribute('aria-label', 'Jump to page');
        jump.style.inlineSize = `max(40px, calc(${String(pages).length}ch + 12px))`;
        jump.addEventListener('click', () => this.editJump(jump, pages));
        this.numbers.append(jump);
      }
      const button = this.button(this.number.format(target));
      button.setAttribute('aria-label', `Page ${this.number.format(target)}`);
      if (numbered && target === page) button.setAttribute('aria-current', 'page');
      else button.addEventListener('click', () => this.navigate(target, true));
      this.numbers.append(button);
      previous = target;
    }
  }

  reset() {
    this.cancelPrefetch();
    this.countRequest?.abort();
    this.countRequest = null;
    this.countUnavailable = false;
    this.total = null;
    this.pages.clear();
    this.visible = null;
    this.changed = false;
  }

  cancelPrefetch() {
    this.observer?.disconnect();
    this.observer = null;
    this.pending?.controller.abort();
    this.pending = null;
  }

  key(params) {
    const sorted = new URLSearchParams(params);
    sorted.sort();
    return sorted.toString();
  }

  prefetch(params) {
    if (navigator.connection?.saveData || !('IntersectionObserver' in window)) return;
    const key = this.key(params);
    if (this.pages.has(key)) return;
    const observer = new IntersectionObserver(entries => {
      if (this.observer !== observer || !entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      this.observer = null;
      const controller = new AbortController();
      const promise = this.fetchPage(params, {signal: controller.signal, priority: 'low'})
        .catch(() => null);
      this.pending = {key, controller, promise};
    }, {rootMargin: '0px 0px 900px'});
    this.observer = observer;
    observer.observe(this.pagination);
  }

  pin(data, params, address) {
    if (data.max_id == null) return;
    const generation = params.get('generation') || data.generation;
    this.changed ||= generation !== data.generation;
    for (const query of [params, address]) {
      query.set('max_id', data.max_id);
      query.set('generation', generation);
    }
  }

  async load(params, signal) {
    params.set('stable', 'true');
    signal.throwIfAborted();
    const key = this.key(params);
    const pending = this.pending?.key === key ? this.pending : null;
    if (!pending) this.cancelPrefetch();
    if (this.pages.has(key)) return this.pages.get(key);
    let data;
    if (pending) {
      const abort = () => pending.controller.abort();
      signal.addEventListener('abort', abort, {once: true});
      this.pending = null;
      try {
        data = await pending.promise;
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    signal.throwIfAborted();
    data ??= await this.fetchPage(params, {signal});
    signal.throwIfAborted();
    this.pages.set(key, data);
    if (this.pages.size > 3) this.pages.delete(this.pages.keys().next().value);
    return data;
  }

  describe(data, page, limit) {
    const format = value => this.number.format(value);
    const numbered = !data.scan || (page === 1 && !data.has_more);
    const pages = this.total == null || !numbered ? null : Math.ceil(this.total / limit);
    const position = pages === 0 ? '0 pages'
      : pages != null && page <= pages ? `Page ${format(page)} of ${format(pages)}`
      : `Page ${format(page)}`;
    const count = this.total == null ? `${format(data.messages.length)} shown`
      : `${format(this.total)} ${this.total === 1 ? 'result' : 'results'}`;
    const detail = data.partial ? ' · More history remains'
      : this.countUnavailable && this.total == null ? ' · Total unavailable'
      : this.total == null ? ' · Counting…' : '';
    this.status.textContent = `${count} · ${position}${detail}`;
    if (this.changed) {
      const refresh = this.button('Refresh results');
      refresh.addEventListener('click', () => {
        const url = new URL(location.href);
        const scope = url.searchParams.get('scope_before');
        for (const key of ['max_id', 'generation', 'page', 'offset', 'before', 'scan']) url.searchParams.delete(key);
        if (scope) url.searchParams.set('before', scope);
        location.assign(url);
      });
      this.status.append(' · Archive changed. ', refresh);
    }
    this.renderPagination(data, page, this.total == null ? null : Math.ceil(this.total / limit));
  }

  summarize(data, page, params, {scopeBefore = null, previousPage = page - 1} = {}) {
    const limit = Number(params.get('limit'));
    if (data.total != null) {
      this.total = data.total;
    } else if (page === 1 && !data.has_more && params.get('before') === scopeBefore) {
      this.total = data.messages.length;
    } else if (this.total == null && !this.countRequest && !this.countUnavailable) {
      const query = new URLSearchParams(params);
      for (const key of ['page', 'limit', 'scan', 'cursor', 'before', 'search', 'profile', 'offset']) query.delete(key);
      if (scopeBefore) query.set('before', scopeBefore);
      const request = new AbortController();
      this.countRequest = request;
      fetch(`/api/search/count?${query}`, {signal: request.signal, priority: 'low', cache: 'no-store'})
        .then(response => response.ok ? response.json() : null)
        .then(count => {
          if (!request.signal.aborted) this.total = count?.total ?? null;
        })
        .catch(() => {})
        .finally(() => {
          if (request.signal.aborted) return;
          this.countRequest = null;
          this.countUnavailable = this.total == null;
          this.describe(this.visible.data, this.visible.page, this.visible.limit);
        });
    }
    this.visible = {data, page, limit, previousPage};
    this.describe(data, page, limit);
  }
}
