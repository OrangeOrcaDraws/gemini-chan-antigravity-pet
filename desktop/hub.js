import { actionLabel, t } from '../sidecars/gemini_chan/i18n.mjs';

const api = window.hub;
const $ = id => document.getElementById(id);

let state = { conversations: [], pendingApprovals: [], runningCount: 0, waitingCount: 0, language: 'en' };
let activeTab = 'conversations';
let selectedConversationId = null;
let lastFocusRequestId = 0;
let toastTimer;
let closeTimer;
let countdownTimer;

const label = (key, values) => t(state.language, key, values);

function formatRelative(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 10) return label('Just now');
  if (diff < 60) return label('{count}s ago', { count: diff });
  const mins = Math.floor(diff / 60);
  if (mins < 60) return label('{count}m ago', { count: mins });
  return label('{count}h ago', { count: Math.floor(mins / 60) });
}

function showToast(text, isError = false) {
  const toast = $('hub-toast');
  clearTimeout(toastTimer);
  if (!text) {
    toast.hidden = true;
    return;
  }
  toast.textContent = text;
  toast.dataset.error = String(isError);
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2600);
}

function switchTab(next) {
  activeTab = next;
  $('tab-conversations').setAttribute('aria-selected', String(next === 'conversations'));
  $('tab-new-chat').setAttribute('aria-selected', String(next === 'new-chat'));
  $('panel-conversations').hidden = next !== 'conversations';
  $('panel-new-chat').hidden = next !== 'new-chat';
}

function renderApprovals() {
  const approvals = state.pendingApprovals || [];
  $('approvals-section').hidden = approvals.length === 0;
  $('approvals-title').textContent = label('Approval Required');
  const list = $('approvals-list');
  list.replaceChildren(...approvals.map(item => {
    const card = document.createElement('div');
    card.className = 'approval-item';

    const meta = document.createElement('div');
    meta.className = 'approval-meta';
    const left = document.createElement('span');
    left.className = 'approval-tool';
    left.textContent = item.workspace ? `${item.tool} · ${item.workspace}` : item.tool;
    const right = document.createElement('span');
    right.className = 'approval-countdown';
    right.dataset.expiresAt = String(item.expiresAt || '');
    const secs = Math.max(0, Math.ceil(((item.expiresAt || Date.now()) - Date.now()) / 1000));
    right.textContent = `${secs}s`;
    meta.append(left, right);

    const summary = document.createElement('div');
    summary.className = 'approval-summary';
    summary.textContent = item.summary || item.tool;

    const buttons = document.createElement('div');
    buttons.className = 'approval-buttons';
    const specs = [
      ['approve', 'btn-approve', label('Approve'), label('Approved')],
      ['ask', 'btn-ask', label('Ask in App'), label('Deferred to Antigravity')],
      ['deny', 'btn-deny', label('Deny'), label('Denied')]
    ];
    for (const [decision, className, btnText, doneText] of specs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = className;
      btn.textContent = btnText;
      btn.addEventListener('click', async () => {
        for (const button of buttons.querySelectorAll('button')) button.disabled = true;
        const result = await api.decideApproval({ id: item.id, decision });
        if (result?.ok) showToast(doneText);
        else showToast(label('Failed to send'), true);
      });
      buttons.append(btn);
    }

    card.append(meta, summary, buttons);
    return card;
  }));
}

function renderConversations() {
  const listData = state.conversations || [];
  if (selectedConversationId && !listData.some(item => item.id === selectedConversationId)) {
    selectedConversationId = null;
  }
  if (!selectedConversationId) {
    selectedConversationId = listData.find(item => item.isForeground && item.id)?.id
      ?? listData.find(item => item.id)?.id ?? null;
  }

  $('conversations-empty').hidden = listData.length > 0;
  $('conversations-empty').textContent = label('No active conversations');

  const cards = listData.map(item => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'conv-card';
    card.dataset.status = item.status || 'idle';
    card.setAttribute('aria-pressed', String(Boolean(item.id && item.id === selectedConversationId)));

    const top = document.createElement('div');
    top.className = 'conv-top';
    const statusWrap = document.createElement('div');
    statusWrap.className = 'conv-status-wrap';
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    const title = document.createElement('span');
    title.className = 'conv-title';
    title.textContent = item.title || item.workspace || item.id || 'Session';
    statusWrap.append(dot, title);

    const time = document.createElement('span');
    time.className = 'conv-time';
    time.textContent = formatRelative(item.updatedAt);
    top.append(statusWrap, time);

    const meta = document.createElement('div');
    meta.className = 'conv-meta';
    const statusText = item.status === 'waiting_approval' ? label('Waiting Approval')
      : item.status === 'running' ? label('Running')
      : item.status === 'error' ? label('Error') : label('Idle');
    const chips = [statusText];
    if (item.phase && item.status === 'running') chips.push(actionLabel(state.language, { id: item.phase, label: item.phase }));
    if (item.tool && item.status === 'running') chips.push(item.tool);
    if (item.workspace) chips.push(item.workspace);
    for (const chipText of chips) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = chipText;
      meta.append(chip);
    }

    card.append(top, meta);
    const snippetText = item.lastAssistant || item.toolSummary || item.lastPrompt;
    if (snippetText) {
      const snippet = document.createElement('div');
      snippet.className = 'conv-snippet';
      snippet.textContent = snippetText;
      card.append(snippet);
    }

    card.addEventListener('click', () => {
      if (item.id) {
        selectedConversationId = item.id;
        renderConversations();
      }
    });
    return card;
  });

  $('conversations-list').replaceChildren(...cards);

  const selected = listData.find(item => item.id && item.id === selectedConversationId);
  const replyForm = $('reply-form');
  replyForm.hidden = !selected;
  if (selected) {
    $('reply-target').textContent = selected.workspace
      ? `${selected.title} · ${selected.workspace}`
      : selected.title;
  }

  const defaultConv = selected ?? listData.find(item => item.cwd) ?? listData[0];
  $('new-chat-workspace').textContent = defaultConv?.workspace
    ? label('Workspace: {name}', { name: defaultConv.workspace })
    : label('Default workspace');
}

function render(next) {
  if (!next) return;
  state = { ...state, ...next };
  document.documentElement.lang = state.language || 'en';
  $('tab-conversations').textContent = label('Conversations');
  $('tab-new-chat').textContent = label('New Chat');
  $('hub-refresh').title = label('Refresh');
  $('hub-refresh').setAttribute('aria-label', label('Refresh'));
  $('hub-close').title = label('Close');
  $('hub-close').setAttribute('aria-label', label('Close'));
  $('reply-input').placeholder = label('Quick reply…');
  $('reply-send').textContent = label('Send');
  $('new-chat-input').placeholder = label('Start a new conversation…');
  $('new-chat-send').textContent = label('Send');

  const badge = $('hub-badge');
  if (state.waitingCount > 0) {
    badge.hidden = false;
    badge.textContent = label('{count} approval', { count: state.waitingCount });
  } else if (state.runningCount > 0) {
    badge.hidden = false;
    badge.textContent = label('{count} live', { count: state.runningCount });
  } else {
    badge.hidden = true;
  }

  renderApprovals();
  renderConversations();

  if (next.focusRequestId && next.focusRequestId !== lastFocusRequestId) {
    lastFocusRequestId = next.focusRequestId;
    clearTimeout(closeTimer);
    if (next.focusConversationId) {
      selectedConversationId = next.focusConversationId;
      renderConversations();
    }
    const tab = next.focusTab === 'new-chat' ? 'new-chat' : 'conversations';
    switchTab(tab);
    const targetInput = tab === 'new-chat' ? $('new-chat-input') : $('reply-input');
    if (targetInput && !targetInput.closest('[hidden]')) {
      api.focus();
      requestAnimationFrame(() => targetInput.focus());
    }
  }
}

function updateCountdowns() {
  for (const el of document.querySelectorAll('.approval-countdown')) {
    const expiresAt = Number(el.dataset.expiresAt);
    if (Number.isFinite(expiresAt)) {
      el.textContent = `${Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))}s`;
    }
  }
}

$('tab-conversations').addEventListener('click', () => switchTab('conversations'));
$('tab-new-chat').addEventListener('click', () => switchTab('new-chat'));
$('hub-close').addEventListener('click', () => api.close());
$('hub-refresh').addEventListener('click', async () => {
  const next = await api.refresh();
  if (next) render(next);
});

for (const input of [$('reply-input'), $('new-chat-input')]) {
  input.addEventListener('mousedown', () => api.focus());
  input.addEventListener('focus', () => api.focus());
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      input.form?.requestSubmit();
    }
  });
}

$('reply-form').addEventListener('submit', async event => {
  event.preventDefault();
  const prompt = $('reply-input').value.trim();
  const selected = (state.conversations || []).find(item => item.id === selectedConversationId);
  if (!prompt || !selected?.id) return;
  const button = $('reply-send');
  button.disabled = true;
  try {
    const result = await api.reply({ conversationId: selected.id, prompt, cwd: selected.cwd });
    if (result?.ok) {
      $('reply-input').value = '';
      showToast(label('Sent'));
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => api.close(), 320);
    } else {
      showToast(result?.error || label('Failed to send'), true);
    }
  } finally {
    button.disabled = false;
  }
});

$('new-chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  const prompt = $('new-chat-input').value.trim();
  if (!prompt) return;
  const selected = (state.conversations || []).find(item => item.id === selectedConversationId)
    ?? (state.conversations || []).find(item => item.cwd);
  const button = $('new-chat-send');
  button.disabled = true;
  try {
    const result = await api.newChat({ prompt, cwd: selected?.cwd });
    if (result?.ok) {
      $('new-chat-input').value = '';
      showToast(label('Sent'));
      switchTab('conversations');
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => api.close(), 320);
    } else {
      showToast(result?.error || label('Failed to send'), true);
    }
  } finally {
    button.disabled = false;
  }
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') api.close();
});

async function init() {
  api.onUpdate(render);
  render(await api.init());
  countdownTimer = setInterval(updateCountdowns, 500);
}

window.addEventListener('unload', () => clearInterval(countdownTimer));
void init();
