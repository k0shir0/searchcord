'use strict';

// Collection automation shares the existing queue, limits, and progress panel.
let inviteJob = null;
let invitePoll = null;
let inviteJoined = 0;
let inviteVersion = 0;
let inviteDismissing = false;
let indexingGuild = null;
let profileIndexResult = null;

function initCollectionAutomation() {
  $('inviteForm').addEventListener('submit', startInvites);
  $('inviteInput').addEventListener('input', () => $('inviteInput').removeAttribute('aria-invalid'));
  $('stopInvites').addEventListener('click', stopInvites);
  const resume = ce('button', 'btn-ghost'); resume.type = 'button'; resume.id = 'resumeInvites';
  resume.textContent = 'resume pending invites'; resume.hidden = true;
  $('stopInvites').after(resume);
  resume.addEventListener('click', async () => {
    resume.disabled = true;
    try {
      const {job} = await api(`/api/invites/${encodeURIComponent(inviteJob.id)}/resume`, {method: 'POST'});
      renderInvites(job); scheduleInvitePoll();
    } catch (error) { $('inviteStatus').textContent = `Could not resume: ${error.message}`; }
    finally { resume.disabled = false; }
  });
  $('scanServer').addEventListener('click', () => { if (S.guild) scanGuild(S.guild); });
  $('indexProfiles').addEventListener('click', indexProfiles);
  renderProfileIndex();
  refreshInvites();
}

function renderProfileIndex() {
  const guild = $('source-channels').hidden ? null : S.guild;
  const button = $('indexProfiles');
  button.disabled = !guild;
  button.setAttribute('aria-disabled', String(!!indexingGuild));

  let message = 'Select a server to index profiles.';
  if (indexingGuild) {
    message = `Indexing profiles in ${indexingGuild.name}…`;
  } else if (guild) {
    const result = profileIndexResult;
    message = result?.guildId === guild.id && result.accountRevision === S.accountRevision
      ? result.message
      : `Save usernames and display names in ${guild.name}. Requires Manage Server permission.`;
  }
  $('profileIndexStatus').textContent = message;
}

async function indexProfiles() {
  if ($('indexProfiles').disabled || indexingGuild) return;
  const guild = S.guild;
  const accountRevision = S.accountRevision;
  indexingGuild = guild;
  renderProfileIndex();

  let message;
  try {
    const {count} = await api(`/api/guilds/${encodeURIComponent(guild.id)}/members`, {method: 'POST'});
    message = `Indexed ${n(count)} ${count === 1 ? 'profile' : 'profiles'} in ${guild.name}.`;
  } catch (error) {
    message = `Could not index profiles in ${guild.name}. ${error.message}`;
  } finally {
    profileIndexResult = {guildId: guild.id, accountRevision, message};
    indexingGuild = null;
    renderProfileIndex();
  }
}

async function scanGuild(guild) {
  if (collectionQueue.view().scanning.includes(String(guild.id))) return;
  $('scanStatus').textContent = `Checking readable channels in ${guild.name}…`;
  const result = await collectionQueue.scan(guild, () => selectGuild(guild, true));
  switch (result.state) {
    case 'ignored': return;
    case 'stale':
      $('scanStatus').textContent = 'Selected account changed. Scan the server again with the new account.';
      return;
    case 'failed':
      $('scanStatus').textContent = `Could not scan ${guild.name}. Check the channel error and try again. Your queue is kept.`;
      return;
  }
  const summary = `${result.available} readable ${result.available === 1 ? 'channel' : 'channels'}; ${result.skipped} with “bot” skipped.`;
  const messages = {
    empty: 'Nothing to queue.',
    suspended: 'Queued; automatic start paused because collection was stopped, cleared or failed.',
    waiting: result.added ? 'Added to the queue; starts after the current job.' : 'Already queued in the current job.',
    appended: 'Added to the current scrape.',
    append_failed: `Could not add to the current scrape: ${result.error}. Your queue is kept.`,
    starting: 'Starting the collection queue.',
  };
  $('scanStatus').textContent = `${guild.name}: ${summary} ${messages[result.state]}`;
}

async function startInvites(event) {
  event.preventDefault();
  if (inviteJob?.running || $('startInvites').disabled) return;
  ++inviteVersion;
  $('startInvites').disabled = true;
  $('inviteInput').removeAttribute('aria-invalid');
  $('inviteStatus').textContent = 'Starting invite queue…';
  try {
    const data = await api('/api/invites/start', {method: 'POST', body: {invites: $('inviteInput').value}});
    inviteJoined = 0;
    renderInvites(data.job);
    scheduleInvitePoll();
  } catch (error) {
    $('inviteStatus').textContent = `Could not start: ${error.message}`;
    $('inviteInput').setAttribute('aria-invalid', 'true');
    $('startInvites').disabled = false;
    // A second tab may own a running queue. Recover its actual status.
    if (inviteJob?.running) scheduleInvitePoll();
  }
}

function scheduleInvitePoll() {
  clearTimeout(invitePoll);
  invitePoll = setTimeout(refreshInvites, 1000);
}

async function refreshInvites() {
  const version = inviteVersion;
  try {
    const {job} = await api('/api/invites/status');
    if (version !== inviteVersion) return;
    renderInvites(job);
    if (job?.running) scheduleInvitePoll();
  } catch (error) {
    if (version !== inviteVersion) return;
    if (inviteJob?.running) {
      $('inviteStatus').textContent = `Could not refresh progress: ${error.message}. Reconnecting; the server keeps the invite queue.`;
      scheduleInvitePoll();
    }
  }
}

function renderInvites(job) {
  inviteJob = job;
  $('startInvites').disabled = !!job?.running;
  $('inviteInput').disabled = !!job?.running;
  $('stopInvites').hidden = !job?.running;
  $('stopInvites').disabled = false;
  $('resumeInvites').hidden = !job?.paused;
  const list = $('inviteResults');
  list.replaceChildren();
  list.hidden = !job?.items.length;
  if (!job || (!job.items.length && !job.running)) {
    $('inviteStatus').textContent = '';
    inviteJoined = 0;
    return;
  }
  const joined = job.items.filter(item => item.status === 'joined').length;
  const wait = job.running && job.wait_seconds ? ` Next attempt in ${job.wait_seconds}s.` : '';
  $('inviteStatus').textContent = `${joined}/${job.items.length} joined. ${job.message}${wait}`;
  job.items.forEach(item => {
    const row = ce('li', 'invite-result');
    const removable = item.status === 'joined' || item.status === 'failed';
    const name = ce(removable ? 'button' : 'span', 'invite-name');
    name.textContent = item.guild_name ? `${item.guild_name} · ${item.code}` : item.code;
    if (removable) {
      name.type = 'button';
      name.title = 'Remove from invite results';
      name.setAttribute('aria-label', `Remove ${name.textContent} from invite results`);
      name.addEventListener('click', () => dismissInviteResult(job.id, item, name));
    }
    const detail = ce('span', 'invite-detail'); detail.textContent = item.message;
    const status = ce('strong'); status.textContent = item.status;
    row.append(name, detail, status); list.appendChild(row);
  });
  if (joined > inviteJoined) { inviteJoined = joined; loadGuilds(); }
}

async function dismissInviteResult(id, item, button) {
  if (inviteJob?.id !== id || inviteDismissing) return;
  inviteDismissing = true;
  // Invalidate any poll already in flight.
  const version = ++inviteVersion;
  clearTimeout(invitePoll);
  button.disabled = true;
  try {
    const {job} = await api(`/api/invites/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
      body: {code: item.code},
    });
    if (inviteVersion !== version || inviteJob?.id !== id) return;
    if (item.status === 'joined') inviteJoined = Math.max(0, inviteJoined - 1);
    renderInvites(job);
  } catch (error) {
    if (inviteJob?.id === id) $('inviteStatus').textContent = `Could not remove result: ${error.message}`;
  } finally {
    inviteDismissing = false;
    button.disabled = false;
    if (inviteJob?.running) scheduleInvitePoll();
  }
}

async function stopInvites() {
  if (!inviteJob?.running) return;
  ++inviteVersion;
  $('stopInvites').disabled = true;
  try {
    const {job} = await api(`/api/invites/${encodeURIComponent(inviteJob.id)}/stop`, {method: 'POST'});
    clearTimeout(invitePoll);
    renderInvites(job);
  } catch (error) {
    $('inviteStatus').textContent = `Could not stop joining: ${error.message}. Try again.`;
    $('stopInvites').disabled = false;
    scheduleInvitePoll();
  }
}
