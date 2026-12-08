import { actionLabel, t } from '../sidecars/gemini_chan/i18n.mjs';

const api = window.stack;
const root = document.getElementById('stack-root');
const deck = document.getElementById('stack-deck');
const summaryBtn = document.getElementById('stack-summary');
const summaryText = document.getElementById('summary-text');
const newBtn = document.getElementById('stack-new');
const closeBtn = document.getElementById('stack-close');

let state = { conversations: [], pendingApprovals: [], runningCount: 0, waitingCount: 0, language: 'en' };
let lastHeight = 0;
let countdownTimer;

const label = (key, values) => t(state.language, key, values);

function syncHeight() {
  const height = Math.ceil(root.getBoundingClientRect().height);
  if (height > 0 && height !== lastHeight) {
    lastHeight = height;
    api.resize(height);
  }
}

function selectDeckCards(data) {
  const all = data.conversations || [];
  const urgent = all.filter(item => item.status === 'waiting_approval' || item.status === 'running');
  const picked = (urgent.length ? urgent : all).slice(0, 3);
  // Render back-to-front so the highest-priority card sits at the bottom closest to the pet's head.
  return [...picked].reverse();
}

function cardSnippet(item) {
  if (item.lastAssistant) return item.lastAssistant;
  if (item.toolSummary && item.status === 'running') return item.toolSummary;
  if (item.lastPrompt && item.lastPrompt !== item.title) return item.lastPrompt;
  if (item.toolSummary) return item.toolSummary;
  return item.workspace ? label('Workspace: {name}', { name: item.workspace }) : label('Quick reply…');
}

function renderDeck() {
  const cards = selectDeckCards(state);
  if (!cards.length) {
    const emptyCard = document.createElement('div');
    emptyCard.className = 'stack-card';
    emptyCard.dataset.status = 'idle';
    const emptyText = document.createElement('div');
    emptyText.className = 'card-empty';
    emptyText.textContent = label('No active conversations');
    emptyCard.append(emptyText);
    emptyCard.addEventListener('click', () => api.openNewChat());
    deck.replaceChildren(emptyCard);
    return;
  }

  const total = cards.length;
  const nodes = cards.map((item, index) => {
    const depth = total - 1 - index;
    const card = document.createElement('div');
    card.className = 'stack-card';
    card.dataset.status = item.status || 'idle';
    card.dataset.depth = String(depth);
    card.style.zIndex = String(index + 1);

    const head = document.createElement('div');
    head.className = 'card-head';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'card-title-wrap';
    const dot = document.createElement('span');
    dot.className = 'card-dot';
    const title = document.createElement('span');
    title.className = 'card-title';
    title.textContent = item.title || item.workspace || (item.id ? item.id.slice(0, 8) : 'Chat');
    titleWrap.append(dot, title);

    const badge = document.createElement('span');
    badge.className = 'card-badge';
    if (item.status === 'waiting_approval') badge.textContent = label('Waiting Approval');
    else if (item.status === 'running') {
      badge.textContent = item.tool || actionLabel(state.language, { id: item.phase, label: item.phase || 'thinking' });
    } else if (item.status === 'error') badge.textContent = label('Error');
    else badge.textContent = item.workspace || label('Idle');

    head.append(titleWrap, badge);

    const body = document.createElement('div');
    body.className = 'card-body';
    body.textContent = cardSnippet(item);

    card.append(head, body);

    if (item.toolSummary && item.lastAssistant && item.status === 'running') {
      const toolLine = document.createElement('div');
      toolLine.className = 'card-tool';
      toolLine.textContent = item.tool ? `${item.tool}: ${item.toolSummary}` : item.toolSummary;
      card.append(toolLine);
    }

    if (item.pendingApproval) {
      const appr = item.pendingApproval;
      const box = document.createElement('div');
      box.className = 'card-approval';

      const line = document.createElement('div');
      line.className = 'approval-line';
      const cmd = document.createElement('span');
      cmd.className = 'approval-cmd';
      cmd.textContent = `${appr.tool}: ${appr.summary || appr.tool}`;
      const timer = document.createElement('span');
      timer.className = 'approval-timer';
      timer.dataset.expiresAt = String(appr.expiresAt || '');
      timer.textContent = `${Math.max(0, Math.ceil(((appr.expiresAt || Date.now()) - Date.now()) / 1000))}s`;
      line.append(cmd, timer);

      const actions = document.createElement('div');
      actions.className = 'approval-actions';
      for (const [decision, cls, text] of [
        ['approve', 'appr-approve', label('Approve')],
        ['ask', 'appr-ask', label('Ask in App')],
        ['deny', 'appr-deny', label('Deny')]
      ]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `appr-btn ${cls}`;
        btn.textContent = text;
        btn.addEventListener('click', async event => {
          event.stopPropagation();
          for (const sibling of actions.querySelectorAll('button')) sibling.disabled = true;
          await api.decideApproval({ id: appr.id, decision });
        });
        actions.append(btn);
      }

      box.append(line, actions);
      card.append(box);
    }

    card.addEventListener('click', () => {
      if (item.id) api.openConversation(item.id);
      else api.openHub();
    });
    return card;
  });

  deck.replaceChildren(...nodes);
}

function render(next) {
  if (!next) return;
  state = { ...state, ...next };
  document.documentElement.lang = state.language || 'en';
  const waiting = Number(state.waitingCount) || 0;
  const running = Number(state.runningCount) || 0;
  summaryBtn.dataset.alert = String(waiting > 0);
  summaryBtn.dataset.running = String(running > 0);
  if (waiting > 0) summaryText.textContent = label('{count} approval', { count: waiting });
  else if (running > 0) summaryText.textContent = label('{count} live', { count: running });
  else summaryText.textContent = label('Conversations');

  newBtn.textContent = '+ ' + label('New Chat');
  closeBtn.title = label('Close');
  closeBtn.setAttribute('aria-label', label('Close'));

  renderDeck();
  requestAnimationFrame(syncHeight);
}

deck.addEventListener('mouseenter', () => {
  deck.classList.add('is-expanded');
  requestAnimationFrame(syncHeight);
});
deck.addEventListener('mouseleave', () => {
  deck.classList.remove('is-expanded');
  requestAnimationFrame(syncHeight);
});

summaryBtn.addEventListener('click', () => api.openHub());
newBtn.addEventListener('click', () => api.openNewChat());
closeBtn.addEventListener('click', () => api.collapse());

const observer = new ResizeObserver(() => syncHeight());
observer.observe(root);

async function init() {
  api.onUpdate(render);
  render(await api.init());
  countdownTimer = setInterval(() => {
    for (const el of document.querySelectorAll('.approval-timer')) {
      const expiresAt = Number(el.dataset.expiresAt);
      if (Number.isFinite(expiresAt)) {
        el.textContent = `${Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))}s`;
      }
    }
  }, 500);
}

window.addEventListener('unload', () => clearInterval(countdownTimer));
void init();
