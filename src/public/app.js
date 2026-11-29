const $ = (selector) => document.querySelector(selector);
const range = $('#range');
const type = $('#eventType');
const behaviourCategory = $('#behaviourCategory');
const behaviourSearch = $('#behaviourSearch');

let memoryViewMode = 'brain';
let selectedBrainLobeId = 'experiences';

// Navigation
document.querySelectorAll('nav a').forEach((link) => {
  link.addEventListener('click', (e) => {
    e.preventDefault();
    document.querySelectorAll('nav a').forEach((l) => l.classList.remove('active'));
    link.classList.add('active');

    const targetId = link.getAttribute('href');
    document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
    $(targetId).classList.add('active');

    if (targetId === '#behaviour') loadBehaviours().catch(() => {});
    else if (targetId === '#memory') {
      loadBrainMap().catch(() => {});
      loadMemoryTree({ preserveQuery: true }).catch(() => {});
    } else if (targetId === '#predictions') loadPredictions().catch(() => {});
  });
});

function setMemorySubView(mode) {
  memoryViewMode = mode;
  const isBrain = mode === 'brain';
  $('#viewBrainBtn')?.classList.toggle('active', isBrain);
  $('#viewTreeBtn')?.classList.toggle('active', !isBrain);
  if ($('#brainSubView')) $('#brainSubView').style.display = isBrain ? 'block' : 'none';
  if ($('#treeSubView')) $('#treeSubView').style.display = isBrain ? 'none' : 'block';
}

$('#viewBrainBtn')?.addEventListener('click', () => {
  setMemorySubView('brain');
  loadBrainMap().catch(() => {});
});
$('#viewTreeBtn')?.addEventListener('click', () => {
  setMemorySubView('tree');
  loadMemoryTree({ preserveQuery: true }).catch(() => {});
});

function dateRange() {
  if (range.value === 'all') return {};
  const from = new Date();
  if (range.value === 'today') from.setHours(0, 0, 0, 0);
  else from.setDate(from.getDate() - 7);
  return { from: from.toISOString() };
}

function query(values) {
  const params = new URLSearchParams(Object.entries(values).filter(([, value]) => value));
  return params.toString() ? `?${params}` : '';
}

function duration(value) {
  const seconds = Math.round(Number(value || 0) / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function displayTime(value) {
  if (!value) return '—';
  const raw = String(value).trim();
  const iso = raw.includes('T')
    ? (raw.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`)
    : `${raw.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function cleanApp(name = '') {
  const s = String(name || '').trim();
  if (!s) return '—';
  const lower = s.toLowerCase();
  if (lower === 'com.microsoft.vscode' || lower === 'code-oss' || lower === 'code.exe') return 'vscode';
  if (lower === 'org.mozilla.firefox') return 'firefox';
  if (/^(com|org|net|io|dev)\.[a-z0-9_-]+\./i.test(s)) return s.split('.').pop().toLowerCase();
  return lower.replace(/\.exe$/i, '');
}

function escape(value = '') {
  const node = document.createElement('span');
  node.textContent = String(value);
  return node.innerHTML;
}

function detail(event) {
  if (event.type.startsWith('file_')) return event.data?.path || 'File system event';
  if (event.type === 'clipboard_changed') return `${event.data?.kind || 'clipboard'} · ${event.data?.length || 0} characters`;
  if (event.type.startsWith('idle_')) return `Idle for ${duration(event.data?.idleMs)}`;
  if (event.type === 'network_activity') return `${event.data?.connections?.length || 0} external connections`;
  if (event.type === 'input_batch') return `${Array.isArray(event.data) ? event.data.length : 0} input events`;
  return event.windowTitle || 'No window title';
}

async function load() {
  const filters = { ...dateRange(), type: type.value, limit: 100 };
  try {
    const [health, dashboard, events] = await Promise.all([
      fetch('/api/health').then((r) => r.json()),
      fetch(`/api/dashboard${query(dateRange())}`).then((r) => r.json()),
      fetch(`/api/events${query(filters)}`).then((r) => r.json()),
    ]);
    const aiLabel = health.tracker.geminiConfigured ? 'Gemini Ready' : 'Local Heuristic';
    $('#status').textContent = health.tracker.running ? `Recording (${aiLabel})` : 'Tracker stopped';
    const totalEvents = dashboard.counts.reduce((sum, row) => sum + Number(row.count), 0);

    $('#metrics').innerHTML = `
      <div class="metric-card glass-card"><span>Tracked Apps</span><strong>${dashboard.apps.length}</strong></div>
      <div class="metric-card glass-card"><span>Events</span><strong>${totalEvents}</strong></div>
      <div class="metric-card glass-card"><span>AI Engine</span><strong>${aiLabel}</strong></div>
    `;

    const max = Math.max(...dashboard.apps.map((app) => Number(app.durationMs)), 1);
    $('#apps').innerHTML = dashboard.apps.length
      ? dashboard.apps.map((app) => `<div class="bar-line"><span title="${escape(cleanApp(app.appName))}">${escape(cleanApp(app.appName))}</span><div class="track"><div class="fill" style="width:${Math.max(3, Number(app.durationMs) / max * 100)}%"></div></div><span class="duration">${duration(app.durationMs)}</span></div>`).join('')
      : '<p class="empty" style="color:var(--text-muted)">No completed sessions yet.</p>';

    $('#events').innerHTML = events.events.length
      ? events.events.map((event) => `<tr><td>${displayTime(event.occurredAt)}</td><td><span class="type">${escape(event.type)}</span></td><td>${escape(cleanApp(event.appName))}</td><td class="detail" title="${escape(detail(event))}">${escape(detail(event))}</td></tr>`).join('')
      : '<tr><td colspan="4">No matching events.</td></tr>';

    await Promise.allSettled([
      loadBehaviours(),
      loadMemoryTree({ preserveQuery: true }),
      loadBrainMap(),
      loadPredictions(),
    ]);
  } catch (e) {
    $('#status').textContent = `Error: ${e.message}`;
  }
}

function renderBrainLobeDetail(lobe) {
  const detailEl = $('#brainLobeDetail');
  if (!detailEl || !lobe) return;
  detailEl.style.display = 'block';
  const itemsHtml = lobe.items?.length
    ? lobe.items.map((item) => `
      <div class="brain-detail-item">
        <div class="brain-detail-top">
          <strong>${escape(item.title)}</strong>
          <span class="behaviour-time">${item.timestamp ? displayTime(item.timestamp) : ''}</span>
        </div>
        <div class="brain-detail-meta">${escape(item.meta || '')}</div>
        ${item.detail ? `<p class="brain-detail-desc">${escape(item.detail)}</p>` : ''}
      </div>
    `).join('')
    : '<p style="color:var(--text-muted)">No items stored in this region yet.</p>';

  detailEl.innerHTML = `
    <div class="header-split">
      <div>
        <h2>${escape(lobe.heading)} (${lobe.count})</h2>
        <p class="subtitle">${escape(lobe.subtitle)}</p>
      </div>
      <span class="type">${escape(lobe.hemisphere)} cortex</span>
    </div>
    <div class="brain-detail-list">${itemsHtml}</div>
  `;
}

async function loadBrainMap() {
  const container = $('#brainMapContainer');
  if (!container) return;
  const data = await fetch('/api/brain').then((r) => r.json());
  const lobes = data.lobes || [];
  const leftLobes = lobes.filter((l) => l.hemisphere === 'left');
  const rightLobes = lobes.filter((l) => l.hemisphere === 'right');
  const center = data.centerNode || { title: 'CEREBRO Personal Digital Twin', subtitle: '' };

  const renderLobeCard = (lobe) => {
    const activeClass = lobe.id === selectedBrainLobeId ? 'lobe-active' : '';
    const previewItems = (lobe.items || []).slice(0, 3).map((it) => `<li>${escape(it.title)}</li>`).join('');
    return `
      <div class="glass-card brain-lobe-card ${activeClass}" data-lobe-id="${escape(lobe.id)}">
        <div class="lobe-header">
          <h3>${escape(lobe.heading)}</h3>
          <span class="score-pill">${lobe.count}</span>
        </div>
        <div class="lobe-sub">${escape(lobe.subtitle)}</div>
        <ul class="lobe-preview-list">
          ${previewItems || '<li style="color:var(--text-muted)">Empty — record or consolidate activity</li>'}
        </ul>
      </div>
    `;
  };

  container.innerHTML = `
    <div class="brain-cortex-grid">
      <div class="brain-hemisphere brain-left">
        <div class="hemisphere-label">Left Hemisphere · Cognitive Memory</div>
        ${leftLobes.map(renderLobeCard).join('')}
      </div>

      <div class="brain-core-column">
        <div class="brain-svg-shell">
          <svg viewBox="0 0 260 320" class="brain-silhouette-svg" aria-hidden="true">
            <defs>
              <linearGradient id="brainGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.85" />
                <stop offset="100%" stop-color="#8b5cf6" stop-opacity="0.85" />
              </linearGradient>
            </defs>
            <path d="M126 36 C78 30, 34 66, 32 118 C18 148, 24 198, 56 226 C64 260, 96 276, 126 266 Z" fill="rgba(59,130,246,0.08)" stroke="url(#brainGrad)" stroke-width="2.5"/>
            <path d="M134 36 C182 30, 226 66, 228 118 C242 148, 236 198, 204 226 C196 260, 164 276, 134 266 Z" fill="rgba(139,92,246,0.08)" stroke="url(#brainGrad)" stroke-width="2.5"/>
            <path d="M55 96 Q88 76, 114 102 M48 152 Q84 136, 114 162 M68 206 Q96 190, 116 212" fill="none" stroke="rgba(96,165,250,0.45)" stroke-width="2" stroke-linecap="round"/>
            <path d="M205 96 Q172 76, 146 102 M212 152 Q176 136, 146 162 M192 206 Q164 190, 144 212" fill="none" stroke="rgba(196,181,253,0.45)" stroke-width="2" stroke-linecap="round"/>
            <line x1="36" y1="84" x2="0" y2="70" stroke="#3b82f6" stroke-width="2" stroke-dasharray="4 3"/>
            <line x1="26" y1="158" x2="0" y2="158" stroke="#6366f1" stroke-width="2" stroke-dasharray="4 3"/>
            <line x1="52" y1="228" x2="0" y2="244" stroke="#8b5cf6" stroke-width="2" stroke-dasharray="4 3"/>
            <line x1="224" y1="84" x2="260" y2="70" stroke="#8b5cf6" stroke-width="2" stroke-dasharray="4 3"/>
            <line x1="234" y1="158" x2="260" y2="158" stroke="#6366f1" stroke-width="2" stroke-dasharray="4 3"/>
            <line x1="208" y1="228" x2="260" y2="244" stroke="#3b82f6" stroke-width="2" stroke-dasharray="4 3"/>
            <circle cx="130" cy="152" r="24" fill="rgba(15,17,21,0.9)" stroke="url(#brainGrad)" stroke-width="3"/>
            <circle cx="130" cy="152" r="10" fill="#60a5fa"/>
          </svg>
          <div class="brain-core-caption glass-card">
            <strong>${escape(center.title)}</strong>
            <span>${escape(center.subtitle)}</span>
          </div>
        </div>
      </div>

      <div class="brain-hemisphere brain-right">
        <div class="hemisphere-label">Right Hemisphere · Live Activity &amp; Prediction</div>
        ${rightLobes.map(renderLobeCard).join('')}
      </div>
    </div>
  `;

  container.querySelectorAll('.brain-lobe-card').forEach((card) => {
    card.addEventListener('click', () => {
      selectedBrainLobeId = card.getAttribute('data-lobe-id');
      container.querySelectorAll('.brain-lobe-card').forEach((c) => c.classList.remove('lobe-active'));
      card.classList.add('lobe-active');
      const lobe = lobes.find((l) => l.id === selectedBrainLobeId);
      renderBrainLobeDetail(lobe);
    });
  });

  const activeLobe = lobes.find((l) => l.id === selectedBrainLobeId) || lobes[0];
  if (activeLobe) renderBrainLobeDetail(activeLobe);
}

function renderMemoryTree(data, modeLabel = null) {
  const statsEl = $('#memoryPipelineStats');
  const treeEl = $('#memoryTreeContainer');
  const patternsEl = $('#memoryPatterns');
  const prefsEl = $('#memoryPreferences');
  if (!treeEl) return;

  const stats = data.stats || {};
  const stages = [
    { step: '1', name: 'Activity Extraction', count: stats.extractedActivities ?? 0 },
    { step: '2', name: 'Pattern Detection', count: stats.patterns ?? 0 },
    { step: '3', name: 'Preference Extraction', count: stats.preferences ?? 0 },
    { step: '4', name: 'Experience Memory', count: stats.experiences ?? 0 },
    { step: '5', name: 'Relationship Mapping', count: stats.relationships ?? 0 },
    { step: '6', name: 'Memory Retrieval', count: (data.branches || []).length },
  ];

  statsEl.innerHTML = stages.map((s, idx) => `
    <div class="pipeline-stage">
      <span class="stage-step">${s.step}</span>
      <div class="stage-info">
        <span class="stage-name">${s.name}</span>
        <strong>${s.count}</strong>
      </div>
    </div>
    ${idx < stages.length - 1 ? '<span class="pipeline-arrow">→</span>' : ''}
  `).join('');

  const branches = data.branches || [];
  const rootTitle = modeLabel
    || (data.query ? `Retrieved Memories for "${data.query}"` : 'CEREBRO Long-Term Memory Trunk');
  const rootSubtitle = data.situation
    ? `Active Context: ${cleanApp(data.situation.appName)}${data.situation.windowTitle ? ` — ${data.situation.windowTitle}` : ''}`
    : `${branches.length} task memory branch${branches.length === 1 ? '' : 'es'} · ${stats.relationships ?? 0} cross-timeline links`;

  if (!branches.length) {
    treeEl.innerHTML = `
      <div class="tree-root glass-card">
        <div class="trunk-node-dot"></div>
        <div>
          <h3>${escape(rootTitle)}</h3>
          <p>${escape(rootSubtitle)}</p>
        </div>
      </div>
      <div class="glass-card" style="color:var(--text-muted); margin-top:16px;">
        No task memory branches matched yet. Click <strong>Consolidate Memories</strong> to extract experiences from your behavioural log.
      </div>
    `;
  } else {
    const branchHtml = branches.map((branch, index) => {
      const scorePct = Math.round(Math.min(1, Math.max(0.1, branch.relevanceScore ?? branch.importanceScore ?? 0.5)) * 100);
      const connectedHtml = (branch.connectedExperiences || []).map((conn) => `
        <div class="sub-branch-item" data-jump-query="${escape(conn.taskTitle)}">
          <svg class="sub-branch-curve" viewBox="0 0 36 32" preserveAspectRatio="none" aria-hidden="true">
            <path d="M 4 0 C 4 20, 14 22, 34 22" fill="none" stroke="currentColor" stroke-width="2" />
          </svg>
          <div class="sub-branch-card">
            <div class="sub-branch-top">
              <span class="rel-badge">${escape(conn.relationType.replace(/_/g, ' '))}</span>
              <span class="sub-branch-time">${displayTime(conn.occurredAt)}</span>
            </div>
            <div class="sub-branch-title">${escape(conn.taskTitle)}</div>
            <div class="sub-branch-reason">${escape(conn.reason)}</div>
          </div>
        </div>
      `).join('');

      const leavesHtml = [
        ...(branch.linkedPatterns || []).map((p) => `<span class="leaf-pill pattern-leaf">Pattern: ${escape(p.title)}</span>`),
        ...(branch.linkedPreferences || []).map((p) => `<span class="leaf-pill pref-leaf">Pref: ${escape(p.statement)}</span>`),
        ...(branch.topics || []).slice(0, 4).map((t) => `<span class="tag-pill">#${escape(t)}</span>`),
      ].join('');

      return `
        <div class="tree-branch-row" style="animation-delay:${Math.min(index * 45, 300)}ms">
          <div class="branch-connector" aria-hidden="true">
            <div class="branch-joint"></div>
            <svg class="branch-svg" viewBox="0 0 64 56" preserveAspectRatio="none">
              <path d="M 0 28 C 28 28, 30 28, 64 28" fill="none" stroke="url(#cerebroBranchGrad)" stroke-width="2.5" />
            </svg>
          </div>
          <article class="glass-card branch-card">
            <div class="branch-card-header">
              <div class="behaviour-badges">
                <span class="type">${escape(branch.category.replace(/_/g, ' '))}</span>
                <span class="status-pill status-${escape(branch.status)}">${escape(branch.status.replace(/_/g, ' '))}</span>
                <span class="source-badge">${escape(cleanApp(branch.primaryApp || 'Desktop'))}</span>
              </div>
              <div class="branch-metrics">
                <span class="behaviour-time">${displayTime(branch.occurredAt)} · ${duration(branch.durationMs)}</span>
                <span class="score-pill" title="Relevance / Importance">${scorePct}% match</span>
              </div>
            </div>

            <h3 class="branch-title">${escape(branch.taskTitle)}</h3>

            <div class="twig-grid">
              <div class="twig-box">
                <span class="twig-label">Context</span>
                <p>${escape(branch.contextSummary)}</p>
              </div>
              <div class="twig-box">
                <span class="twig-label">Approach</span>
                <p>${escape(branch.approach)}</p>
              </div>
              <div class="twig-box">
                <span class="twig-label">Outcome</span>
                <p>${escape(branch.outcome)}</p>
              </div>
            </div>

            ${connectedHtml ? `
              <div class="sub-branches-wrap">
                <div class="sub-branches-label">Connected Timeline Branches (${branch.connectedExperiences.length})</div>
                ${connectedHtml}
              </div>
            ` : ''}

            ${leavesHtml ? `<div class="behaviour-tags">${leavesHtml}</div>` : ''}
          </article>
        </div>
      `;
    }).join('');

    treeEl.innerHTML = `
      <svg width="0" height="0" style="position:absolute" aria-hidden="true">
        <defs>
          <linearGradient id="cerebroBranchGrad" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#3b82f6" />
            <stop offset="100%" stop-color="#8b5cf6" />
          </linearGradient>
        </defs>
      </svg>
      <div class="tree-root glass-card">
        <div class="trunk-node-dot"></div>
        <div>
          <h3>${escape(rootTitle)}</h3>
          <p>${escape(rootSubtitle)}</p>
        </div>
      </div>
      <div class="tree-trunk-spine">
        ${branchHtml}
      </div>
    `;

    treeEl.querySelectorAll('.sub-branch-item[data-jump-query]').forEach((el) => {
      el.addEventListener('click', () => {
        const q = el.getAttribute('data-jump-query') || '';
        if ($('#memoryQuery')) $('#memoryQuery').value = q;
        loadMemoryTree({ queryText: q });
      });
    });
  }

  const patterns = data.patterns || [];
  patternsEl.innerHTML = patterns.length
    ? patterns.map((p) => `
      <div class="memory-side-item">
        <div class="memory-side-top">
          <span class="type">${escape(p.patternType.replace(/_/g, ' '))}</span>
          <span class="behaviour-time">${p.frequencyCount}x · ${Math.round((p.confidence || 0.5) * 100)}% conf</span>
        </div>
        <strong>${escape(p.title)}</strong>
        <p>${escape(p.description)}</p>
      </div>
    `).join('')
    : '<p style="color:var(--text-muted)">No recurring patterns detected yet.</p>';

  const prefs = data.preferences || [];
  prefsEl.innerHTML = prefs.length
    ? prefs.map((pref) => {
      const pct = Math.round((pref.confidence || 0.5) * 100);
      return `
        <div class="memory-side-item">
          <div class="memory-side-top">
            <span class="focus-badge">${escape(pref.dimension.replace(/_/g, ' '))}</span>
            <span class="behaviour-time">${pref.evidenceCount} signals · ${pct}%</span>
          </div>
          <strong>${escape(pref.statement)}</strong>
          <div class="track" style="margin-top:8px;"><div class="fill" style="width:${pct}%"></div></div>
        </div>
      `;
    }).join('')
    : '<p style="color:var(--text-muted)">No preferences learned yet.</p>';
}

async function loadMemoryTree({ queryText = null, preserveQuery = false } = {}) {
  if (!$('#memoryTreeContainer')) return;
  const q = preserveQuery ? ($('#memoryQuery')?.value?.trim() || '') : (queryText ?? $('#memoryQuery')?.value?.trim() ?? '');
  const data = await fetch(`/api/memory/tree${query({ q, limit: 20 })}`).then((r) => r.json());
  renderMemoryTree(data);
}

async function loadBehaviours() {
  if (!$('#behaviourList')) return;
  const params = {
    ...dateRange(),
    category: behaviourCategory?.value || '',
    q: behaviourSearch?.value?.trim() || '',
    limit: 50,
  };
  const [listData, summaryData] = await Promise.all([
    fetch(`/api/behaviours${query(params)}`).then((r) => r.json()),
    fetch(`/api/behaviours/summary${query(dateRange())}`).then((r) => r.json()),
  ]);

  const topCategory = summaryData.byCategory?.[0]?.category || '—';
  $('#behaviourMetrics').innerHTML = `
    <div class="metric-card glass-card"><span>Behaviour Episodes</span><strong>${summaryData.totalEntries || 0}</strong></div>
    <div class="metric-card glass-card"><span>Top Category</span><strong>${escape(topCategory.replace(/_/g, ' '))}</strong></div>
    <div class="metric-card glass-card"><span>Analyzed Time</span><strong>${duration(summaryData.totalDurationMs)}</strong></div>
  `;

  const items = listData.behaviours || [];
  if (!items.length) {
    $('#behaviourList').innerHTML = '<div class="glass-card" style="color:var(--text-muted)">No behavioural logs recorded yet for this range. Click "Analyze Now" to analyze recent activity.</div>';
    return;
  }

  $('#behaviourList').innerHTML = items.map((item) => {
    const tagsHtml = (item.tags || []).map((tag) => `<span class="tag-pill">#${escape(tag)}</span>`).join('');
    const appsText = (item.appsUsed || []).map(cleanApp).join(', ') || cleanApp(item.primaryApp || 'Desktop');
    return `
      <article class="glass-card behaviour-card">
        <div class="behaviour-header">
          <div class="behaviour-badges">
            <span class="type">${escape(item.category.replace(/_/g, ' '))}</span>
            <span class="focus-badge">${escape((item.focusLevel || 'active').replace(/_/g, ' '))}</span>
            <span class="source-badge">${escape(item.analysisSource)}</span>
          </div>
          <span class="behaviour-time">${displayTime(item.startedAt)} — ${displayTime(item.endedAt)} (${duration(item.durationMs)})</span>
        </div>
        <h3 class="behaviour-title">${escape(item.activitySummary)}</h3>
        <p class="behaviour-desc">${escape(item.detailedDescription)}</p>
        <div class="behaviour-meta">
          <span><strong>Intent:</strong> ${escape(item.intentOrTask || '—')}</span>
          <span><strong>Apps:</strong> ${escape(appsText)}</span>
        </div>
        ${tagsHtml ? `<div class="behaviour-tags">${tagsHtml}</div>` : ''}
      </article>
    `;
  }).join('');
}

async function loadPredictions() {
  if (!$('#predictionList')) return;
  const outcome = $('#predictionOutcomeFilter')?.value || '';
  const data = await fetch(`/api/predictions${query({ outcome, limit: 50 })}`).then((r) => r.json());
  const stats = data.stats || {};
  const avgPct = stats.avgAccuracy != null ? `${Math.round(stats.avgAccuracy * 100)}%` : '—';

  $('#predictionMetrics').innerHTML = `
    <div class="metric-card glass-card"><span>Predictions (${stats.pendingCount || 0} pending)</span><strong>${stats.totalPredictions || 0}</strong></div>
    <div class="metric-card glass-card"><span>Avg Accuracy</span><strong>${avgPct}</strong></div>
    <div class="metric-card glass-card"><span>Labelled ML Rows</span><strong>${stats.datasetCount || 0}</strong></div>
  `;

  const items = data.predictions || [];
  if (!items.length) {
    $('#predictionList').innerHTML = '<div class="glass-card" style="color:var(--text-muted)">No behavioural predictions recorded yet. Switch applications or click <strong>Predict Current Window</strong>.</div>';
    return;
  }

  $('#predictionList').innerHTML = items.map((p) => {
    const confPct = Math.round((p.confidence || 0.5) * 100);
    const accPct = p.accuracyScore != null ? `${Math.round(p.accuracyScore * 100)}%` : 'Pending';
    const nextActionsHtml = (p.predictedNextActions || []).map((a) => `<li>${escape(a)}</li>`).join('');
    const memCount = (p.retrievedMemoryIds?.experienceIds || []).length;
    const patCount = (p.retrievedMemoryIds?.patternIds || []).length;
    const outcomeClass = `outcome-${p.outcomeLabel || 'pending'}`;

    return `
      <article class="glass-card prediction-card" data-pred-id="${p.id}">
        <div class="behaviour-header">
          <div class="behaviour-badges">
            <span class="type">${escape(cleanApp(p.triggerApp))}${p.previousApp ? ` ← ${escape(cleanApp(p.previousApp))}` : ''}</span>
            <span class="outcome-badge ${outcomeClass}">${escape((p.outcomeLabel || 'pending').replace(/_/g, ' '))} (${accPct})</span>
            <span class="source-badge">${escape(p.llmModel || 'heuristic')} · ${confPct}% conf</span>
          </div>
          <span class="behaviour-time">${displayTime(p.predictedAt)} · ${escape(p.timeOfDay)}</span>
        </div>

        <div class="prediction-trigger-title">${escape(p.triggerWindowTitle || 'No window title')} · <em>${memCount} memories, ${patCount} patterns used</em></div>
        <h3 class="branch-title">${escape(p.predictedObjective)}</h3>

        <div class="prediction-compare-grid">
          <div class="twig-box">
            <span class="twig-label">Predicted Next Actions (${escape(p.predictedCategory)})</span>
            <ul class="pred-action-list">${nextActionsHtml || '<li>None</li>'}</ul>
            ${p.reasoning ? `<p class="pred-reasoning">${escape(p.reasoning)}</p>` : ''}
          </div>
          <div class="twig-box">
            <span class="twig-label">Actual Subsequent Behaviour</span>
            ${p.outcomeLabel === 'pending'
              ? `<p style="color:var(--text-muted)">Observing subsequent behaviour (window: ${Math.round((p.evaluationWindowMs || 60000) / 1000)}s)...</p>`
              : `<p>${escape(p.actualSummary || 'No subsequent summary')}</p>
                 <p class="pred-meta-line"><strong>Actual Apps:</strong> ${escape((p.actualApps || []).map(cleanApp).join(', ') || '—')} · <strong>Category:</strong> ${escape(p.actualCategory || '—')}</p>
                 ${p.predictionError ? `<p class="pred-error-note"><strong>Error (${escape(p.errorType)}):</strong> ${escape(p.predictionError)}</p>` : ''}`
            }
          </div>
        </div>

        <div class="feedback-bar">
          <span class="feedback-label">Feedback:</span>
          <button class="glass-btn fb-btn ${p.userFeedbackRating === 1 ? 'fb-active-good' : ''}" data-fb-rating="1" data-fb-label="correct">Accurate</button>
          <button class="glass-btn fb-btn ${p.userFeedbackRating === 0 ? 'fb-active-mid' : ''}" data-fb-rating="0" data-fb-label="partial">Partial</button>
          <button class="glass-btn fb-btn ${p.userFeedbackRating === -1 ? 'fb-active-bad' : ''}" data-fb-rating="-1" data-fb-label="incorrect">Inaccurate</button>
          <input type="text" class="glass-select fb-note-input" placeholder="Optional note (what were you actually doing?)" value="${escape(p.userFeedbackNote || '')}">
          <button class="glass-btn fb-save-note">Save Note</button>
        </div>
      </article>
    `;
  }).join('');

  $('#predictionList').querySelectorAll('.prediction-card').forEach((card) => {
    const id = card.getAttribute('data-pred-id');
    const noteInput = card.querySelector('.fb-note-input');
    const sendFeedback = async (rating, label) => {
      await fetch(`/api/predictions/${id}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rating, label, note: noteInput?.value?.trim() || null }),
      });
      await loadPredictions();
    };
    card.querySelectorAll('.fb-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        sendFeedback(Number(btn.getAttribute('data-fb-rating')), btn.getAttribute('data-fb-label'));
      });
    });
    card.querySelector('.fb-save-note')?.addEventListener('click', () => {
      const activeBtn = card.querySelector('.fb-btn.fb-active-good, .fb-btn.fb-active-mid, .fb-btn.fb-active-bad');
      const rating = activeBtn ? Number(activeBtn.getAttribute('data-fb-rating')) : 0;
      const label = activeBtn ? activeBtn.getAttribute('data-fb-label') : 'note';
      sendFeedback(rating, label);
    });
  });
}

// Unified Ask CEREBRO + Exact Personal Recall chat
const chatForm = $('#chat-form');
const chatInput = $('#chat-input');
const chatMessages = $('#chat-messages');

function addMessage(text, isUser = false, meta = null) {
  const msg = document.createElement('div');
  msg.className = `message ${isUser ? 'user' : 'system'}`;
  msg.innerHTML = `
    <div class="avatar">
      ${isUser
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>'
      }
    </div>
    <div class="text"></div>
  `;
  const textEl = msg.querySelector('.text');
  if (!isUser) {
    const safeHtml = escape(text)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\\n|\n/g, '<br>');
    textEl.innerHTML = safeHtml;
    if (meta?.records?.length) {
      const srcWrap = document.createElement('details');
      srcWrap.className = 'chat-sources';
      srcWrap.innerHTML = `
        <summary>Exact sources (${meta.records.length})</summary>
        <div class="chat-sources-list">
          ${meta.records.map((r) => `<div><span class="type">${escape(r.source)}</span> · ${escape(r.summary)}${r.timestamp ? ` (${displayTime(r.timestamp)})` : ''}</div>`).join('')}
        </div>
      `;
      textEl.appendChild(srcWrap);
    }
  } else {
    textEl.innerText = text;
  }

  chatMessages.appendChild(msg);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

async function sendChatQuery(queryText) {
  const q = String(queryText || '').trim();
  if (!q) return;

  addMessage(q, true);
  if (chatInput) chatInput.value = '';

  const loadingId = `loading-${Date.now()}`;
  const loadingMsg = document.createElement('div');
  loadingMsg.id = loadingId;
  loadingMsg.className = 'message system';
  loadingMsg.innerHTML = `
    <div class="avatar"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg></div>
    <div class="text" style="color:var(--text-muted)">Thinking...</div>
  `;
  chatMessages.appendChild(loadingMsg);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  try {
    const res = await fetch('/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q }),
    });
    const data = await res.json();
    document.getElementById(loadingId)?.remove();
    addMessage(data.answer || data.error || 'Something went wrong.', false, data);
  } catch {
    document.getElementById(loadingId)?.remove();
    addMessage('Error connecting to CEREBRO core.');
  }
}

chatForm?.addEventListener('submit', (e) => {
  e.preventDefault();
  sendChatQuery(chatInput?.value);
});

document.querySelectorAll('.recall-chip[data-chat-q]').forEach((chip) => {
  chip.addEventListener('click', () => {
    const q = chip.getAttribute('data-chat-q') || '';
    sendChatQuery(q);
  });
});

$('#refresh')?.addEventListener('click', load);
range?.addEventListener('change', load);
type?.addEventListener('change', load);
behaviourCategory?.addEventListener('change', loadBehaviours);
behaviourSearch?.addEventListener('input', loadBehaviours);
$('#analyzeNow')?.addEventListener('click', async () => {
  const btn = $('#analyzeNow');
  btn.disabled = true;
  btn.textContent = 'Analyzing...';
  try {
    await fetch('/api/behaviours/analyze', { method: 'POST' });
    await loadBehaviours();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Analyze Now';
  }
});
$('#retrieveMemoryBtn')?.addEventListener('click', () => {
  setMemorySubView('tree');
  loadMemoryTree();
});
$('#memoryQuery')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    setMemorySubView('tree');
    loadMemoryTree();
  }
});
$('#matchSituationBtn')?.addEventListener('click', async () => {
  const btn = $('#matchSituationBtn');
  btn.disabled = true;
  btn.textContent = 'Matching...';
  try {
    setMemorySubView('tree');
    const data = await fetch('/api/memory/situation').then((r) => r.json());
    renderMemoryTree(data, 'Memories Matching Current Situation');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Match Current Situation';
  }
});
$('#consolidateBtn')?.addEventListener('click', async () => {
  const btn = $('#consolidateBtn');
  btn.disabled = true;
  btn.textContent = 'Consolidating...';
  try {
    await fetch('/api/memory/consolidate', { method: 'POST' });
    await Promise.allSettled([loadBehaviours(), loadBrainMap(), loadMemoryTree({ preserveQuery: true })]);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Consolidate Memories';
  }
});
$('#predictionOutcomeFilter')?.addEventListener('change', loadPredictions);
$('#predictNowBtn')?.addEventListener('click', async () => {
  const btn = $('#predictNowBtn');
  btn.disabled = true;
  btn.textContent = 'Predicting...';
  try {
    await fetch('/api/predictions/predict-now', { method: 'POST' });
    await loadPredictions();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Predict Current Window';
  }
});
$('#evaluatePendingBtn')?.addEventListener('click', async () => {
  const btn = $('#evaluatePendingBtn');
  btn.disabled = true;
  btn.textContent = 'Evaluating...';
  try {
    await fetch('/api/predictions/evaluate', { method: 'POST' });
    await loadPredictions();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Evaluate Pending';
  }
});

load();
setInterval(load, 15_000);
