import { serverRequest, uploadPrivate, uploadThumbnail as uploadSavedThumbnail } from './private-upload.mjs';
import { createImageLightbox, extractHtmlThumbnails, extractVideoThumbnails, toYoutubeJpeg } from './thumbnail-studio.mjs';
import { getChannel, parseMetadata, uploadThumbnail, uploadVideo, videoMetadata } from './youtube-data.mjs';

const $ = id => document.getElementById(id);
const value = name => $('yt-' + name).value;
const fields = ['title', 'description', 'hashtags', 'tags', 'relatedVideo', 'episodeId', 'mode', 'publishAt', 'audience', 'categoryId', 'defaultLanguage', 'defaultAudioLanguage', 'containsSyntheticMedia', 'license', 'embeddable', 'publicStatsViewable'];
const draftKey = 'peeksembly-youtube-draft';
const automaticKey = 'youtube-automatic-private-uploads';
const receiptsKey = 'peeksembly-youtube-receipts';
const savedChannelKey = 'peeksembly-saved-channel';
const hostedClient = location.origin === 'https://html-to-mp4-pi.vercel.app'
  ? '106490166356-j2n7cuagea0hh431elgnn15tmde8qo1t.apps.googleusercontent.com'
  : '';
const clientKey = 'peeksembly-google-client';
const scope = 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube';

let credentials = null;
let selected = null;
let armed = null;
let busy = false;
let oauthRequest = 0;
let savedAccount = null;
let pendingGoogle = null;
let recoveryReceipt = null;
let thumbnail = null;
let thumbnailUrl = null;
let thumbHtmlSource = null;
let thumbHtmlName = '';
let latestRenderedHtml = null;
let thumbFrames = [];
let thumbFrameCache = new Map();
let thumbAbortController = null;
let selectedFrameIndex = -1;
let lightboxIndex = -1;
let lightboxSource = 'HTML';
let lightboxRenderToken = 0;
let lightboxAbortController = null;
const lightbox = $('yt-image-lightbox') ? createImageLightbox($('yt-image-lightbox')) : null;
let playlistsEnabled = false;
let googleScript = null;
let expiryTimer = null;
let connectionRestore = null;

let metadataBundle = null;
let activeVariant = null;
const bundleFiles = { short: null, long: null };
const fileHashes = new WeakMap();

const accounts = new Map();
const selectedChannelIds = new Set();
const autoQueue = [];
const seenRenders = new Set();
const latestReceipts = [];
const download = $('download');
const say = text => { $('yt-status').textContent = text; };

async function sha256Blob(blob) {
  if (fileHashes.has(blob)) return fileHashes.get(blob);
  const bytes = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  fileHashes.set(blob, hex);
  return hex;
}

function episodeIdValid(id) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(id);
}

function readReceipts() {
  try {
    const data = JSON.parse(localStorage.getItem(receiptsKey) || '[]');
    return Array.isArray(data) ? data.slice(-500) : [];
  } catch { return []; }
}

function writeReceipt(receipt) {
  try {
    const records = readReceipts().filter(item =>
      !(item.channelId === receipt.channelId && (item.episodeId === receipt.episodeId || item.contentHash === receipt.contentHash)));
    records.push(receipt);
    localStorage.setItem(receiptsKey, JSON.stringify(records.slice(-500)));
  } catch {}
}

function duplicateLocal(channelId, episodeId, contentHash, title) {
  const normalized = String(title || '').trim().toLocaleLowerCase().replace(/\s+/g, ' ');
  return readReceipts().find(item => item.channelId === channelId &&
    (item.episodeId === episodeId || item.contentHash === contentHash ||
      String(item.title || '').trim().toLocaleLowerCase().replace(/\s+/g, ' ') === normalized));
}

function receiptFor(result, metadata, account, episodeId, contentHash, size) {
  return result.receipt || {
    receiptVersion: 1, episodeId, contentHash, size,
    channelId: account.channel.id, channelTitle: account.channel.title,
    title: metadata.snippet.title, description: metadata.snippet.description,
    tags: metadata.snippet.tags, visibility: result.status?.privacyStatus || metadata.status.privacyStatus,
    audience: metadata.status.selfDeclaredMadeForKids ? 'kids' : 'general',
    uploadedAt: new Date().toISOString(), videoId: result.id,
    studioUrl: 'https://studio.youtube.com/video/' + encodeURIComponent(result.id) + '/edit'
  };
}

function offerReceipt(receipt) {
  writeReceipt(receipt);
  const link = $('youtube-receipt');
  try {
    if (link.dataset.url) URL.revokeObjectURL(link.dataset.url);
    const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2) + '\n'], { type: 'application/json' }));
    link.dataset.url = url;
    link.href = url;
    link.download = 'YouTube-Receipt-' + receipt.channelId + '.json';
    link.hidden = false;
  } catch {}
}

function confirmAction({ title, body, okLabel = 'Confirm' }) {
  const dialog = $('yt-confirm-dialog');
  if (!dialog?.showModal) return Promise.resolve(window.confirm(title + '\n\n' + body));
  $('yt-confirm-title').textContent = title;
  $('yt-confirm-body').textContent = body;
  const okBtn = $('yt-confirm-ok');
  okBtn.textContent = okLabel;
  okBtn.value = 'ok';
  return new Promise(resolve => {
    let settled = false;
    const cancel = $('yt-confirm-cancel');
    const finish = ok => {
      if (settled) return;
      settled = true;
      cancel.removeEventListener('click', onCancel);
      okBtn.removeEventListener('click', onOk);
      dialog.removeEventListener('close', onClose);
      if (dialog.open) dialog.close(ok ? 'ok' : 'cancel');
      resolve(ok);
    };
    const onCancel = () => finish(false);
    const onOk = () => finish(true);
    const onClose = () => finish(dialog.returnValue === 'ok');
    cancel.addEventListener('click', onCancel);
    okBtn.addEventListener('click', onOk);
    dialog.addEventListener('close', onClose);
    dialog.returnValue = '';
    dialog.showModal();
  });
}

function updateCharCounters() {
  const titleLen = value('title').length;
  const descBytes = new TextEncoder().encode(value('description')).length;
  const tagsList = value('tags').split(',').map(t => t.trim()).filter(Boolean);
  const tagLen = tagsList.map(t => /\s/.test(t) ? '"' + t + '"' : t).join(',').length;
  const hashList = value('hashtags').split(/[\s,]+/).filter(Boolean);
  const setCount = (id, text, over) => {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('over', over);
  };
  setCount('yt-title-count', titleLen + ' / 100', titleLen > 100);
  setCount('yt-desc-count', descBytes + ' / 5000 bytes', descBytes > 5000);
  setCount('yt-tag-count', tagLen + ' / 500', tagLen > 500);
  setCount('yt-hashtag-count', hashList.length + ' / 60', hashList.length > 60);
}

const config = () => {
  try { return JSON.parse(localStorage.getItem(draftKey)) || {}; } catch { return {}; }
};
const values = () => Object.fromEntries(fields.map(name => [name, value(name)]));
function save() {
  try { localStorage.setItem(draftKey, JSON.stringify(values())); } catch {}
}

function automaticPermission() {
  if (!hostedClient) return null;
  try {
    const raw = JSON.parse(localStorage.getItem(automaticKey));
    if (!raw) return null;
    if (Array.isArray(raw.channels) && raw.channels.length) return raw;
    if (raw.channelId) return { ...raw, channels: [{ id: raw.channelId, title: raw.channelTitle || raw.channelId }] };
    return null;
  } catch { return null; }
}

function cachedSavedChannel() {
  try {
    const channel = JSON.parse(localStorage.getItem(savedChannelKey) || 'null');
    return channel && typeof channel.id === 'string' ? channel : null;
  } catch { return null; }
}

async function restoreCachedSavedChannel() {
  const cached = cachedSavedChannel();
  if (!cached) return null;
  try {
    const result = await serverRequest({ action: 'status_saved', channelId: cached.id });
    return result.saved && result.channel ? result.channel : null;
  } catch { return null; }
}

function activeAccounts() {
  const list = [];
  for (const id of selectedChannelIds) {
    const acc = accounts.get(id);
    if (acc && !acc.sessionMissing && Date.now() < acc.expires) list.push(acc);
  }
  return list;
}

function requireActiveAccounts() {
  const targets = activeAccounts();
  if (!targets.length) {
    if (credentials && !credentials.sessionMissing && Date.now() < credentials.expires) return [credentials];
    throw Error('Select at least one connected YouTube channel first.');
  }
  return targets;
}

function updateSetupSteps() {
  const hasConnected = Array.from(accounts.values()).some(a => !a.sessionMissing && Date.now() < a.expires);
  const targets = activeAccounts();
  $('yt-step-connect')?.classList.toggle('done', hasConnected);
  $('yt-step-select')?.classList.toggle('done', targets.length > 0);
  $('yt-step-ready')?.classList.toggle('done', targets.length > 0 && Boolean(selected) && Boolean(value('title').trim()));
  const countBadge = $('yt-selected-count');
  if (countBadge) {
    countBadge.textContent = targets.length + (targets.length === 1 ? ' channel selected' : ' channels selected');
    countBadge.classList.toggle('ok', targets.length > 0);
  }
  const summary = $('yt-target-summary');
  if (summary) {
    summary.textContent = targets.length
      ? 'Ready to upload simultaneously to: ' + targets.map(t => t.channel.title).join(', ')
      : 'Select one or more connected channels above.';
  }
}

function updateAutomaticPanel() {
  const permission = automaticPermission();
  const savedLive = Array.from(accounts.values()).filter(a => a.saved && !a.sessionMissing);
  const permIds = new Set((permission?.channels || []).map(c => c.id));
  const enabledLive = savedLive.filter(a => permIds.has(a.channel.id));
  const active = Boolean(permission && enabledLive.length && value('mode') === 'private');
  $('yt-auto-panel').hidden = !savedLive.length && !permission;
  $('yt-auto-banner').hidden = !permission;
  $('yt-auto-enable').hidden = Boolean(permission);
  $('yt-auto-enable').disabled = busy || !savedLive.length;
  $('yt-auto-off').hidden = !permission;
  let message = 'Approve once to automatically upload future renders to selected saved channels simultaneously.';
  if (permission) {
    if (!enabledLive.length) message = 'Automatic uploads paused. Reconnect ' + (permission.channels || []).map(c => c.title).join(', ') + '.';
    else if (!active) message = 'Automatic uploads paused. Select Private upload to resume.';
    else message = 'Automatic uploads ON for ' + enabledLive.map(a => a.channel.title).join(', ') +
      (autoQueue.length ? ' · Queued: ' + autoQueue.length : '');
  }
  $('yt-auto-state').textContent = message;
  $('yt-auto-render-state').textContent = message;
  $('yt-arm').hidden = active;
}

function modeChanged() {
  const mode = value('mode');
  const count = activeAccounts().length;
  const dual = activeVariant === 'both' && metadataBundle?.variants?.short && metadataBundle?.variants?.long;
  const suffix = dual
    ? ' Short + Long' + (count > 1 ? ' (' + count + ' channels)' : '')
    : (count > 1 ? ' (' + count + ' channels)' : '');
  $('yt-schedule-field').hidden = mode !== 'scheduled';
  $('yt-publishAt').required = mode === 'scheduled';
  for (const id of ['yt-forget', 'yt-connect', 'yt-save-channel', 'yt-disconnect', 'yt-multi-key']) {
    if ($(id)) $(id).disabled = busy;
  }
  $('yt-submit').textContent = ({
    draft: 'Save local draft',
    private: 'Upload as private',
    scheduled: 'Schedule on YouTube',
    unlisted: 'Upload as unlisted',
    public: 'Publish now'
  })[mode] + (mode === 'draft' ? '' : suffix);
  const hasReady = count > 0 || Boolean(credentials && !credentials.sessionMissing);
  $('yt-submit').disabled = busy || (mode !== 'draft' && !hasReady);
  $('yt-arm').disabled = busy || mode === 'draft' || !hasReady || dual;
  updateSetupSteps();
  updateAutomaticPanel();
  updateCharCounters();
}

for (const name of fields) {
  const node = $('yt-' + name);
  const previous = config()[name];
  if (typeof previous === 'string') node.value = previous;
  const changed = () => { save(); modeChanged(); settingsChanged(); };
  node.addEventListener('input', changed);
  node.addEventListener('change', changed);
}
if (!['private', 'draft', 'scheduled', 'unlisted', 'public'].includes(value('mode'))) $('yt-mode').value = 'private';
if (!['general', 'kids'].includes(value('audience'))) $('yt-audience').value = 'general';
modeChanged();
try { $('yt-client').value = localStorage.getItem(clientKey) || ''; } catch {}
$('yt-setup').hidden = Boolean(hostedClient);
$('yt-setup').open = !hostedClient && !value('client');

function loadGoogle() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (!googleScript) googleScript = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.onload = resolve;
    script.onerror = () => { googleScript = null; script.remove(); reject(Error('Could not load Google sign-in. Try again.')); };
    document.head.append(script);
  });
  return googleScript;
}

function showChannelList() {
  clearTimeout(expiryTimer);
  for (const [id, account] of accounts) {
    if (account.expires <= Date.now()) {
      accounts.delete(id);
      selectedChannelIds.delete(id);
    }
  }
  if (credentials && !accounts.has(credentials.channel.id)) {
    credentials = null;
    armed = null;
    updateArmed();
  }
  // Ensure at least one usable channel is selected if any exist and user hasn't cleared
  const list = $('yt-channel-list');
  list.replaceChildren();
  $('yt-channels').hidden = accounts.size === 0;
  const savedLive = Array.from(accounts.values()).filter(a => a.saved && !a.sessionMissing);
  const tempCount = Array.from(accounts.values()).filter(a => !a.saved).length;
  $('yt-disconnect').hidden = tempCount === 0;
  $('yt-disconnect').textContent = tempCount > 1 ? 'Disconnect temporary channels' : 'Disconnect temporary';
  if ($('yt-multi-key')) $('yt-multi-key').hidden = savedLive.length === 0;
  if ($('yt-key')) $('yt-key').hidden = savedLive.length === 0;
  if ($('yt-forget')) $('yt-forget').hidden = !savedAccount;
  if ($('yt-key-note')) $('yt-key-note').hidden = savedLive.length === 0;

  for (const [id, account] of accounts) {
    const isSelected = selectedChannelIds.has(id);
    const card = document.createElement('div');
    card.className = 'yt-channel';
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.setAttribute('aria-pressed', String(isSelected));

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'yt-channel-check';
    checkbox.checked = isSelected;
    checkbox.tabIndex = -1;
    checkbox.setAttribute('aria-hidden', 'true');

    const avatar = document.createElement('span');
    avatar.className = 'yt-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = Array.from(account.channel.title.trim())[0]?.toUpperCase() || 'Y';
    if (account.channel.logo?.startsWith('https://')) {
      const image = new Image(38, 38);
      image.alt = '';
      image.referrerPolicy = 'no-referrer';
      image.onload = () => avatar.replaceChildren(image);
      image.src = account.channel.logo;
    }

    const meta = document.createElement('span');
    meta.className = 'yt-channel-meta';
    const name = document.createElement('span');
    name.className = 'yt-channel-name';
    name.textContent = account.channel.title;
    const sub = document.createElement('span');
    sub.className = 'yt-channel-sub';
    sub.textContent = account.sessionMissing
      ? 'Saved on server · click to activate'
      : account.saved ? 'Persistent · ready' : 'Temporary (this tab)';
    meta.append(name, sub);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'yt-channel-disconnect';
    removeBtn.textContent = '×';
    removeBtn.title = 'Remove ' + account.channel.title;
    removeBtn.setAttribute('aria-label', 'Disconnect ' + account.channel.title);
    removeBtn.onclick = async e => {
      e.stopPropagation();
      if (busy) return;
      if (account.saved) {
        const ok = await confirmAction({
          title: 'Disconnect saved channel?',
          body: 'Revoke access for ' + account.channel.title + ' and invalidate its automation keys? Other connected channels remain active.',
          okLabel: 'Disconnect'
        });
        if (!ok) return;
        try {
          await serverRequest({ action: 'disconnect', channelId: id });
          accounts.delete(id);
          selectedChannelIds.delete(id);
          if (savedAccount?.channel.id === id) {
            savedAccount = Array.from(accounts.values()).find(a => a.saved && !a.sessionMissing) || null;
          }
          if (credentials?.channel.id === id) credentials = savedAccount || Array.from(accounts.values())[0] || null;
          showAccount();
          say('Disconnected ' + account.channel.title + '.');
        } catch (err) { say(err.message); }
      } else {
        if (account.token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(account.token, () => {});
        accounts.delete(id);
        selectedChannelIds.delete(id);
        if (credentials?.channel.id === id) credentials = savedAccount || Array.from(accounts.values())[0] || null;
        showAccount();
        say('Removed temporary channel ' + account.channel.title + '.');
      }
    };

    const toggle = async () => {
      if (busy) return;
      if (account.expires <= Date.now()) { showAccount(); say('Reconnect this channel to renew access.'); return; }
      if (account.saved && account.sessionMissing) {
        card.style.opacity = '.6';
        try {
          await serverRequest({ action: 'select_saved_channel', channelId: id });
          account.sessionMissing = false;
          savedAccount = account;
          credentials = account;
          selectedChannelIds.add(id);
          showAccount();
          say('Activated ' + account.channel.title + '.');
        } catch (error) {
          say('Could not activate ' + account.channel.title + '. ' + error.message);
        } finally { card.style.opacity = ''; }
        return;
      }
      if (selectedChannelIds.has(id)) {
        selectedChannelIds.delete(id);
        if (credentials?.channel.id === id) credentials = activeAccounts()[0] || null;
      } else {
        selectedChannelIds.add(id);
        credentials = account;
      }
      armed = null;
      updateArmed();
      showAccount();
    };

    card.onclick = toggle;
    card.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void toggle(); } };
    card.append(checkbox, avatar, meta, removeBtn);
    list.append(card);
  }
  if (accounts.size) {
    const nextExpiry = Math.min(...Array.from(accounts.values(), a => a.expires));
    if (Number.isFinite(nextExpiry)) expiryTimer = setTimeout(showAccount, Math.max(1, nextExpiry - Date.now()));
  }
}

$('yt-select-all').onclick = async () => {
  for (const [id, account] of accounts) {
    if (account.expires <= Date.now()) continue;
    if (account.saved && account.sessionMissing) {
      try {
        await serverRequest({ action: 'select_saved_channel', channelId: id });
        account.sessionMissing = false;
      } catch { continue; }
    }
    selectedChannelIds.add(id);
  }
  credentials = activeAccounts()[0] || credentials;
  showAccount();
  say('Selected all connected channels.');
};

$('yt-clear-channels').onclick = () => {
  selectedChannelIds.clear();
  armed = null;
  updateArmed();
  showAccount();
};

function showAccount() {
  showChannelList();
  modeChanged();
  const targets = activeAccounts();
  $('yt-account').textContent = targets.length
    ? 'Selected (' + targets.length + '): ' + targets.map(a => a.channel.title + (a.saved ? ' [Saved]' : ' [Temp]')).join(', ')
    : (accounts.size ? 'Click one or more channel cards below to select upload targets.' : 'No YouTube channels connected yet.');
}

$('yt-connect').onclick = async () => {
  const client = hostedClient || value('client').trim();
  if (!/^[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(client)) {
    $('yt-setup').open = true;
    say('Enter a Google OAuth Web application client ID.');
    return;
  }
  if (!hostedClient) { try { localStorage.setItem(clientKey, client); } catch {} }
  const attempt = ++oauthRequest;
  armed = null;
  updateArmed();
  try {
    if (!window.google?.accounts?.oauth2) {
      await loadGoogle();
      say('Google sign-in loaded. Click "Add temporary channel" again to continue.');
      return;
    }
    if (attempt !== oauthRequest) return;
    const oauth = google.accounts.oauth2.initTokenClient({
      client_id: client, scope,
      error_callback: () => { if (attempt === oauthRequest) say('Google sign-in did not complete.'); },
      callback: async response => {
        if (attempt !== oauthRequest) return;
        if (response.error) { say(response.error_description || response.error); return; }
        try {
          if (!google.accounts.oauth2.hasGrantedAllScopes(response, ...scope.split(' ')))
            throw Error('Grant channel, upload and playlist permissions to continue.');
          const channel = await getChannel(response.access_token);
          if (attempt !== oauthRequest) return;
          if (accounts.get(channel.id)?.saved && !accounts.get(channel.id)?.sessionMissing) {
            say(channel.title + ' is already connected persistently.');
            return;
          }
          const acc = { token: response.access_token, expires: Date.now() + Number(response.expires_in) * 1000 - 15000, channel };
          accounts.set(channel.id, acc);
          selectedChannelIds.add(channel.id);
          credentials = acc;
          showAccount();
          say('Connected ' + channel.title + '. You can connect more channels or upload now.');
        } catch (error) { if (attempt === oauthRequest) say(error.message); }
      }
    });
    oauth.requestAccessToken({ prompt: 'select_account' });
  } catch (error) { say(error.message); }
};

$('yt-disconnect').onclick = () => {
  oauthRequest += 1;
  for (const [id, acc] of [...accounts.entries()]) {
    if (acc.saved) continue;
    if (acc.token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(acc.token, () => {});
    accounts.delete(id);
    selectedChannelIds.delete(id);
  }
  credentials = activeAccounts()[0] || savedAccount || null;
  armed = null;
  showAccount();
  updateArmed();
  say('Temporary channels disconnected.');
};

function formatRenderInfo(variant) {
  if (!variant) return '';
  const parts = [];
  if (variant.render?.file) parts.push('Expected: ' + variant.render.file);
  if (variant.render?.video) parts.push(variant.render.video.split(' ')[0]);
  if (variant.durationSec) parts.push(variant.durationSec.toFixed(1) + ' s');
  if (variant.render?.size_bytes) parts.push((variant.render.size_bytes / 1048576).toFixed(1) + ' MiB');
  if (variant.episodeId) parts.push('ID: ' + variant.episodeId);
  if (variant.voice) parts.push('Voice: ' + variant.voice);
  return parts.join(' · ');
}

function setMatchBadge(el, state, text) {
  if (!el) return;
  el.hidden = !text;
  el.className = 'badge' + (state === 'ok' ? ' ok' : state === 'warn' ? ' warn' : state === 'err' ? ' err' : '');
  el.textContent = text;
}

async function verifyFileAgainstVariant(fileObj, variant, badgeEl) {
  if (!badgeEl) return;
  if (!fileObj || !variant?.render) {
    setMatchBadge(badgeEl, '', '');
    if (fileObj && !variant) badgeEl.hidden = true;
    return;
  }
  const expectedName = variant.render.file?.toLowerCase();
  const expectedHash = variant.render.sha256?.toLowerCase();
  if (expectedHash && fileObj.blob.size <= 260 * 1024 * 1024) {
    setMatchBadge(badgeEl, '', 'Verifying…');
    try {
      const actual = await sha256Blob(fileObj.blob);
      if (actual === expectedHash) return setMatchBadge(badgeEl, 'ok', 'SHA-256 verified ✓');
      if (expectedName && fileObj.name.toLowerCase() === expectedName) return setMatchBadge(badgeEl, 'warn', 'Name match · hash differs');
      return setMatchBadge(badgeEl, 'warn', 'Mismatch — expected ' + (variant.render.file || expectedHash.slice(0, 12)));
    } catch {}
  }
  if (expectedName) {
    if (fileObj.name.toLowerCase() === expectedName) return setMatchBadge(badgeEl, 'ok', 'Filename matched ✓');
    return setMatchBadge(badgeEl, 'warn', 'Expected ' + variant.render.file);
  }
  setMatchBadge(badgeEl, '', '');
}

async function detectMatchingVariant(fileObj) {
  if (!metadataBundle?.variants || !fileObj) return null;
  const entries = Object.entries(metadataBundle.variants);
  // First check exact filename match
  for (const [kind, variant] of entries) {
    if (variant.render?.file && fileObj.name.toLowerCase() === variant.render.file.toLowerCase()) return kind;
  }
  // Then check SHA-256 hash match
  if (fileObj.blob.size <= 260 * 1024 * 1024) {
    try {
      const hash = await sha256Blob(fileObj.blob);
      for (const [kind, variant] of entries) {
        if (variant.render?.sha256 && hash === variant.render.sha256.toLowerCase()) return kind;
      }
    } catch {}
  }
  return null;
}

function updateBundleUI() {
  const panel = $('yt-bundle-panel');
  const dualMedia = $('yt-dual-media');
  const singleMedia = $('yt-single-media');
  if (!metadataBundle) {
    panel.hidden = true;
    dualMedia.hidden = true;
    singleMedia.hidden = false;
    setMatchBadge($('yt-file-match'), '', '');
    return;
  }
  panel.hidden = false;
  const { variants, channelName, topic, episode } = metadataBundle;
  $('yt-bundle-topic').textContent = [episode, topic].filter(Boolean).join(' · ') || 'Imported episode bundle';
  $('yt-bundle-channel').textContent = [channelName, variants.short ? 'Short ready' : '', variants.long ? 'Long ready' : ''].filter(Boolean).join(' · ');

  const hasShort = Boolean(variants.short);
  const hasLong = Boolean(variants.long);
  $('yt-tab-short').hidden = !hasShort;
  $('yt-tab-long').hidden = !hasLong;
  $('yt-tab-both').hidden = !(hasShort && hasLong);
  $('yt-tab-short').setAttribute('aria-pressed', String(activeVariant === 'short'));
  $('yt-tab-long').setAttribute('aria-pressed', String(activeVariant === 'long'));
  $('yt-tab-both').setAttribute('aria-pressed', String(activeVariant === 'both'));

  const isBoth = activeVariant === 'both' && hasShort && hasLong;
  dualMedia.hidden = !isBoth;
  singleMedia.hidden = isBoth;

  if (isBoth) {
    $('yt-bundle-render').textContent = 'Dual upload: Long uploads first, then Short automatically links to the Long video when auto-link is checked.';
    const sInfo = bundleFiles.short ? bundleFiles.short.name + ' · ' + (bundleFiles.short.blob.size / 1048576).toFixed(1) + ' MiB' : formatRenderInfo(variants.short) || 'No Short MP4 selected.';
    const lInfo = bundleFiles.long ? bundleFiles.long.name + ' · ' + (bundleFiles.long.blob.size / 1048576).toFixed(1) + ' MiB' : formatRenderInfo(variants.long) || 'No Long MP4 selected.';
    $('yt-short-file-info').textContent = sInfo;
    $('yt-long-file-info').textContent = lInfo;
    if (bundleFiles.short) void verifyFileAgainstVariant(bundleFiles.short, variants.short, $('yt-short-match'));
    else setMatchBadge($('yt-short-match'), '', 'Waiting');
    if (bundleFiles.long) void verifyFileAgainstVariant(bundleFiles.long, variants.long, $('yt-long-match'));
    else setMatchBadge($('yt-long-match'), '', 'Waiting');
  } else {
    const active = variants[activeVariant];
    $('yt-bundle-render').textContent = formatRenderInfo(active);
    void verifyFileAgainstVariant(selected, active, $('yt-file-match'));
  }
  modeChanged();
}

function selectBundleVariant(kind) {
  if (!metadataBundle) return;
  if (kind === 'both' && metadataBundle.variants.short && metadataBundle.variants.long) {
    activeVariant = 'both';
    updateBundleUI();
    say('Dual upload mode enabled. Drop both Short and Long MP4s to upload together.');
    return;
  }
  const variant = metadataBundle.variants[kind];
  if (!variant) return;
  activeVariant = kind;
  applyVariantFields(variant);
  if (bundleFiles[kind]) {
    selected = bundleFiles[kind];
    $('yt-selected').textContent = selected.name + ' · ' + (selected.blob.size / 1048576).toFixed(1) + ' MB';
  }
  updateBundleUI();
  say('Loaded ' + (kind === 'short' ? 'Short (9:16)' : 'Long (16:9)') + ' metadata. Review before uploading.');
}

function clearMetadataFields({ keepFiles = false, keepThumbnail = false } = {}) {
  metadataBundle = null;
  activeVariant = null;
  if (!keepFiles) {
    bundleFiles.short = null;
    bundleFiles.long = null;
    selected = null;
    $('yt-selected').textContent = 'No MP4 selected yet.';
    if ($('yt-file')) $('yt-file').value = '';
    if ($('yt-file-short')) $('yt-file-short').value = '';
    if ($('yt-file-long')) $('yt-file-long').value = '';
  }
  if (!keepThumbnail) {
    clearThumbnailStudio({ clearHtml: true, clearSelected: true });
  }
  for (const name of ['title', 'description', 'hashtags', 'tags', 'episodeId', 'relatedVideo', 'publishAt']) {
    if ($('yt-' + name)) $('yt-' + name).value = '';
  }
  if ($('yt-containsSyntheticMedia')) $('yt-containsSyntheticMedia').value = 'false';
  if ($('yt-playlist')) $('yt-playlist').value = '';
  if ($('yt-options')) $('yt-options').replaceChildren(new Option('Choose an imported title', ''));
  renderTitleChips([]);
  if ($('yt-import')) $('yt-import').value = '';
  clearArmed();
  updateBundleUI();
  save();
  modeChanged();
  updateCharCounters();
  updateSetupSteps();
}

function clearBundle() {
  clearMetadataFields({ keepFiles: true, keepThumbnail: true });
  say('Bundle and metadata cleared.');
}

for (const btn of [$('yt-tab-short'), $('yt-tab-long'), $('yt-tab-both')]) {
  btn.onclick = () => selectBundleVariant(btn.dataset.variant);
}
$('yt-bundle-clear').onclick = clearBundle;
if ($('yt-clear-meta')) $('yt-clear-meta').onclick = () => {
  clearMetadataFields({ keepFiles: true });
  say('Metadata cleared. Ready for new details or file import.');
};

function select(file, name) {
  if (!file || !file.size) throw Error('Choose a non-empty MP4.');
  selected = { blob: file, name };
  $('yt-selected').textContent = name + ' · ' + (file.size / 1048576).toFixed(1) + ' MB';
  if (metadataBundle && activeVariant && activeVariant !== 'both') {
    bundleFiles[activeVariant] = selected;
    void verifyFileAgainstVariant(selected, metadataBundle.variants[activeVariant], $('yt-file-match'));
  }
  updateSetupSteps();
}

$('yt-load-playlists').onclick = async () => {
  const list = $('yt-playlist');
  try {
    const targets = activeAccounts().filter(a => a.saved);
    const account = targets[0];
    if (!account) throw Error('Select a saved channel to load playlists.');
    const { playlists } = await serverRequest({ action: 'playlists', channelId: account.channel.id });
    list.replaceChildren(new Option('Do not add to a playlist', ''));
    for (const item of playlists) list.add(new Option(item.title, item.id));
    say(playlists.length ? 'Loaded playlists for ' + account.channel.title + '.' : 'No playlists found for ' + account.channel.title + '.');
  } catch (error) { say(error.message); }
};

function thumbCacheKey(time, captionsOff, otherTextOff) {
  return String(time) + '|' + (captionsOff ? '1' : '0') + '|' + (otherTextOff ? '1' : '0');
}

function abortLightboxRender() {
  lightboxRenderToken++;
  if (lightboxAbortController) {
    lightboxAbortController.abort();
    lightboxAbortController = null;
  }
  if (lightbox) lightbox.setLoading(false);
}

function clearThumbFrameCache() {
  for (const entry of thumbFrameCache.values()) {
    if (entry?.url) URL.revokeObjectURL(entry.url);
  }
  thumbFrameCache.clear();
}

function abortThumbExtraction() {
  if (thumbAbortController) {
    thumbAbortController.abort();
    thumbAbortController = null;
  }
  if ($('yt-thumb-stop')) $('yt-thumb-stop').hidden = true;
}

function revokeThumbFrames() {
  abortLightboxRender();
  const cachedUrls = new Set(Array.from(thumbFrameCache.values(), e => e.url));
  for (const frame of thumbFrames) {
    if (frame?.url && !cachedUrls.has(frame.url)) URL.revokeObjectURL(frame.url);
  }
  thumbFrames = [];
  selectedFrameIndex = -1;
  lightboxIndex = -1;
  if ($('yt-thumb-gallery')) $('yt-thumb-gallery').replaceChildren();
}

function setThumbStatus(text) {
  if ($('yt-thumb-status')) $('yt-thumb-status').textContent = text || '';
}

function clearThumbnailStudio({ clearHtml = false, clearSelected = false } = {}) {
  abortThumbExtraction();
  revokeThumbFrames();
  if (clearHtml) {
    clearThumbFrameCache();
    thumbHtmlSource = null;
    thumbHtmlName = '';
    if ($('yt-thumb-reextract')) $('yt-thumb-reextract').hidden = true;
    setThumbStatus('');
  }
  if (clearSelected) {
    if (thumbnailUrl) { URL.revokeObjectURL(thumbnailUrl); thumbnailUrl = null; }
    thumbnail = null;
    if ($('yt-thumbnail')) $('yt-thumbnail').value = '';
    if ($('yt-thumbnail-preview')) {
      $('yt-thumbnail-preview').removeAttribute('src');
      $('yt-thumbnail-preview').hidden = true;
    }
    if ($('yt-thumbnail-selected')) $('yt-thumbnail-selected').textContent = 'No custom thumbnail selected.';
  }
}

function markSelectedFrameCard(index) {
  selectedFrameIndex = index;
  const gallery = $('yt-thumb-gallery');
  if (!gallery) return;
  for (const card of gallery.querySelectorAll('.yt-frame-card')) {
    card.classList.toggle('selected', Number(card.dataset.index) === index);
  }
}

async function pickThumbnailFrame(frame, sourceLabel = 'frame') {
  try {
    const jpegBlob = await toYoutubeJpeg(frame.blob);
    if (!jpegBlob || jpegBlob.size > 2 * 1024 * 1024) {
      throw Error('Selected frame exceeds YouTube 2 MiB thumbnail limit.');
    }
    const safeTime = frame.label.replace(/:/g, '-');
    const file = new File([jpegBlob], 'thumbnail-' + safeTime + '.jpg', { type: 'image/jpeg' });
    if (thumbnailUrl) { URL.revokeObjectURL(thumbnailUrl); thumbnailUrl = null; }
    thumbnail = file;
    thumbnailUrl = URL.createObjectURL(file);
    $('yt-thumbnail-preview').src = thumbnailUrl;
    $('yt-thumbnail-preview').hidden = false;
    $('yt-thumbnail-selected').textContent = 'Selected ' + sourceLabel + ' ' + frame.label + ' · ' + (file.size / 1024).toFixed(0) + ' KB (tap to zoom)';
    markSelectedFrameCard(frame.index);
    settingsChanged();
    say('Thumbnail set from ' + frame.label + ' (' + (file.size / 1024).toFixed(0) + ' KB).');
  } catch (error) {
    say(error.message || 'Could not select thumbnail frame.');
  }
}

function createDownloadIcon(size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2');
  svg.append(path);
  return svg;
}

function triggerBlobDownload(blob, filename) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function downloadFrame(frame) {
  const safeTime = frame.label.replace(/:/g, '-');
  const ext = frame.blob?.type === 'image/png' ? 'png' : 'jpg';
  const base = (thumbHtmlName ? thumbHtmlName.replace(/\.[^.]+$/, '') : 'frame').replace(/[^\w.-]+/g, '-');
  triggerBlobDownload(frame.blob, base + '-' + safeTime + '.' + ext);
  say('Downloaded frame ' + frame.label + '.');
}

function updateGalleryCardImage(frame) {
  const card = $('yt-thumb-gallery')?.querySelector('.yt-frame-card[data-index="' + frame.index + '"]');
  const img = card?.querySelector('img');
  if (img && img.src !== frame.url) img.src = frame.url;
}

function getThumbFilterState() {
  return {
    captionsOff: Boolean($('yt-thumb-captions-off')?.checked),
    otherTextOff: Boolean($('yt-thumb-text-off')?.checked)
  };
}

async function refreshLightboxFrameVariant(index, sourceLabel) {
  const frame = thumbFrames[index];
  if (!frame || !thumbHtmlSource || sourceLabel !== 'HTML' || !lightbox) return;
  const { captionsOff, otherTextOff } = getThumbFilterState();
  const key = thumbCacheKey(frame.time, captionsOff, otherTextOff);
  const cached = thumbFrameCache.get(key);
  if (cached) {
    abortLightboxRender();
    frame.blob = cached.blob;
    frame.url = cached.url;
    frame.width = cached.width;
    frame.height = cached.height;
    frame.captionsOff = captionsOff;
    frame.otherTextOff = otherTextOff;
    updateGalleryCardImage(frame);
    if (lightbox.isOpen() && lightboxIndex === index) {
      lightbox.update({
        src: frame.url,
        title: 'Frame at ' + frame.label + ' (' + frame.width + '×' + frame.height + ')',
        filterState: { captionsOff, otherTextOff },
        resetZoom: false
      });
    }
    return;
  }

  abortLightboxRender();
  const token = lightboxRenderToken;
  const controller = new AbortController();
  lightboxAbortController = controller;
  lightbox.setLoading(true);
  try {
    const [rendered] = await extractHtmlThumbnails(thumbHtmlSource, {
      times: [frame.time],
      captionsOff,
      otherTextOff,
      signal: controller.signal
    });
    if (!rendered || token !== lightboxRenderToken) {
      if (rendered?.url) URL.revokeObjectURL(rendered.url);
      return;
    }
    thumbFrameCache.set(key, {
      blob: rendered.blob,
      url: rendered.url,
      width: rendered.width,
      height: rendered.height
    });
    frame.blob = rendered.blob;
    frame.url = rendered.url;
    frame.width = rendered.width;
    frame.height = rendered.height;
    frame.captionsOff = captionsOff;
    frame.otherTextOff = otherTextOff;
    updateGalleryCardImage(frame);
    if (lightbox.isOpen() && lightboxIndex === index) {
      lightbox.update({
        src: frame.url,
        title: 'Frame at ' + frame.label + ' (' + frame.width + '×' + frame.height + ')',
        filterState: { captionsOff, otherTextOff },
        resetZoom: false
      });
    }
  } catch (error) {
    if (error?.name !== 'AbortError') {
      say('Could not update frame: ' + (error?.message || error));
    }
  } finally {
    if (token === lightboxRenderToken) {
      lightboxAbortController = null;
      lightbox.setLoading(false);
    }
  }
}

function showGalleryFrameInLightbox(index, sourceLabel = 'frame', { isOpen = false, resetZoom = true } = {}) {
  if (!lightbox || index < 0 || index >= thumbFrames.length) return;
  abortLightboxRender();
  lightboxIndex = index;
  lightboxSource = sourceLabel;
  const frame = thumbFrames[index];
  const isHtml = sourceLabel === 'HTML' && Boolean(thumbHtmlSource);
  const filterState = isHtml ? getThumbFilterState() : null;
  const payload = {
    src: frame.url,
    title: 'Frame at ' + frame.label + ' (' + frame.width + '×' + frame.height + ')',
    counter: (index + 1) + ' / ' + thumbFrames.length,
    hasPrev: index > 0,
    hasNext: index < thumbFrames.length - 1,
    onPrev: () => showGalleryFrameInLightbox(index - 1, sourceLabel, { isOpen: true, resetZoom: true }),
    onNext: () => showGalleryFrameInLightbox(index + 1, sourceLabel, { isOpen: true, resetZoom: true }),
    onUse: () => { void pickThumbnailFrame(thumbFrames[index], sourceLabel); },
    onDownload: () => downloadFrame(thumbFrames[index]),
    filterState,
    onToggleCaptions: isHtml ? () => {
      const cb = $('yt-thumb-captions-off');
      if (!cb) return;
      cb.checked = !cb.checked;
      lightbox.update({ filterState: getThumbFilterState(), resetZoom: false });
      void refreshLightboxFrameVariant(lightboxIndex, sourceLabel);
    } : null,
    onToggleText: isHtml ? () => {
      const cb = $('yt-thumb-text-off');
      if (!cb) return;
      cb.checked = !cb.checked;
      lightbox.update({ filterState: getThumbFilterState(), resetZoom: false });
      void refreshLightboxFrameVariant(lightboxIndex, sourceLabel);
    } : null,
    resetZoom
  };
  if (isOpen && lightbox.isOpen()) lightbox.update(payload);
  else lightbox.open(payload);

  // If this frame was rendered with older Captions/Text toggles, sync it live.
  if (isHtml && (frame.captionsOff !== filterState.captionsOff || frame.otherTextOff !== filterState.otherTextOff)) {
    void refreshLightboxFrameVariant(index, sourceLabel);
  }
}

function appendThumbFrameCard(frame, sourceLabel = 'frame') {
  const gallery = $('yt-thumb-gallery');
  if (!gallery) return;
  const card = document.createElement('div');
  card.className = 'yt-frame-card';
  card.dataset.index = String(frame.index);

  const thumbBtn = document.createElement('button');
  thumbBtn.type = 'button';
  thumbBtn.className = 'yt-frame-thumb';
  thumbBtn.setAttribute('aria-label', 'Open frame at ' + frame.label + ' and zoom');
  thumbBtn.title = 'Tap to open, zoom, and swipe';

  const img = document.createElement('img');
  img.src = frame.url;
  img.alt = 'Frame at ' + frame.label;
  img.loading = 'lazy';

  const badge = document.createElement('span');
  badge.className = 'yt-frame-time';
  badge.textContent = frame.label;

  thumbBtn.append(img, badge);
  thumbBtn.onclick = () => {
    showGalleryFrameInLightbox(frame.index, sourceLabel, { isOpen: false, resetZoom: true });
  };

  const actions = document.createElement('div');
  actions.className = 'yt-frame-actions';
  const lbl = document.createElement('span');
  lbl.className = 'yt-frame-label';
  lbl.textContent = '#' + (frame.index + 1) + ' · ' + frame.label;

  const btns = document.createElement('div');
  btns.className = 'yt-frame-btns';

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'secondary btn-sm yt-frame-dl';
  dlBtn.setAttribute('aria-label', 'Download frame at ' + frame.label);
  dlBtn.title = 'Download frame';
  dlBtn.append(createDownloadIcon(14));
  dlBtn.onclick = () => downloadFrame(thumbFrames[frame.index] || frame);

  const useBtn = document.createElement('button');
  useBtn.type = 'button';
  useBtn.className = 'secondary btn-sm';
  useBtn.textContent = 'Use';
  useBtn.onclick = () => { void pickThumbnailFrame(thumbFrames[frame.index] || frame, sourceLabel); };

  btns.append(dlBtn, useBtn);
  actions.append(lbl, btns);

  card.append(thumbBtn, actions);
  gallery.append(card);
}

function getThumbGap() {
  const raw = $('yt-thumb-gap')?.value || '10';
  if (raw === 'random') return 'random';
  const n = Number(raw);
  return [3, 5, 10, 15, 30].includes(n) ? n : 10;
}

function formatThumbGap(gap) {
  return gap === 'random' ? 'random timestamps' : 'every ' + gap + 's';
}

let lastThumbSource = '';

async function runHtmlThumbnailExtraction() {
  if (!thumbHtmlSource) return;
  lastThumbSource = 'HTML';
  abortThumbExtraction();
  revokeThumbFrames();
  const controller = new AbortController();
  thumbAbortController = controller;
  const gap = getThumbGap();
  const gapText = formatThumbGap(gap);
  const { captionsOff, otherTextOff } = getThumbFilterState();
  if ($('yt-thumb-stop')) $('yt-thumb-stop').hidden = false;
  if ($('yt-thumb-reextract')) $('yt-thumb-reextract').hidden = false;
  const filterNote = [
    captionsOff ? 'captions off' : 'captions on',
    otherTextOff ? 'other text off' : 'text on'
  ].join(', ');
  setThumbStatus('Loading HTML and extracting frames (' + gapText + ', ' + filterNote + ')…');
  try {
    let totalCount = 0;
    const frames = await extractHtmlThumbnails(thumbHtmlSource, {
      intervalSec: gap,
      maxFrames: 60,
      captionsOff,
      otherTextOff,
      signal: controller.signal,
      onMeta(meta) {
        totalCount = meta.count;
        setThumbStatus(
          'Extracting ' + meta.count + ' frame' + (meta.count === 1 ? '' : 's') +
          ' (' + gapText + ') from ' + (thumbHtmlName || 'HTML') + ' (' + filterNote + ')…'
        );
      },
      onFrame(frame) {
        frame.captionsOff = captionsOff;
        frame.otherTextOff = otherTextOff;
        const key = thumbCacheKey(frame.time, captionsOff, otherTextOff);
        if (!thumbFrameCache.has(key)) {
          thumbFrameCache.set(key, { blob: frame.blob, url: frame.url, width: frame.width, height: frame.height });
        }
        thumbFrames.push(frame);
        appendThumbFrameCard(frame, 'HTML');
        setThumbStatus(
          'Extracted ' + thumbFrames.length + ' / ' + (totalCount || thumbFrames.length) +
          ' frames (' + filterNote + ') · tap any frame to zoom & swipe.'
        );
      }
    });
    if (!frames.length) {
      setThumbStatus('No frames could be extracted from this HTML file.');
    } else {
      setThumbStatus(
        'Ready: ' + frames.length + ' frame' + (frames.length === 1 ? '' : 's') +
        ' (' + gapText + ') from ' + (thumbHtmlName || 'HTML') + ' (' + filterNote + ') · tap any image to open, zoom & swipe.'
      );
    }
  } catch (error) {
    if (error?.name === 'AbortError') {
      setThumbStatus('Frame extraction stopped (' + thumbFrames.length + ' frame' + (thumbFrames.length === 1 ? '' : 's') + ' kept).');
    } else {
      setThumbStatus('HTML frame extraction failed: ' + (error?.message || error));
      say('HTML thumbnail extraction failed: ' + (error?.message || error));
    }
  } finally {
    if (thumbAbortController === controller) {
      thumbAbortController = null;
      if ($('yt-thumb-stop')) $('yt-thumb-stop').hidden = true;
    }
  }
}

async function runMp4ThumbnailExtraction() {
  const source = selected || bundleFiles.long || bundleFiles.short;
  if (!source?.blob) {
    say('Select an MP4 file first to extract frames.');
    return;
  }
  lastThumbSource = 'MP4';
  abortThumbExtraction();
  revokeThumbFrames();
  const controller = new AbortController();
  thumbAbortController = controller;
  const gap = getThumbGap();
  const gapText = formatThumbGap(gap);
  if ($('yt-thumb-stop')) $('yt-thumb-stop').hidden = false;
  setThumbStatus('Reading MP4 and extracting frames (' + gapText + ')…');
  try {
    let totalCount = 0;
    const frames = await extractVideoThumbnails(source.blob, {
      intervalSec: gap,
      maxFrames: 60,
      signal: controller.signal,
      onMeta(meta) {
        totalCount = meta.count;
        setThumbStatus('Extracting ' + meta.count + ' frame' + (meta.count === 1 ? '' : 's') + ' (' + gapText + ') from ' + source.name + '…');
      },
      onFrame(frame) {
        thumbFrames.push(frame);
        appendThumbFrameCard(frame, 'MP4');
        setThumbStatus('Extracted ' + thumbFrames.length + ' / ' + (totalCount || thumbFrames.length) + ' frames · tap any frame to zoom & swipe.');
      }
    });
    setThumbStatus(
      frames.length
        ? 'Ready: ' + frames.length + ' frame' + (frames.length === 1 ? '' : 's') + ' (' + gapText + ') from ' + source.name + ' · tap any image to open, zoom & swipe.'
        : 'No frames extracted from this MP4.'
    );
  } catch (error) {
    if (error?.name === 'AbortError') {
      setThumbStatus('MP4 extraction stopped (' + thumbFrames.length + ' frames kept).');
    } else {
      setThumbStatus('MP4 frame extraction failed: ' + (error?.message || error));
    }
  } finally {
    if (thumbAbortController === controller) {
      thumbAbortController = null;
      if ($('yt-thumb-stop')) $('yt-thumb-stop').hidden = true;
    }
  }
}

$('yt-thumbnail').onchange = async event => {
  const input = event.target;
  try {
    const file = input.files?.[0];
    if (!file) return;
    const isHtml = /\.html?$/i.test(file.name) || file.type === 'text/html';
    if (isHtml) {
      if (file.size > 15 * 1024 * 1024) throw Error('Choose an HTML file of 15 MiB or smaller.');
      clearThumbFrameCache();
      thumbHtmlSource = await file.text();
      thumbHtmlName = file.name;
      input.value = '';
      await runHtmlThumbnailExtraction();
      return;
    }
    clearThumbnailStudio({ clearHtml: true, clearSelected: false });
    if (thumbnailUrl) { URL.revokeObjectURL(thumbnailUrl); thumbnailUrl = null; }
    if (!['image/jpeg', 'image/png'].includes(file.type)) throw Error('Choose a JPG, PNG, or HTML file.');
    if (file.size > 2 * 1024 * 1024) throw Error('Thumbnail must be 2 MiB or smaller.');
    thumbnail = file;
    $('yt-thumbnail-selected').textContent = file.name + ' · ' + (file.size / 1048576).toFixed(2) + ' MiB (tap to zoom)';
    thumbnailUrl = URL.createObjectURL(file);
    $('yt-thumbnail-preview').src = thumbnailUrl;
    $('yt-thumbnail-preview').hidden = false;
    setThumbStatus('');
    settingsChanged();
  } catch (error) {
    input.value = '';
    say(error.message);
  }
};

function openPreviewLightbox() {
  if (!lightbox || !thumbnailUrl || $('yt-thumbnail-preview').hidden) return;
  abortLightboxRender();
  lightboxIndex = -1;
  lightbox.open({
    src: thumbnailUrl,
    title: $('yt-thumbnail-selected').textContent.replace(/\s*\(tap to zoom\)$/, '') || 'Selected thumbnail',
    counter: null,
    onDownload: thumbnail ? () => triggerBlobDownload(thumbnail, thumbnail.name || 'thumbnail.jpg') : null
  });
}
if ($('yt-thumbnail-preview')) {
  $('yt-thumbnail-preview').onclick = openPreviewLightbox;
  $('yt-thumbnail-preview').onkeydown = e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPreviewLightbox(); }
  };
}
if ($('yt-thumb-gap')) {
  $('yt-thumb-gap').onchange = () => {
    if (thumbHtmlSource) void runHtmlThumbnailExtraction();
    else if (lastThumbSource === 'MP4') void runMp4ThumbnailExtraction();
  };
}
if ($('yt-thumb-captions-off')) {
  $('yt-thumb-captions-off').onchange = () => {
    if (thumbHtmlSource) void runHtmlThumbnailExtraction();
  };
}
if ($('yt-thumb-text-off')) {
  $('yt-thumb-text-off').onchange = () => {
    if (thumbHtmlSource) void runHtmlThumbnailExtraction();
  };
}
if ($('yt-thumb-reextract')) {
  $('yt-thumb-reextract').onclick = () => { void runHtmlThumbnailExtraction(); };
}
if ($('yt-thumb-extract-mp4')) {
  $('yt-thumb-extract-mp4').onclick = () => { void runMp4ThumbnailExtraction(); };
}
if ($('yt-thumb-stop')) {
  $('yt-thumb-stop').onclick = () => { abortThumbExtraction(); };
}
if ($('yt-thumb-clear')) {
  $('yt-thumb-clear').onclick = () => {
    lastThumbSource = '';
    clearThumbnailStudio({ clearHtml: true, clearSelected: true });
    settingsChanged();
    say('Thumbnail cleared.');
  };
}

async function makeThumbnail(blob) {
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  try {
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(Error('Could not read a frame from this MP4.'));
      video.src = url;
    });
    const point = Math.min(0.75, Math.max(0, (video.duration || 1) / 2));
    await new Promise((resolve, reject) => {
      video.onseeked = resolve;
      video.onerror = () => reject(Error('Could not seek the MP4 for a thumbnail.'));
      video.currentTime = point;
    });
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const scale = Math.max(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
    const w = video.videoWidth * scale;
    const h = video.videoHeight * scale;
    canvas.getContext('2d').drawImage(video, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    const image = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    return image && new File([image], 'auto-thumbnail.jpg', { type: 'image/jpeg' });
  } finally { URL.revokeObjectURL(url); video.remove(); }
}

async function assignSlotFile(kind, file) {
  if (!file || !/\.mp4$/i.test(file.name)) throw Error('Choose an MP4 file.');
  const fileObj = { blob: file, name: file.name };
  bundleFiles[kind] = fileObj;
  updateBundleUI();
  say('Loaded ' + (kind === 'short' ? 'Short' : 'Long') + ' MP4: ' + file.name);
}

$('yt-file-short').onchange = async e => {
  try { if (e.target.files[0]) await assignSlotFile('short', e.target.files[0]); }
  catch (err) { say(err.message); }
};
$('yt-file-long').onchange = async e => {
  try { if (e.target.files[0]) await assignSlotFile('long', e.target.files[0]); }
  catch (err) { say(err.message); }
};

$('yt-file').onchange = async event => {
  try {
    const files = Array.from(event.target.files || []).filter(f => /\.mp4$/i.test(f.name));
    if (!files.length) {
      if (event.target.files?.length) throw Error('Choose an MP4 file.');
      return;
    }
    if (files.length >= 2 && metadataBundle?.variants?.short && metadataBundle?.variants?.long) {
      for (const file of files) {
        const obj = { blob: file, name: file.name };
        const matched = await detectMatchingVariant(obj);
        if (matched) bundleFiles[matched] = obj;
        else if (!bundleFiles.short) bundleFiles.short = obj;
        else if (!bundleFiles.long) bundleFiles.long = obj;
      }
      selectBundleVariant('both');
      return;
    }
    const file = files[0];
    const obj = { blob: file, name: file.name };
    if (metadataBundle) {
      const matched = await detectMatchingVariant(obj);
      if (matched) {
        bundleFiles[matched] = obj;
        selected = obj;
        $('yt-selected').textContent = file.name + ' · ' + (file.size / 1048576).toFixed(1) + ' MB';
        selectBundleVariant(matched);
        return;
      }
    }
    select(file, file.name);
  } catch (error) { say(error.message); }
};

async function loadRenderedHtmlForThumbnails({ force = false } = {}) {
  const rendered = latestRenderedHtml || window.__lastRenderedHtml || null;
  if (!rendered?.blob) return false;
  if (!force && (thumbHtmlSource || thumbnail)) return false;
  try {
    const htmlText = await rendered.blob.text();
    if (!htmlText || !htmlText.trim()) return false;
    clearThumbFrameCache();
    thumbHtmlSource = htmlText;
    thumbHtmlName = rendered.name || 'rendered.html';
    void runHtmlThumbnailExtraction();
    return true;
  } catch {
    return false;
  }
}

async function latest({ forceHtml = false } = {}) {
  try {
    if (!download.href.startsWith('blob:') || download.hidden) throw Error('Render an MP4 or choose a file first.');
    const response = await fetch(download.href);
    if (!response.ok) throw Error('The latest render is unavailable.');
    select(await response.blob(), download.download);
    const loadedHtml = await loadRenderedHtmlForThumbnails({ force: forceHtml });
    if (loadedHtml) {
      say('Loaded latest render and extracting frames from ' + thumbHtmlName + ' (10s intervals).');
    }
  } catch (error) { say(error.message); }
}
$('yt-render').onclick = () => { void latest({ forceHtml: false }); };
$('yt-from-render').onclick = () => {
  clearMetadataFields({ keepFiles: false, keepThumbnail: false });
  void latest({ forceHtml: true });
  say('Loaded latest render with cleared metadata. Extracting thumbnail frames from the same HTML…');
};
function renderVisibility() {
  $('yt-render').hidden = $('yt-from-render').hidden = download.hidden || !download.hasAttribute('href');
}
new MutationObserver(renderVisibility).observe(download, { attributes: true, attributeFilter: ['hidden', 'href'] });
renderVisibility();

function renderTitleChips(titles) {
  const wrap = $('yt-title-chips');
  if (!wrap) return;
  wrap.replaceChildren();
  wrap.hidden = titles.length === 0;
  titles.forEach((title, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'yt-chip' + (idx === 0 ? ' active' : '');
    btn.textContent = title.slice(0, 60) + (title.length > 60 ? '…' : '');
    btn.title = title;
    btn.onclick = () => {
      $('yt-title').value = title.slice(0, 100);
      for (const chip of wrap.querySelectorAll('.yt-chip')) chip.classList.toggle('active', chip === btn);
      save();
      updateCharCounters();
      settingsChanged();
    };
    wrap.append(btn);
  });
}

function setSelectIfOption(id, val) {
  const el = $(id);
  if (!el || val === undefined || val === null || val === '') return;
  const str = String(val);
  if (Array.from(el.options).some(opt => opt.value === str)) el.value = str;
}

function applyVariantFields(data) {
  const alt = $('yt-options');
  alt.replaceChildren(new Option('Choose a title', ''));
  const titles = (data.titles || []).filter(x => typeof x === 'string' && x.trim()).slice(0, 3);
  titles.forEach(title => alt.add(new Option(title, title)));
  renderTitleChips(titles);
  $('yt-title').value = titles.length ? titles[0].slice(0, 100) : '';
  for (const name of ['description', 'hashtags', 'tags']) {
    if (Array.isArray(data[name])) $('yt-' + name).value = data[name].join(name === 'tags' ? ', ' : ' ');
    else if (typeof data[name] === 'string') $('yt-' + name).value = data[name];
    else $('yt-' + name).value = '';
  }
  $('yt-episodeId').value = typeof data.episodeId === 'string' ? data.episodeId : '';
  $('yt-relatedVideo').value = typeof data.relatedVideo === 'string' ? data.relatedVideo : '';
  setSelectIfOption('yt-mode', data.mode);
  setSelectIfOption('yt-audience', data.audience);
  setSelectIfOption('yt-categoryId', data.categoryId);
  setSelectIfOption('yt-defaultLanguage', data.defaultLanguage);
  setSelectIfOption('yt-defaultAudioLanguage', data.defaultAudioLanguage);
  if (typeof data.containsSyntheticMedia === 'boolean') {
    setSelectIfOption('yt-containsSyntheticMedia', String(data.containsSyntheticMedia));
  } else {
    setSelectIfOption('yt-containsSyntheticMedia', 'false');
  }
  save();
  modeChanged();
  updateCharCounters();
  updateSetupSteps();
  settingsChanged();
}

async function applyMeta(data) {
  clearMetadataFields({ keepFiles: true, keepThumbnail: true });
  if (data.bundle?.variants) {
    metadataBundle = data.bundle;
    let initial = data.bundle.defaultVariant;
    if (selected) {
      const matched = await detectMatchingVariant(selected);
      if (matched) {
        initial = matched;
        bundleFiles[matched] = selected;
      }
    }
    activeVariant = initial;
    applyVariantFields(metadataBundle.variants[initial]);
    updateBundleUI();
    return;
  }
  applyVariantFields(data);
}

$('yt-options').onchange = () => {
  if (!value('options')) return;
  $('yt-title').value = value('options').slice(0, 100);
  save();
  updateCharCounters();
  settingsChanged();
};

$('yt-import').onchange = async event => {
  const input = event.target;
  try {
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 32000) {
      say('Use a metadata file of 32 KB or less.');
      return;
    }
    const parsed = parseMetadata(await file.text());
    await applyMeta(parsed);
    if (parsed.bundle?.variants) {
      const names = [parsed.bundle.variants.short ? 'Short (9:16)' : '', parsed.bundle.variants.long ? 'Long (16:9)' : ''].filter(Boolean).join(' + ');
      say('Episode bundle imported (' + names + '). Old metadata cleared. Switch formats above or choose "Upload both".');
    } else {
      say('Metadata imported. Old metadata cleared — review title and upload settings.');
    }
  } catch (error) {
    say('Could not import metadata. ' + error.message);
  } finally {
    input.value = '';
  }
};

function updateArmed() { $('yt-cancel').hidden = !armed; }
function clearArmed() { armed = null; updateArmed(); }
function settingsChanged() {
  if (!armed) return;
  clearArmed();
  say('Upload settings changed. Arm the next render again to apply these settings.');
}
$('yt-cancel').onclick = () => { clearArmed(); say('Armed upload cancelled.'); };

function uploadSummary(metadata, targetAccounts) {
  const audience = metadata.status.selfDeclaredMadeForKids ? 'Made for kids' : 'Not made for kids';
  const channelNames = targetAccounts.map(a => a.channel.title + (a.saved ? ' (Saved)' : ' (Temp)')).join('\n  • ');
  return 'Title: ' + metadata.snippet.title +
    '\nChannels (' + targetAccounts.length + '):\n  • ' + channelNames +
    '\nVisibility: ' + metadata.status.privacyStatus +
    '\nAudience: ' + audience +
    '\nCategory: ' + metadata.snippet.categoryId + ' · Language: ' + metadata.snippet.defaultLanguage +
    '\nAltered/synthetic disclosure: ' + (metadata.status.containsSyntheticMedia ? 'Yes' : 'No') +
    '\nThumbnail: ' + (thumbnail ? 'Selected custom image' : 'Auto-generated frame from MP4') +
    (metadata.status.publishAt ? '\nPublishes: ' + new Date(metadata.status.publishAt).toLocaleString() : '');
}

const megabytes = bytes => (bytes / 1048576).toFixed(1) + ' MiB';

$('yt-transfer-close').onclick = () => { $('yt-transfer').hidden = true; };
$('yt-receipts-all').onclick = () => {
  if (!latestReceipts.length) return;
  const blob = new Blob([JSON.stringify(latestReceipts, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'YouTube-Receipts-All.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

// Simultaneous multi-channel uploader with per-channel progress cards
const activeUploadKey = 'peeksembly-active-upload';
const defaultPageTitle = document.title;
let wakeLock = null;

function readResumeSessions() {
  try {
    const map = JSON.parse(localStorage.getItem(activeUploadKey) || '{}');
    return map && typeof map === 'object' ? map : {};
  } catch { return {}; }
}
function saveResumeSession(channelId, contentHash, sessionData) {
  try {
    const map = readResumeSessions();
    const k = channelId + ':' + contentHash;
    if (!sessionData) delete map[k];
    else map[k] = { ...sessionData, updatedAt: Date.now() };
    // Prune entries older than 50 minutes (YouTube session TTL is 55m)
    const cutoff = Date.now() - 50 * 60 * 1000;
    for (const [id, entry] of Object.entries(map)) {
      if (!entry?.updatedAt || entry.updatedAt < cutoff) delete map[id];
    }
    localStorage.setItem(activeUploadKey, JSON.stringify(map));
  } catch {}
}
function getResumeSession(channelId, contentHash) {
  const map = readResumeSessions();
  const entry = map[channelId + ':' + contentHash];
  if (!entry || !entry.directUrl || !entry.session) return null;
  if (Date.now() - (entry.updatedAt || 0) > 50 * 60 * 1000) return null;
  return entry;
}

async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible' && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch {}
}
async function releaseWakeLock() {
  try { if (wakeLock) await wakeLock.release(); } catch {}
  wakeLock = null;
}

function formatEta(remainingBytes, bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 1024 || remainingBytes <= 0) return '';
  const sec = Math.ceil(remainingBytes / bytesPerSec);
  if (sec < 60) return '~' + sec + 's left';
  return '~' + Math.floor(sec / 60) + 'm ' + String(sec % 60).padStart(2, '0') + 's left';
}

function formatSpeed(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec >= 1048576) return (bytesPerSec / 1048576).toFixed(1) + ' MB/s';
  return Math.round(bytesPerSec / 1024) + ' KB/s';
}

document.addEventListener('visibilitychange', () => {
  if (busy && document.visibilityState === 'visible') void acquireWakeLock();
});
window.addEventListener('beforeunload', event => {
  if (!busy) return;
  event.preventDefault();
  event.returnValue = '';
});

async function sendMultiple(source, metadata, targetAccounts, requestedEpisodeId = '') {
  if (busy) return;
  if (!targetAccounts.length) return say('Select at least one YouTube channel.');
  const targetPlaylist = value('playlist');
  const relatedVideo = value('relatedVideo');
  busy = true;
  clearArmed();
  latestReceipts.length = 0;
  void acquireWakeLock();

  const startedAt = performance.now();
  const panel = $('yt-transfer');
  const heading = $('yt-transfer-title');
  const badge = $('yt-transfer-badge');
  const gauge = $('yt-progress');
  const statusEl = $('yt-transfer-result');
  const listEl = $('yt-transfer-list');
  const closeBtn = $('yt-transfer-close');
  const allReceiptsBtn = $('yt-receipts-all');
  const singleLink = $('youtube-output');
  const singleReceipt = $('youtube-receipt');

  $('yt-submit').disabled = true;
  modeChanged();
  panel.hidden = false;
  panel.dataset.state = 'uploading';
  closeBtn.hidden = true;
  allReceiptsBtn.hidden = true;
  statusEl.hidden = true;
  singleLink.hidden = true;
  singleReceipt.hidden = true;
  listEl.replaceChildren();
  heading.textContent = targetAccounts.length > 1
    ? 'Uploading to ' + targetAccounts.length + ' channels simultaneously'
    : 'Uploading to YouTube';
  badge.className = 'badge';
  badge.textContent = 'Starting…';
  $('yt-transfer-video').textContent = metadata.snippet.title + ' · ' + megabytes(source.blob.size);
  say('');

  // Pre-build per-channel progress cards
  const jobStates = targetAccounts.map(account => {
    const card = document.createElement('div');
    card.className = 'yt-job-card';
    card.dataset.state = 'uploading';

    const top = document.createElement('div');
    top.className = 'yt-job-top';
    const title = document.createElement('strong');
    title.textContent = account.channel.title;
    const pill = document.createElement('span');
    pill.className = 'badge';
    pill.textContent = 'Hashing MP4…';
    top.append(title, pill);

    const bar = document.createElement('progress');
    bar.max = 100;
    bar.value = 0;
    const detail = document.createElement('small');
    detail.textContent = 'Preparing upload…';
    const actions = document.createElement('div');
    actions.className = 'yt-job-actions';
    actions.hidden = true;

    card.append(top, bar, detail, actions);
    listEl.append(card);
    return { account, card, pill, bar, detail, actions, percent: 0, loaded: 0, done: false, ok: false, mode: '' };
  });

  const totalBytesAll = source.blob.size * jobStates.length;
  const speedSamples = [];
  const recordSpeed = bytesLoaded => {
    const now = performance.now();
    speedSamples.push({ t: now, b: bytesLoaded });
    while (speedSamples.length > 2 && now - speedSamples[0].t > 5000) speedSamples.shift();
    if (speedSamples.length < 2) return bytesLoaded / Math.max(0.5, (now - startedAt) / 1000);
    const dt = (speedSamples.at(-1).t - speedSamples[0].t) / 1000;
    const db = speedSamples.at(-1).b - speedSamples[0].b;
    return dt > 0.2 && db >= 0 ? db / dt : bytesLoaded / Math.max(0.5, (now - startedAt) / 1000);
  };

  const updateOverall = () => {
    const seconds = Math.max(0.01, (performance.now() - startedAt) / 1000);
    const whole = Math.floor(seconds);
    $('yt-elapsed').textContent = Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0') + ' elapsed';
    const sentBytes = jobStates.reduce((s, j) => s + (j.loaded || source.blob.size * (j.percent / 100)), 0);
    const avg = totalBytesAll ? Math.min(100, (sentBytes / totalBytesAll) * 100) : 0;
    gauge.value = avg;
    const bps = recordSpeed(sentBytes);
    const speedTxt = formatSpeed(bps);
    const etaTxt = formatEta(totalBytesAll - sentBytes, bps);
    const doneCount = jobStates.filter(j => j.done).length;
    const modeLabel = jobStates.some(j => j.mode === 'direct') ? 'Direct' : (jobStates.some(j => j.mode === 'relay') ? 'Relay' : '');
    if (modeLabel && doneCount < jobStates.length) badge.textContent = modeLabel;
    $('yt-transfer-stats').textContent = [
      avg.toFixed(avg >= 100 || avg === 0 ? 0 : 1) + '%',
      megabytes(sentBytes) + ' / ' + megabytes(totalBytesAll),
      speedTxt,
      etaTxt,
      jobStates.length > 1 ? doneCount + ' / ' + jobStates.length + ' finished' : ''
    ].filter(Boolean).join(' · ');
    if (doneCount < jobStates.length) {
      document.title = Math.floor(avg) + '% · Uploading — ' + defaultPageTitle;
    }
  };
  updateOverall();
  const clock = setInterval(updateOverall, 400);
  panel.scrollIntoView({ block: 'nearest' });

  try {
    const contentHash = await sha256Blob(source.blob);
    let baseEpisodeId = String(requestedEpisodeId || '').trim();
    if (!baseEpisodeId) {
      baseEpisodeId = 'ep-' + contentHash.slice(0, 16);
      $('yt-episodeId').value = baseEpisodeId;
      save();
    }
    if (!episodeIdValid(baseEpisodeId)) throw Error('Episode ID must use letters, numbers, dots, dashes or underscores.');

    // Generate auto-thumbnail in parallel so it never delays upload start
    const thumbPromise = thumbnail ? Promise.resolve(thumbnail) : makeThumbnail(source.blob).catch(() => null);

    await Promise.allSettled(jobStates.map(async job => {
      const { account, card, pill, bar, detail, actions } = job;
      try {
        const resumeSession = account.saved ? getResumeSession(account.channel.id, contentHash) : null;
        if (!resumeSession) {
          pill.textContent = 'Checking duplicate…';
          const local = duplicateLocal(account.channel.id, baseEpisodeId, contentHash, metadata.snippet.title);
          if (local) throw Object.assign(Error('Duplicate blocked: ' + (local.videoId || local.title)), { duplicate: true });
          if (account.saved) {
            const remote = await serverRequest({
              action: 'check_duplicate', channelId: account.channel.id, episodeId: baseEpisodeId, contentHash, metadata
            });
            if (remote.duplicate) {
              throw Object.assign(Error('Duplicate blocked: ' + remote.matches.map(m => m.videoId || m.title).join(', ')), { duplicate: true });
            }
          }
        }
        pill.textContent = resumeSession ? 'Resuming…' : 'Uploading…';
        detail.textContent = resumeSession
          ? 'Resuming interrupted upload directly with YouTube…'
          : 'Starting upload as ' + metadata.status.privacyStatus + '…';

        const jobStart = performance.now();
        let lastUi = 0;
        const onProgress = (p, info = {}) => {
          if (!Number.isFinite(p)) return;
          job.percent = Math.min(100, Math.max(job.percent, p));
          if (Number.isFinite(info.loaded)) job.loaded = Math.max(job.loaded, info.loaded);
          if (info.mode) job.mode = info.mode;
          bar.value = job.percent;
          const now = performance.now();
          if (now - lastUi >= 150 || job.percent >= 100) {
            lastUi = now;
            const elapsedSec = Math.max(0.2, (now - jobStart) / 1000);
            const curLoaded = job.loaded || source.blob.size * (job.percent / 100);
            const curBps = curLoaded / elapsedSec;
            const eta = formatEta(source.blob.size - curLoaded, curBps);
            pill.textContent = (job.mode === 'direct' ? 'Direct · ' : job.mode === 'relay' ? 'Relay · ' : '') + Math.floor(job.percent) + '%';
            detail.textContent = [
              megabytes(curLoaded) + ' / ' + megabytes(source.blob.size),
              formatSpeed(curBps),
              eta
            ].filter(Boolean).join(' · ');
          }
        };
        const options = {
          blob: source.blob, metadata, onProgress, episodeId: baseEpisodeId, contentHash, resumeSession,
          onSession: sess => { if (account.saved) saveResumeSession(account.channel.id, contentHash, sess); },
          onStatus: msg => { detail.textContent = msg; }
        };
        const result = account.saved
          ? await uploadPrivate({ ...options, channelId: account.channel.id })
          : await uploadVideo({ ...options, token: account.token });
        if (account.saved) saveResumeSession(account.channel.id, contentHash, null);
        job.percent = 100;
        job.loaded = source.blob.size;
        bar.value = 100;
        const receipt = receiptFor(result, metadata, account, baseEpisodeId, contentHash, source.blob.size);
        latestReceipts.push(receipt);
        offerReceipt(receipt);

        let extraNote = '';
        if (targetPlaylist && account.saved && account === targetAccounts.find(a => a.saved)) {
          try {
            await serverRequest({ action: 'add_to_playlist', channelId: account.channel.id, playlistId: targetPlaylist, videoId: result.id });
            extraNote += ' · Added to playlist';
          } catch (err) { extraNote += ' · Playlist failed: ' + err.message; }
        }
        const sharedThumb = await thumbPromise;
        if (sharedThumb) {
          try {
            if (account.saved) await uploadSavedThumbnail({ videoId: result.id, channelId: account.channel.id, blob: sharedThumb });
            else await uploadThumbnail({ token: account.token, videoId: result.id, blob: sharedThumb });
            extraNote += thumbnail ? ' · Custom thumbnail set' : ' · Auto thumbnail set';
          } catch (err) { extraNote += ' · Thumbnail failed: ' + err.message; }
        }

        const studioUrl = 'https://studio.youtube.com/video/' + encodeURIComponent(result.id) + '/edit';
        card.dataset.state = 'success';
        pill.className = 'badge ok';
        pill.textContent = 'Uploaded';
        detail.textContent = 'Visibility: ' + (result.status?.privacyStatus || metadata.status.privacyStatus) +
          ' · Video ID: ' + result.id + extraNote +
          (relatedVideo ? ' · Set Related video in Studio' : '');

        const openLink = document.createElement('a');
        openLink.className = 'download';
        openLink.href = studioUrl;
        openLink.target = '_blank';
        openLink.rel = 'noopener';
        openLink.textContent = 'Open in Studio';
        const rcptUrl = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2) + '\n'], { type: 'application/json' }));
        const rcptLink = document.createElement('a');
        rcptLink.className = 'download secondary';
        rcptLink.href = rcptUrl;
        rcptLink.download = 'YouTube-Receipt-' + account.channel.id + '.json';
        rcptLink.textContent = 'Receipt JSON';
        actions.append(openLink, rcptLink);
        actions.hidden = false;
        job.ok = true;

        if (targetAccounts.length === 1) {
          singleLink.href = studioUrl;
          singleLink.hidden = false;
        }
      } catch (error) {
        card.dataset.state = 'error';
        pill.className = error.duplicate ? 'badge warn' : 'badge err';
        pill.textContent = error.duplicate ? 'Duplicate' : 'Failed';
        detail.textContent = error.message;
      } finally {
        job.done = true;
      }
    }));

    updateOverall();
    const okCount = jobStates.filter(j => j.ok).length;
    const failCount = jobStates.length - okCount;
    if (okCount === jobStates.length) {
      panel.dataset.state = 'success';
      heading.textContent = jobStates.length > 1 ? 'All ' + okCount + ' channel uploads succeeded' : 'Upload successful';
      badge.className = 'badge ok';
      badge.textContent = 'Complete';
    } else if (okCount > 0) {
      panel.dataset.state = 'uploading';
      heading.textContent = okCount + ' uploaded · ' + failCount + ' failed';
      badge.className = 'badge warn';
      badge.textContent = 'Partial';
    } else {
      panel.dataset.state = 'error';
      heading.textContent = 'Upload failed';
      badge.className = 'badge err';
      badge.textContent = 'Error';
    }
    allReceiptsBtn.hidden = latestReceipts.length < 2;
    statusEl.textContent = okCount + ' of ' + jobStates.length + ' channels confirmed. YouTube may still be processing the videos.';
    statusEl.hidden = false;
  } catch (error) {
    panel.dataset.state = 'error';
    heading.textContent = 'Upload could not start';
    badge.className = 'badge err';
    badge.textContent = 'Error';
    statusEl.textContent = error.message;
    statusEl.hidden = false;
  } finally {
    clearInterval(clock);
    document.title = defaultPageTitle;
    void releaseWakeLock();
    closeBtn.hidden = false;
    busy = false;
    modeChanged();
    void uploadNextAutomaticRender();
  }
}

async function sendDualBundle(targetAccounts, formSettings) {
  if (busy) return;
  if (!metadataBundle?.variants?.short || !metadataBundle?.variants?.long) {
    return say('Load a metadata JSON containing both Short and Long entries.');
  }
  const shortFile = bundleFiles.short;
  const longFile = bundleFiles.long;
  if (!shortFile || !longFile) return say('Select both the Short MP4 and Long MP4 before uploading.');
  const autoLink = Boolean($('yt-autolink-long')?.checked);
  const longVar = metadataBundle.variants.long;
  const shortVar = metadataBundle.variants.short;
  const baseOpts = (variant, relatedOverride) => ({
    title: variant.titles[0] || '',
    description: variant.description || '',
    hashtags: variant.hashtags || '',
    tags: variant.tags || '',
    mode: formSettings.mode,
    publishAt: formSettings.publishAt,
    audience: formSettings.audience,
    categoryId: formSettings.categoryId,
    defaultLanguage: variant.defaultLanguage || formSettings.defaultLanguage,
    defaultAudioLanguage: variant.defaultAudioLanguage || formSettings.defaultAudioLanguage,
    containsSyntheticMedia: variant.containsSyntheticMedia ?? formSettings.containsSyntheticMedia,
    license: formSettings.license,
    embeddable: formSettings.embeddable,
    publicStatsViewable: formSettings.publicStatsViewable,
    relatedVideo: relatedOverride || variant.relatedVideo || ''
  });
  // Validate both variants up front before starting any upload
  const longMeta = videoMetadata(baseOpts(longVar));
  const shortPreviewMeta = videoMetadata(baseOpts(shortVar));
  const ok = await confirmAction({
    title: 'Upload Long + Short to ' + targetAccounts.length + (targetAccounts.length === 1 ? ' channel?' : ' channels?'),
    body: 'Long (16:9): ' + longFile.name + ' (' + megabytes(longFile.blob.size) + ')\n  ' + longMeta.snippet.title +
      '\nShort (9:16): ' + shortFile.name + ' (' + megabytes(shortFile.blob.size) + ')\n  ' + shortPreviewMeta.snippet.title +
      '\n\nChannels (' + targetAccounts.length + '): ' + targetAccounts.map(a => a.channel.title).join(', ') +
      '\nVisibility: ' + longMeta.status.privacyStatus +
      '\nAuto-link Long video in Short: ' + (autoLink ? 'Yes' : 'No'),
    okLabel: 'Upload both (' + (targetAccounts.length * 2) + ' videos)'
  });
  if (!ok) return;

  busy = true;
  clearArmed();
  latestReceipts.length = 0;
  const startedAt = performance.now();
  const panel = $('yt-transfer');
  const heading = $('yt-transfer-title');
  const badge = $('yt-transfer-badge');
  const gauge = $('yt-progress');
  const statusEl = $('yt-transfer-result');
  const listEl = $('yt-transfer-list');
  const closeBtn = $('yt-transfer-close');
  const allReceiptsBtn = $('yt-receipts-all');
  $('youtube-output').hidden = true;
  $('youtube-receipt').hidden = true;
  modeChanged();
  panel.hidden = false;
  panel.dataset.state = 'uploading';
  closeBtn.hidden = true;
  allReceiptsBtn.hidden = true;
  statusEl.hidden = true;
  listEl.replaceChildren();
  heading.textContent = 'Uploading Long + Short bundle';
  badge.className = 'badge';
  badge.textContent = 'Starting…';
  $('yt-transfer-video').textContent = (metadataBundle.topic || 'Episode bundle') + ' · ' + megabytes(longFile.blob.size + shortFile.blob.size) + ' per channel';
  say('');
  void acquireWakeLock();

  const jobCards = [];
  const makeCard = (kind, account) => {
    const card = document.createElement('div');
    card.className = 'yt-job-card';
    card.dataset.state = 'uploading';
    const top = document.createElement('div');
    top.className = 'yt-job-top';
    const title = document.createElement('strong');
    title.textContent = (kind === 'long' ? 'Long (16:9)' : 'Short (9:16)') + ' · ' + account.channel.title;
    const pill = document.createElement('span');
    pill.className = 'badge';
    pill.textContent = kind === 'short' && autoLink ? 'Waiting for Long…' : 'Hashing…';
    top.append(title, pill);
    const bar = document.createElement('progress');
    bar.max = 100; bar.value = 0;
    const detail = document.createElement('small');
    detail.textContent = 'Queued';
    const actions = document.createElement('div');
    actions.className = 'yt-job-actions';
    actions.hidden = true;
    card.append(top, bar, detail, actions);
    listEl.append(card);
    const job = { kind, account, card, pill, bar, detail, actions, percent: 0, loaded: 0, mode: '', done: false, ok: false, videoId: null };
    jobCards.push(job);
    return job;
  };
  const longJobs = targetAccounts.map(a => makeCard('long', a));
  const shortJobs = targetAccounts.map(a => makeCard('short', a));
  const totalBytes = (longFile.blob.size + shortFile.blob.size) * targetAccounts.length;
  const speedSamples = [];
  const updateOverall = () => {
    const seconds = Math.max(0.01, (performance.now() - startedAt) / 1000);
    const whole = Math.floor(seconds);
    $('yt-elapsed').textContent = Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0') + ' elapsed';
    const sent = jobCards.reduce((sum, j) => sum + (j.loaded || (j.kind === 'long' ? longFile.blob.size : shortFile.blob.size) * (j.percent / 100)), 0);
    const pct = totalBytes ? Math.min(100, (sent / totalBytes) * 100) : 0;
    gauge.value = pct;
    const now = performance.now();
    speedSamples.push({ t: now, b: sent });
    while (speedSamples.length > 2 && now - speedSamples[0].t > 5000) speedSamples.shift();
    const dt = speedSamples.length >= 2 ? (speedSamples.at(-1).t - speedSamples[0].t) / 1000 : 0;
    const db = speedSamples.length >= 2 ? speedSamples.at(-1).b - speedSamples[0].b : 0;
    const bps = dt > 0.2 && db >= 0 ? db / dt : sent / Math.max(0.5, seconds);
    const doneCount = jobCards.filter(j => j.done).length;
    const modeLabel = jobCards.some(j => j.mode === 'direct') ? 'Direct' : (jobCards.some(j => j.mode === 'relay') ? 'Relay' : '');
    if (modeLabel && doneCount < jobCards.length) badge.textContent = modeLabel;
    $('yt-transfer-stats').textContent = [
      pct.toFixed(pct >= 100 || pct === 0 ? 0 : 1) + '%',
      megabytes(sent) + ' / ' + megabytes(totalBytes),
      formatSpeed(bps),
      formatEta(totalBytes - sent, bps),
      doneCount + ' / ' + jobCards.length + ' finished'
    ].filter(Boolean).join(' · ');
    if (doneCount < jobCards.length) document.title = Math.floor(pct) + '% · Uploading — ' + defaultPageTitle;
  };
  updateOverall();
  const clock = setInterval(updateOverall, 400);
  panel.scrollIntoView({ block: 'nearest' });

  const runOne = async (job, fileObj, variant, metadata, episodeFallback) => {
    const { account, card, pill, bar, detail, actions } = job;
    try {
      const contentHash = await sha256Blob(fileObj.blob);
      const episodeId = (variant.episodeId || '').trim() || ('ep-' + contentHash.slice(0, 16));
      const resumeSession = account.saved ? getResumeSession(account.channel.id, contentHash) : null;
      if (!resumeSession) {
        pill.textContent = 'Checking duplicate…';
        const local = duplicateLocal(account.channel.id, episodeId, contentHash, metadata.snippet.title);
        if (local) throw Object.assign(Error('Duplicate blocked: ' + (local.videoId || local.title)), { duplicate: true });
        if (account.saved) {
          const remote = await serverRequest({ action: 'check_duplicate', channelId: account.channel.id, episodeId, contentHash, metadata });
          if (remote.duplicate) throw Object.assign(Error('Duplicate blocked: ' + remote.matches.map(m => m.videoId || m.title).join(', ')), { duplicate: true });
        }
      }
      pill.textContent = resumeSession ? 'Resuming…' : 'Uploading…';
      const thumbPromise = (job.kind === 'long' && thumbnail)
        ? Promise.resolve(thumbnail)
        : (job.kind === 'long' || !thumbnail) ? makeThumbnail(fileObj.blob).catch(() => null) : Promise.resolve(null);
      const jobStart = performance.now();
      let lastUi = 0;
      const onProgress = (p, info = {}) => {
        if (!Number.isFinite(p)) return;
        job.percent = Math.min(100, Math.max(job.percent, p));
        if (Number.isFinite(info.loaded)) job.loaded = Math.max(job.loaded, info.loaded);
        if (info.mode) job.mode = info.mode;
        bar.value = job.percent;
        const now = performance.now();
        if (now - lastUi >= 150 || job.percent >= 100) {
          lastUi = now;
          const elapsedSec = Math.max(0.2, (now - jobStart) / 1000);
          const curLoaded = job.loaded || fileObj.blob.size * (job.percent / 100);
          const curBps = curLoaded / elapsedSec;
          pill.textContent = (job.mode === 'direct' ? 'Direct · ' : job.mode === 'relay' ? 'Relay · ' : '') + Math.floor(job.percent) + '%';
          detail.textContent = [megabytes(curLoaded) + ' / ' + megabytes(fileObj.blob.size), formatSpeed(curBps), formatEta(fileObj.blob.size - curLoaded, curBps)].filter(Boolean).join(' · ');
        }
      };
      const options = {
        blob: fileObj.blob, metadata, onProgress, episodeId, contentHash, resumeSession,
        onSession: sess => { if (account.saved) saveResumeSession(account.channel.id, contentHash, sess); },
        onStatus: msg => { detail.textContent = msg; }
      };
      const result = account.saved
        ? await uploadPrivate({ ...options, channelId: account.channel.id })
        : await uploadVideo({ ...options, token: account.token });
      if (account.saved) saveResumeSession(account.channel.id, contentHash, null);
      job.percent = 100; job.loaded = fileObj.blob.size; bar.value = 100; job.videoId = result.id; job.ok = true;
      const receipt = { ...receiptFor(result, metadata, account, episodeId, contentHash, fileObj.blob.size), format: job.kind };
      latestReceipts.push(receipt);
      offerReceipt(receipt);
      let extra = '';
      const thumb = await thumbPromise;
      if (thumb) {
        try {
          if (account.saved) await uploadSavedThumbnail({ videoId: result.id, channelId: account.channel.id, blob: thumb });
          else await uploadThumbnail({ token: account.token, videoId: result.id, blob: thumb });
          extra += ' · Thumbnail set';
        } catch (err) { extra += ' · Thumbnail failed: ' + err.message; }
      }
      const studioUrl = 'https://studio.youtube.com/video/' + encodeURIComponent(result.id) + '/edit';
      card.dataset.state = 'success';
      pill.className = 'badge ok';
      pill.textContent = 'Uploaded';
      detail.textContent = 'Video ID: ' + result.id + ' · ' + (result.status?.privacyStatus || metadata.status.privacyStatus) + extra +
        (episodeFallback ? ' · Linked Long: ' + episodeFallback : '');
      const openLink = document.createElement('a');
      openLink.className = 'download'; openLink.href = studioUrl; openLink.target = '_blank'; openLink.rel = 'noopener'; openLink.textContent = 'Open in Studio';
      const rcptUrl = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2) + '\n'], { type: 'application/json' }));
      const rcptLink = document.createElement('a');
      rcptLink.className = 'download secondary'; rcptLink.href = rcptUrl; rcptLink.download = 'YouTube-Receipt-' + job.kind + '-' + account.channel.id + '.json'; rcptLink.textContent = 'Receipt JSON';
      actions.append(openLink, rcptLink);
      actions.hidden = false;
    } catch (error) {
      card.dataset.state = 'error';
      pill.className = error.duplicate ? 'badge warn' : 'badge err';
      pill.textContent = error.duplicate ? 'Duplicate' : 'Failed';
      detail.textContent = error.message;
    } finally { job.done = true; }
  };

  try {
    const longByChannel = new Map();
    if (autoLink) {
      await Promise.allSettled(longJobs.map(async job => {
        await runOne(job, longFile, longVar, longMeta, '');
        if (job.videoId) longByChannel.set(job.account.channel.id, job.videoId);
      }));
      await Promise.allSettled(shortJobs.map(async job => {
        const linked = longByChannel.get(job.account.channel.id) || '';
        const meta = videoMetadata(baseOpts(shortVar, linked));
        await runOne(job, shortFile, shortVar, meta, linked);
      }));
    } else {
      await Promise.allSettled([
        ...longJobs.map(job => runOne(job, longFile, longVar, longMeta, '')),
        ...shortJobs.map(job => runOne(job, shortFile, shortVar, shortPreviewMeta, ''))
      ]);
    }
    updateOverall();
    const okCount = jobCards.filter(j => j.ok).length;
    if (okCount === jobCards.length) {
      panel.dataset.state = 'success';
      heading.textContent = 'All ' + okCount + ' Short + Long uploads succeeded';
      badge.className = 'badge ok'; badge.textContent = 'Complete';
    } else if (okCount > 0) {
      panel.dataset.state = 'uploading';
      heading.textContent = okCount + ' of ' + jobCards.length + ' uploads succeeded';
      badge.className = 'badge warn'; badge.textContent = 'Partial';
    } else {
      panel.dataset.state = 'error';
      heading.textContent = 'Bundle upload failed';
      badge.className = 'badge err'; badge.textContent = 'Error';
    }
    allReceiptsBtn.hidden = latestReceipts.length < 2;
    statusEl.textContent = okCount + ' of ' + jobCards.length + ' videos confirmed.' +
      (autoLink ? ' Shorts with linked Long videos also include a watch link in the description (set the Shorts Related video control manually in Studio).' : '');
    statusEl.hidden = false;
  } finally {
    clearInterval(clock);
    document.title = defaultPageTitle;
    void releaseWakeLock();
    closeBtn.hidden = false;
    busy = false;
    modeChanged();
  }
}

$('yt-form').onsubmit = async event => {
  event.preventDefault();
  save();
  try {
    if (value('mode') === 'draft') { say('Draft saved on this device.'); return; }
    const settings = values();
    const targets = requireActiveAccounts();
    if (activeVariant === 'both' && metadataBundle?.variants?.short && metadataBundle?.variants?.long) {
      void sendDualBundle(targets, settings);
      return;
    }
    const metadata = videoMetadata(settings);
    if (!selected) throw Error('Choose an MP4 or use your latest render.');
    const ok = await confirmAction({
      title: 'Upload to ' + targets.length + (targets.length === 1 ? ' channel?' : ' channels simultaneously?'),
      body: 'File: ' + selected.name + ' (' + megabytes(selected.blob.size) + ')\n' + uploadSummary(metadata, targets),
      okLabel: targets.length > 1 ? 'Upload to all ' + targets.length : 'Start upload'
    });
    if (!ok) return;
    void sendMultiple(selected, metadata, targets, settings.episodeId);
  } catch (error) { say(error.message); }
};

$('yt-arm').onclick = async () => {
  try {
    const settings = values();
    const targets = requireActiveAccounts();
    const metadata = videoMetadata(settings);
    const ok = await confirmAction({
      title: 'Arm upload after next render?',
      body: uploadSummary(metadata, targets),
      okLabel: 'Arm upload'
    });
    if (!ok) return;
    armed = { metadata, episodeId: settings.episodeId, targets: [...targets] };
    updateArmed();
    say('Armed for the next completed render across ' + targets.length + (targets.length === 1 ? ' channel.' : ' channels.'));
  } catch (error) { say(error.message); }
};

function removeAutomaticPermission() {
  localStorage.removeItem(automaticKey);
  autoQueue.length = 0;
  updateAutomaticPanel();
}

$('yt-auto-enable').onclick = async () => {
  try {
    const targets = requireActiveAccounts().filter(a => a.saved);
    if (!targets.length) throw Error('Select at least one saved YouTube channel first.');
    const ok = await confirmAction({
      title: 'Enable automatic private uploads?',
      body: 'Future MP4 renders in this browser will upload privately to:\n  • ' +
        targets.map(a => a.channel.title).join('\n  • ') +
        '\n\nYou can turn this off anytime.',
      okLabel: 'Enable auto-upload'
    });
    if (!ok) return;
    localStorage.setItem(automaticKey, JSON.stringify({
      grant: crypto.randomUUID(),
      channels: targets.map(a => ({ id: a.channel.id, title: a.channel.title })),
      channelId: targets[0].channel.id,
      channelTitle: targets[0].channel.title
    }));
    $('yt-mode').value = 'private';
    clearArmed();
    save();
    modeChanged();
    say('Automatic private uploads enabled for ' + targets.length + (targets.length === 1 ? ' channel.' : ' channels.'));
  } catch (error) { say(error.message); }
};

$('yt-auto-off').onclick = () => {
  try { removeAutomaticPermission(); say('Automatic uploads turned off.'); }
  catch { say('Could not turn off automatic uploads. Check browser storage permissions.'); }
};

window.addEventListener('storage', event => {
  if (event.key !== automaticKey && event.key !== null) return;
  const permission = automaticPermission();
  autoQueue.length = 0;
  if (permission && hostedClient && !connectionRestore) connectionRestore = refreshSavedChannel();
  updateAutomaticPanel();
});

async function uploadNextAutomaticRender() {
  if (busy || !autoQueue.length) return;
  const permission = automaticPermission();
  if (!permission || value('mode') !== 'private') {
    autoQueue.length = 0;
    updateAutomaticPanel();
    return;
  }
  const permIds = new Set((permission.channels || []).map(c => c.id));
  const targets = Array.from(accounts.values()).filter(a => a.saved && !a.sessionMissing && permIds.has(a.channel.id));
  if (!targets.length) {
    autoQueue.length = 0;
    updateAutomaticPanel();
    return;
  }
  const job = autoQueue.shift();
  updateAutomaticPanel();
  if (job.grant !== permission.grant) return uploadNextAutomaticRender();
  await sendMultiple(job.source, job.metadata, targets, '');
}

window.addEventListener('mp4-rendered', async event => {
  if (event.detail?.html) {
    latestRenderedHtml = {
      blob: event.detail.html,
      name: event.detail.htmlName || event.detail.html.name || 'rendered.html'
    };
  }
  const job = armed;
  const permission = automaticPermission();
  if (!job && !permission) return;
  if (job) {
    clearArmed();
    try {
      select(event.detail.blob, event.detail.name);
      if (busy) throw Error('Another upload is active. Upload this video after it completes.');
      void sendMultiple(selected, job.metadata, job.targets, job.episodeId);
    } catch (error) { say(error.message); }
    return;
  }
  const { id, blob, name } = event.detail;
  if (!id || seenRenders.has(id)) return;
  seenRenders.add(id);
  await connectionRestore;
  if (!permission.grant || automaticPermission()?.grant !== permission.grant) return;
  if (value('mode') !== 'private') { updateAutomaticPanel(); return; }
  try {
    const metadata = videoMetadata({ ...values(), mode: 'private' });
    select(blob, name);
    autoQueue.push({ source: selected, metadata, grant: permission.grant });
    updateAutomaticPanel();
    void uploadNextAutomaticRender();
  } catch (error) {
    say('MP4 ready. Automatic upload skipped. ' + error.message);
  }
});

// Persistent saved-channel connection + mobile recovery
const oauthStorageKey = 'yt-connection-in-progress';
const recoveryPrefix = 'ytb1_';

function serverPanel(channel, ready = true) {
  $('yt-persistent').hidden = false;
  $('yt-owner').hidden = ready;
  $('yt-save-channel').hidden = !ready;
  $('yt-save-channel').textContent = channel ? 'Connect another saved channel' : 'Connect YouTube channel (one-time)';
  $('yt-server-state').textContent = channel
    ? 'Channels stay saved across sessions. Connect as many channels as you want — all selected channels upload simultaneously.'
    : ready
      ? 'One-time sign-in saves your channel(s) encrypted on the server for browser & AI uploads.'
      : 'Server OAuth setup is incomplete. You can still use "Add temporary channel" below.';
}

const connectionNotes = {
  session: 'The sign-in cookie was missing or expired. Open the upload page directly in Chrome or Safari and finish sign-in within 10 minutes.',
  tab: 'Google opened a different browser. Paste the recovery code you copied before sign-in, then click Complete connection.',
  receipt: 'The browser dropped the Google return info. Start a new connection and copy the recovery code before continuing.',
  state: 'The sign-in tabs did not match. Close older sign-in tabs and try again.',
  canceled: 'Google did not complete consent. Select your channel and allow all YouTube permissions.',
  grant: 'The authorization code expired or was already used. Start a fresh sign-in.',
  client: 'Google rejected the OAuth client. Check YOUTUBE_CLIENT_SECRET in Vercel.',
  exchange: 'Could not exchange Google authorization code. Check redirect URI and client settings.',
  offline: 'Google did not grant offline access. Grant offline access when prompted.',
  permissions: 'Please grant channel, upload, and playlist permissions.',
  api_disabled: 'Enable YouTube Data API v3 in Google Cloud Console.',
  quota: 'YouTube API quota is exhausted. Wait for quota reset.',
  no_channel: 'No YouTube channel found on that Google account.',
  multiple: 'Multiple channels returned. Select a single channel per sign-in, then repeat to add more.',
  channel: 'Could not verify the YouTube channel. Check API permissions.',
  storage: 'Vercel Blob could not save the channel. Check BLOB_READ_WRITE_TOKEN.',
  failed: 'Could not finish sign-in. Check app configuration.',
  browser: 'Google succeeded but cookies were not retained. Enable cookies and retry.',
  read: 'Could not load saved connections. Refresh this page.'
};

function connectionNote(message = '', ok = false) {
  const note = $('yt-connection-note');
  note.hidden = !message;
  note.dataset.ok = String(ok);
  note.textContent = message;
}

function sharedProof(flowId, tabProof) {
  try {
    const attempt = JSON.parse(localStorage.getItem(oauthStorageKey));
    if (!attempt) return;
    const matches = Boolean(flowId && attempt.state === flowId || tabProof && attempt.proof === tabProof);
    if (matches || attempt.expires <= Date.now()) localStorage.removeItem(oauthStorageKey);
    if (matches && attempt.expires > Date.now()) return attempt.proof;
  } catch {}
}

async function refreshSavedChannel(result, pending = false) {
  let issue = Object.hasOwn(connectionNotes, result) ? connectionNotes[result] : null;
  try {
    const status = await serverRequest(null, undefined, 12000);
    const { ready, outcome, playlistsEnabled: playlistGrant } = status;
    const liveChannels = Array.isArray(status.channels) && status.channels.length
      ? status.channels
      : (status.channel ? [status.channel] : []);
    let sessionMissing = false;
    if (!liveChannels.length && !issue) {
      const restored = await restoreCachedSavedChannel();
      if (restored) { liveChannels.push(restored); sessionMissing = true; }
    }
    playlistsEnabled = Boolean(playlistGrant);
    if (!result && Object.hasOwn(connectionNotes, outcome)) issue = connectionNotes[outcome];
    if (!result && outcome === 'resume') issue = connectionNotes.receipt;
    serverPanel(liveChannels[0] || null, ready);
    $('yt-recover').hidden = !recoveryReceipt;

    if (liveChannels.length) {
      try { localStorage.setItem(savedChannelKey, JSON.stringify(liveChannels[0])); } catch {}
      for (const ch of liveChannels) {
        const acc = { channel: ch, saved: true, sessionMissing, expires: Infinity };
        accounts.set(ch.id, acc);
        if (!sessionMissing) selectedChannelIds.add(ch.id);
      }
      savedAccount = accounts.get(liveChannels[0].id);
      if (!sessionMissing) {
        try {
          const roster = await serverRequest({ action: 'saved_channels' });
          const activeSet = new Set(roster.activeIds || liveChannels.map(c => c.id));
          for (const ch of roster.channels || []) {
            if (activeSet.has(ch.id)) continue;
            if (!accounts.has(ch.id)) {
              accounts.set(ch.id, { channel: ch, saved: true, sessionMissing: true, expires: Infinity });
            }
          }
        } catch {}
      }
      if (!credentials) credentials = savedAccount;
      showAccount();
    } else {
      showAccount();
    }
    if (issue) connectionNote(issue);
    else if (liveChannels.length && !sessionMissing) {
      connectionNote(liveChannels.map(c => c.title).join(', ') + ' · Saved & ready', true);
    } else if (sessionMissing) {
      connectionNote('Saved channel found. Click the channel card below to reactivate.', true);
    } else if ((result || outcome) === 'saved') connectionNote(connectionNotes.browser);
    else if (pending) connectionNote('Sign-in returned without a saved channel. Try again and copy the recovery code before continuing.');
  } catch {
    serverPanel(null);
    $('yt-recover').hidden = !recoveryReceipt;
    connectionNote(issue || connectionNotes.read);
  }
}

async function restoreChannel() {
  let pending = false;
  let proof;
  try {
    pending = Number(sessionStorage.getItem('yt-consent-until')) > Date.now();
    proof = sessionStorage.getItem('yt-oauth-proof');
    sessionStorage.removeItem('yt-consent-until');
    sessionStorage.removeItem('yt-oauth-proof');
  } catch {}
  const params = new URLSearchParams(location.hash.split('?')[1]);
  let result = params.get('connection');
  const receipt = params.get('receipt');
  if (result || receipt) history.replaceState(null, '', '#youtube');
  const fromSameBrowser = sharedProof(params.get('flow'), proof);
  let recoveryError;
  if (result === 'resume') {
    recoveryReceipt = receipt;
    const originalProof = fromSameBrowser || proof;
    if (!receipt) result = 'receipt';
    else if (!originalProof) result = 'tab';
    else {
      try {
        const resumed = await serverRequest({ action: 'resume_oauth', proof: originalProof, receipt });
        result = resumed.outcome;
        recoveryReceipt = null;
      } catch (error) {
        result = 'tab';
        recoveryError = error.message;
      }
    }
  }
  await refreshSavedChannel(result, pending);
  if (recoveryError) connectionNote(recoveryError);
  if (result) $('yt-persistent').scrollIntoView({ block: 'start' });
  updateAutomaticPanel();
}

$('yt-save-channel').onclick = async () => {
  const button = $('yt-save-channel');
  button.disabled = true;
  recoveryReceipt = null;
  $('yt-recover').hidden = true;
  $('yt-handoff').hidden = true;
  $('yt-code-fallback').hidden = true;
  $('yt-code-value').value = '';
  pendingGoogle = null;
  try {
    const { url, proof } = await serverRequest({ action: 'connect' });
    pendingGoogle = { url, proof, expires: Date.now() + 600000 };
    connectionNote();
    $('yt-handoff').hidden = false;
  } catch (e) { connectionNote(e.message); }
  finally { button.disabled = false; }
};

$('yt-copy-recovery').onclick = async () => {
  if (!pendingGoogle || pendingGoogle.expires <= Date.now()) {
    connectionNote('This recovery code expired. Click Connect again.');
    return;
  }
  const code = recoveryPrefix + pendingGoogle.proof;
  try {
    await navigator.clipboard.writeText(code);
    connectionNote('Recovery code copied. Paste it only on this site if Google opens another browser.', true);
  } catch {
    const field = $('yt-code-value');
    field.value = code;
    $('yt-code-fallback').hidden = false;
    field.focus();
    field.select();
    connectionNote('Copy the selected recovery code before continuing.');
  }
};

$('yt-google-continue').onclick = async () => {
  if (!pendingGoogle || pendingGoogle.expires <= Date.now()) {
    connectionNote('This sign-in expired. Click Connect again.');
    return;
  }
  const { url, proof, expires } = pendingGoogle;
  const state = new URL(url).searchParams.get('state');
  save();
  try {
    sessionStorage.setItem('yt-oauth-proof', proof);
    sessionStorage.setItem('yt-consent-until', String(expires));
  } catch {}
  try { localStorage.setItem(oauthStorageKey, JSON.stringify({ state, proof, expires })); } catch {}
  location.assign(url);
};

$('yt-recover').onsubmit = async event => {
  event.preventDefault();
  const field = $('yt-recovery-code');
  const code = field.value.trim();
  if (!recoveryReceipt || !/^ytb1_[A-Za-z0-9_-]{100,1024}$/.test(code)) {
    connectionNote('Paste the recovery code copied from this site before Google sign-in.');
    return;
  }
  const button = $('yt-complete-recovery');
  button.disabled = true;
  try {
    const { outcome } = await serverRequest({ action: 'resume_oauth', proof: code.slice(recoveryPrefix.length), receipt: recoveryReceipt });
    recoveryReceipt = null;
    field.value = '';
    await refreshSavedChannel(outcome);
  } catch (error) { connectionNote(error.message); }
  finally { button.disabled = false; }
};

$('yt-multi-key').onclick = async () => {
  try {
    const { key, channels } = await serverRequest({ action: 'multi_key' });
    await navigator.clipboard.writeText(key);
    say('Copied multi-channel private upload key covering ' + channels.length + (channels.length === 1 ? ' channel.' : ' channels.'));
  } catch (e) { say('Could not copy key: ' + e.message); }
};

$('yt-key').onclick = async () => {
  const target = activeAccounts().find(a => a.saved) || savedAccount;
  if (!target) return say('Select a saved channel first.');
  try {
    const { key } = await serverRequest({ action: 'key', channelId: target.channel.id });
    await navigator.clipboard.writeText(key);
    say('Copied private upload key for ' + target.channel.title + '. Keep it secret.');
  } catch (e) { say('Could not copy key. ' + e.message); }
};

$('yt-forget').onclick = async () => {
  const target = savedAccount || activeAccounts().find(a => a.saved);
  if (!target) return;
  const ok = await confirmAction({
    title: 'Disconnect saved channel?',
    body: 'Revoke access for ' + target.channel.title + ' and invalidate its automation keys? Other connected channels remain active.',
    okLabel: 'Disconnect'
  });
  if (!ok) return;
  try {
    await serverRequest({ action: 'disconnect', channelId: target.channel.id });
    accounts.delete(target.channel.id);
    selectedChannelIds.delete(target.channel.id);
    savedAccount = Array.from(accounts.values()).find(a => a.saved && !a.sessionMissing) || null;
    credentials = savedAccount || activeAccounts()[0] || null;
    if (!savedAccount) {
      try { localStorage.removeItem(savedChannelKey); } catch {}
    }
    showAccount();
    say('Disconnected ' + target.channel.title + '.');
  } catch (e) { say(e.message); }
};

function route() {
  const [page, params] = location.hash.split('?');
  $('youtube').hidden = page !== '#youtube';
  if (!hostedClient) {
    $('yt-persistent').hidden = false;
    $('yt-save-channel').hidden = true;
    $('yt-owner').hidden = true;
    $('yt-server-state').textContent = 'Connect using "Add temporary channel" below with your Google OAuth client ID (one-time server save is pinned to html-to-mp4-pi.vercel.app).';
  }
  if (hostedClient && !connectionRestore && (!$('youtube').hidden || automaticPermission())) {
    connectionRestore = $('youtube').hidden ? refreshSavedChannel() : restoreChannel();
  }
  if ($('youtube').hidden) return;
  if (hostedClient || value('client')) loadGoogle().catch(() => {});
  const metadata = new URLSearchParams(params).get('metadata');
  if (!metadata) return;
  try {
    if (metadata.length > 12000) throw Error();
    applyMeta(parseMetadata(metadata));
    say('Review the MCP-supplied metadata before uploading.');
    history.replaceState(null, '', '#youtube');
  } catch { say('This metadata link is invalid. Import the metadata file instead.'); }
}
window.addEventListener('hashchange', route);
route();
