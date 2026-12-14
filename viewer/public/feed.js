(function () {
  'use strict';

  /* ── State ──────────────────────────────────────────────────── */
  let allJobs = [];
  let currentPage = 1;
  let totalJobs = 0;
  let pageSize = 50;
  let debounceTimer = null;
  let fetchJobsController = null;
  let pendingScrollKey = null;
  let logoDevPublishableKey = null;
  let hasLogoDevBrandSearch = false;
  let matcherEnabled = false;
  const activeRuns = new Map();         // runId -> { job, mode, startedAt, notifId }
  const activeAnalysisJobs = new Map(); // jobKey -> label (spinner state)
  let autoAnalyzerNotifId = null;
  let autoAnalyzerLastJobKey = null;
  let autoAnalyzerLastActive = false;
  let autoAnalyzerToastSig = null;

  const LOGO_BRAND_CACHE_MAX = 2000;
  const logoDevBrandDomains = new Map();
  const logoDevBrandLookupsInFlight = new Set();
  function logoBrandGet(key) {
    if (!logoDevBrandDomains.has(key)) return undefined;
    const val = logoDevBrandDomains.get(key);
    logoDevBrandDomains.delete(key);
    logoDevBrandDomains.set(key, val);
    return val;
  }
  function logoBrandSet(key, val) {
    if (logoDevBrandDomains.has(key)) logoDevBrandDomains.delete(key);
    else if (logoDevBrandDomains.size >= LOGO_BRAND_CACHE_MAX)
      logoDevBrandDomains.delete(logoDevBrandDomains.keys().next().value);
    logoDevBrandDomains.set(key, val);
  }

  const HIDDEN_KEY        = 'job-viewer:hidden';
  const HIDDEN_CHANGES_KEY = 'job-viewer:hidden-changes';
  const VISITED_KEY       = 'job-viewer:visited';
  const FAV_COMPANIES_KEY = 'job-viewer:favorite-companies';

  let hiddenJobs        = loadSet(HIDDEN_KEY);
  let visitedJobs       = loadSet(VISITED_KEY);
  let favoriteCompanies = loadFaveMap();

  let profileLocation = null; // filled by fetchConfig
  let panelJobData = null;
  let notifSeq     = 0;

  /* ── Storage helpers ─────────────────────────────────────────── */
  function loadSet(key) {
    try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')); }
    catch { return new Set(); }
  }
  function saveSet(key, set) {
    localStorage.setItem(key, JSON.stringify([...set]));
  }
  function loadFaveMap() {
    const map = new Map();
    try {
      const raw = JSON.parse(localStorage.getItem(FAV_COMPANIES_KEY) || '[]');
      if (!Array.isArray(raw)) return map;
      for (const item of raw) {
        const label = String(item || '').trim().replace(/\s+/g, ' ');
        const key = normCompany(label);
        if (!key || map.has(key)) continue;
        map.set(key, label);
      }
    } catch {}
    return map;
  }
  function saveFaveMap() {
    localStorage.setItem(FAV_COMPANIES_KEY, JSON.stringify([...favoriteCompanies.values()]));
  }

  /* ── Company helpers ─────────────────────────────────────────── */
  function normCompany(v) { return String(v || '').trim().replace(/\s+/g, ' ').toLowerCase(); }
  function companyName(job) {
    if (job.provider === 'workday') return job.source_key.split('/')[0];
    return job.source_key;
  }
  function isFav(company) { return favoriteCompanies.has(normCompany(company)); }
  function toggleFav(company) {
    const k = normCompany(company);
    if (favoriteCompanies.has(k)) { favoriteCompanies.delete(k); return false; }
    favoriteCompanies.set(k, String(company).trim().replace(/\s+/g, ' '));
    saveFaveMap();
    return true;
  }
  function addFav(company) {
    const label = String(company || '').trim().replace(/\s+/g, ' ');
    const k = normCompany(label);
    if (!k || favoriteCompanies.has(k)) return false;
    favoriteCompanies.set(k, label);
    saveFaveMap();
    return true;
  }
  function removeFav(key) { favoriteCompanies.delete(key); saveFaveMap(); }

  /* ── Logo helpers ────────────────────────────────────────────── */
  function hasLogo() { return typeof logoDevPublishableKey === 'string' && logoDevPublishableKey.length > 0; }
  function logoUrl(company) {
    if (!hasLogo()) return null;
    const cached = logoBrandGet(normCompany(company));
    if (cached) return `https://img.logo.dev/${encodeURIComponent(cached)}?token=${encodeURIComponent(logoDevPublishableKey)}&size=32&format=png&fallback=404`;
    const name = encodeURIComponent(String(company || '').trim());
    return `https://img.logo.dev/name/${name}?token=${encodeURIComponent(logoDevPublishableKey)}&size=32&format=png&fallback=404`;
  }
  function companyWebsite(company) {
    const d = logoBrandGet(normCompany(company));
    return d ? `https://${d}` : null;
  }
  function ensureBrand(company) {
    if (!hasLogoDevBrandSearch) return;
    const k = normCompany(company);
    if (!k || logoDevBrandDomains.has(k) || logoDevBrandLookupsInFlight.has(k)) return;
    logoDevBrandLookupsInFlight.add(k);
    fetch(`/api/logo-dev/brand?company=${encodeURIComponent(company)}`)
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        const d = typeof data?.domain === 'string' && data.domain.trim() ? data.domain.trim() : null;
        logoBrandSet(k, d);
      })
      .catch(() => logoBrandSet(k, null))
      .finally(() => { logoDevBrandLookupsInFlight.delete(k); renderCurrentView(); });
  }

  /* ── Key / visited ───────────────────────────────────────────── */
  function jobKey(job) { return `${job.provider}|${job.source_key}|${job.job_id}`; }
  function markVisited(key) {
    visitedJobs.delete(key); visitedJobs.add(key);
    saveSet(VISITED_KEY, new Set([...visitedJobs].slice(-500)));
  }

  // The server holds the list. Changes wait in the browser until it confirms them: key -> hidden or not.
  // A browser that never sent any starts with all it has hidden so far.
  function loadHiddenChanges() {
    const raw = localStorage.getItem(HIDDEN_CHANGES_KEY);
    if (raw === null) return new Map([...loadSet(HIDDEN_KEY)].map(key => [key, true]));
    try { return new Map(JSON.parse(raw)); } catch { return new Map(); }
  }
  function saveHiddenChanges(changes) {
    localStorage.setItem(HIDDEN_CHANGES_KEY, JSON.stringify([...changes]));
  }
  function setHidden(key, hidden) {
    const changes = loadHiddenChanges().set(key, hidden);
    saveHiddenChanges(changes);
    if (hidden) hiddenJobs.add(key); else hiddenJobs.delete(key);
    saveSet(HIDDEN_KEY, hiddenJobs);
    syncHiddenJobs();
  }

  let hiddenSync  = Promise.resolve();
  let hiddenRetry = null;
  function syncHiddenJobs() {
    hiddenSync = hiddenSync.then(sendHiddenChanges).catch(() => {
      clearTimeout(hiddenRetry);
      hiddenRetry = setTimeout(syncHiddenJobs, 30000);
    });
  }
  async function sendHiddenChanges() {
    const sent = loadHiddenChanges();
    const keys = hidden => [...sent].filter(([, value]) => value === hidden).map(([key]) => key);
    const res = await fetch('/api/hidden-jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: keys(true), remove: keys(false) })
    });
    if (!res.ok) throw new Error(`hidden jobs: HTTP ${res.status}`);
    const serverHidden = new Set((await res.json()).hidden);

    const changes = loadHiddenChanges(); // some may have come in meanwhile
    for (const [key, value] of sent) if (changes.get(key) === value) changes.delete(key);
    saveHiddenChanges(changes);
    for (const [key, value] of changes) { if (value) serverHidden.add(key); else serverHidden.delete(key); }
    const same = serverHidden.size === hiddenJobs.size && [...serverHidden].every(key => hiddenJobs.has(key));
    hiddenJobs = serverHidden;
    saveSet(HIDDEN_KEY, hiddenJobs);
    if (!same) renderCurrentView();
  }

  /* ── Age badge ───────────────────────────────────────────────── */
  function ageBadgeHtml(job) {
    const tip = [
      `Posted: ${job.posted_at || 'unknown'}`,
      `First seen: ${job.first_seen_at || 'unknown'}`,
      `Last seen online: ${job.last_seen_at || 'unknown'}`,
    ].join('\n');
    const time = Date.parse(job.posted_at || job.first_seen_at);
    if (Number.isNaN(time)) return `<span class="ats-pill" title="${esc(tip)}">unknown</span>`;
    const days = Math.floor((Date.now() - time) / 86400000);
    const age = days === 0 ? 'today' : `${days}d ago`;
    const label = `${job.posted_at ? 'Posted' : 'First seen'} ${age}`;
    const color = days <= 3 ? '#16a34a' : days <= 14 ? '#d97706' : '#b91c1c';
    return `<span class="ats-pill" style="color:${color};border-color:${color}22;background:${color}0d;" title="${esc(tip)}">${label}</span>`;
  }

  /* ── Work mode ───────────────────────────────────────────────── */
  function locationLabel(job, mode) {
    const [raw, ...others] = String(job.location || '').split(';').map(s => s.trim()).filter(Boolean);
    if (!raw) return '';
    const more = others.length ? ` +${others.length}` : '';
    // Split on comma or em/en-dash separators
    // The mode is shown next to the label: a part that only names it adds nothing
    const WORK_MODES = /^(remote|hybrid|on-?site|in.?office)$/i;
    const parts = raw.split(/,|\s[–—-]\s/).map(s => s.trim()).filter(p => p && !WORK_MODES.test(p));
    if (parts.length === 0) return '';
    if (mode === 'Remote') return parts[parts.length - 1] + more;
    if (parts.length === 1) return parts[0] + more;
    return `${parts[0]}, ${parts[parts.length - 1]}${more}`;
  }

  function workMode(job, analysis) {
    const rp = String(analysis?.role_summary?.remote_policy || '').toLowerCase();
    const loc = String(job.location || '').toLowerCase();
    // Some providers give the work mode apart from the place, in "office"; elsewhere it names real offices.
    const office = /^(remote|hybrid|on-?site)$/i.exec(String(job.office || '').trim())?.[0].toLowerCase() ?? '';
    for (const v of [`${rp} ${loc}`, office]) {
      if (v.includes('hybrid')) return 'Hybrid';
      if (v.includes('remote')) return 'Remote';
      if (v.includes('on-site') || v.includes('onsite') || v.includes('in office')) return 'On-site';
    }
    return 'Unknown';
  }
  function empType(v) {
    const r = String(v || '').trim().toLowerCase();
    if (!r) return 'Unknown';
    if (r.includes('full')) return 'Full-time';
    if (r.includes('part')) return 'Part-time';
    return r.replace(/\b\w/g, c => c.toUpperCase());
  }

  /* ── Logo frame HTML ─────────────────────────────────────────── */
  function logoFrameHtml(company) {
    const url = logoUrl(company);
    const initials = esc((String(company || '').trim().charAt(0) || '?').toUpperCase());
    if (url) {
      return `<span class="company-logo-frame" data-fallback="${initials}"><img src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer"></span>`;
    }
    return `<span class="company-logo-frame">${initials}</span>`;
  }

  /* ── Score pill HTML ─────────────────────────────────────────── */
  function scorePillHtml(score, jobKey_) {
    const tier = scoreTier(score);
    return `<span class="score-pill" data-tier="${tier}" data-jkey="${esc(jobKey_)}">${score.toFixed(1)}<span class="max">/5</span></span>`;
  }

  /* ── Footer HTML ─────────────────────────────────────────────── */
  // Pipeline metadata: color, label, CSS class, spark color class
  const PIPELINES = {
    'claude-ensemble': { color: '#4338ca', label: 'Analyze fit', btnClass: 'btn-analyze--claude-ens', spark: 'btn-spark--indigo', dur: '~5 min' },
  };

  function footerHtml(job) {
    const pipelines = job.pipelines || {};
    const btn = (mode, jsClass) => {
      const p = PIPELINES[mode];
      const tag = pipelines[mode] ? mode : pipelines.claude ? 'claude'
        : Object.keys(pipelines).sort((a, b) => pipelines[b].analyzed_at.localeCompare(pipelines[a].analyzed_at))[0];
      const score = Number((pipelines[tag]?.analysis ?? job.analysis)?.score_5 || 0);
      const scoreBadge = score > 0
        ? `<button class="btn-score-badge js-open-panel-pipeline" data-pipeline="${esc(tag || '')}" style="background:${p.color}" title="Open analysis">${score.toFixed(1)}<span class="btn-score-badge-max">/5</span></button>`
        : '';
      return `
      <div class="btn-analyze-wrap">
        <button class="btn btn-analyze ${p.btnClass} ${jsClass}${score > 0 ? ' ran' : ''}" title="${p.label} analysis · ${p.dur}">
          <span class="btn-spark ${p.spark}">✦</span> ${esc(p.label)}
        </button>
        ${scoreBadge}
      </div>`;
    };

    return `
      ${btn('claude-ensemble', 'js-analyze-claude-ens')}
      <button class="btn btn-ghost js-hide">Not interested</button>`;
  }

  function bindFooterEvents(footer, job) {
    footer.querySelectorAll('.js-open-panel-pipeline').forEach(el => {
      el.addEventListener('click', () => openPanel(job, el.dataset.pipeline));
    });
    footer.querySelector('.js-analyze-claude-ens')?.addEventListener('click', () => analyzeJob(job, null, 'claude-ensemble'));
    footer.querySelector('.js-hide')?.addEventListener('click',               () => hideJob(jobKey(job), job));
  }

  /* ── Recommendation label ────────────────────────────────────── */
  function recLabel(v) {
    const m = { apply_now:'Apply now', worth_applying:'Worth applying', only_if_strategic:'Only if strategic', do_not_apply:'Do not apply' };
    return m[v] || v || 'n/a';
  }

  /* ── esc ─────────────────────────────────────────────────────── */
  function esc(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  /* ── Card analysis block (TL;DR + tiny scorecard + pills) ──── */
  const CARD_SC_LABELS = {
    core_skills:           'Core',
    relevant_experience:   'Exp.',
    target_alignment:      'Target',
    seniority_fit:         'Senior.',
    workplace_fit:         'Culture',
    requirements_coverage: 'Req.',
  };
  function cardAnalHtml(anal) {
    const rs       = anal.role_summary || {};
    const tldr     = rs.tldr || '';
    const sc       = anal.scorecard || null;
    const pills    = [rs.domain, rs.seniority, rs.remote_policy].filter(Boolean);

    const tldrHtml = tldr
      ? `<p class="card-tldr">${esc(tldr)}</p>`
      : '';

    const scHtml = sc ? `
      <div class="card-sc">
        ${Object.entries(CARD_SC_LABELS).map(([key, label]) => {
          const dim = sc[key];
          if (!dim) return '';
          const s    = Number(dim.score || 0);
          const pct  = Math.round((s / 5) * 100);
          const tier = s >= 4 ? 'high' : s >= 3 ? 'mid' : 'low';
          const tip  = dim.reason ? esc(dim.reason) : '';
          return `<div class="card-sc-row" ${tip ? `title="${tip}"` : ''}>
            <span class="card-sc-label">${esc(label)}</span>
            <div class="sc-bar-wrap"><div class="sc-bar-fill" data-tier="${tier}" style="width:${pct}%"></div></div>
            <span class="sc-score mono" data-tier="${tier}">${s.toFixed(1)}</span>
          </div>`;
        }).join('')}
      </div>` : '';

    const pillsHtml = pills.length
      ? `<div class="card-pills">${pills.map(v => `<span class="panel-pill">${esc(v)}</span>`).join('')}</div>`
      : '';

    if (!tldrHtml && !scHtml && !pillsHtml) return '';
    const leftHtml  = (tldrHtml || pillsHtml) ? `<div class="card-col-left">${tldrHtml}${pillsHtml}</div>` : '';
    const rightHtml = scHtml ? `<div class="card-col-right">${scHtml}</div>` : '';
    return `<div class="job-content">${leftHtml}${rightHtml}</div>`;
  }

  /* ── Render jobs ─────────────────────────────────────────────── */
  function renderJobs(jobs) {
    const list = document.getElementById('jobs-list');
    list.innerHTML = '';
    for (const job of jobs) {
      const key     = jobKey(job);
      const comp    = companyName(job);
      const fav     = isFav(comp);
      const vis     = visitedJobs.has(key);
      const anal    = job.analysis || null;
      const score   = Number(anal?.score_5 || 0);
      const hasAnal = anal && score > 0;
      const mode    = workMode(job, anal);
      const type    = empType(job.employment_type);
      const website = companyWebsite(comp);
      ensureBrand(comp);

      const compLogoFrame = logoFrameHtml(comp);
      const compNameHtml = website
        ? `<a class="company-link" href="${esc(website)}" target="_blank" rel="noopener">${compLogoFrame}<span class="company-name">${esc(comp)}</span></a>`
        : `<span style="display:inline-flex;align-items:center;gap:10px;">${compLogoFrame}<span class="company-name">${esc(comp)}</span></span>`;
      const metaText = (value, max = 40) => {
        const text = String(value || '').trim();
        if (!text) return '';
        const short = text.length > max ? text.slice(0, max - 3) + '…' : text;
        return short === text ? `<span>${esc(text)}</span>` : `<span title="${esc(text)}">${esc(short)}</span>`;
      };
      const cleanCompensation = isRealCompensation(job.compensation) ? job.compensation : null;
      const salaryRange = extractSalaryRange(cleanCompensation);
      const jdMeta = [
        metaText(salaryRange || cleanCompensation, 34),
      ].filter(Boolean).join('<span class="dot"></span>');

      const card = document.createElement('article');
      card.className = `job-card${fav ? ' fav' : ''}`;
      card.dataset.key = key;

      card.innerHTML = `
        <button class="hide-btn js-hide" title="Not interested" aria-label="Hide">✕</button>
        <div class="job-main">
          <div class="job-top">
            <div class="job-title-wrap">
              ${job.job_url
                ? `<a class="job-title js-visit" href="${esc(job.job_url)}" target="_blank" rel="noopener">${esc(job.title ?? '—')}<span class="ext" aria-hidden="true">↗</span></a>${vis ? '<span class="visited-flag">Viewed</span>' : ''}`
                : `<span class="job-title">${esc(job.title ?? '—')}</span>`}
              ${(() => {
                const locLabel = locationLabel(job, mode);
                if (!locLabel && mode === 'Unknown') return '';
                let modeText;
                if (locLabel) {
                  modeText = `${mode} · ${locLabel}`;
                } else {
                  // No geo suffix — use remote_policy if it's richer than the bare mode word
                  const rp = String(anal?.role_summary?.remote_policy || '').trim();
                  const rpLower = rp.toLowerCase();
                  modeText = (rp && rpLower !== mode.toLowerCase() && !rpLower.match(/^(remote|hybrid|on-?site)$/i)) ? rp : mode;
                }
                return `<div class="job-loc-row">
                  <span class="mode-pill" data-mode="${esc(mode)}"><span class="swatch"></span>${esc(modeText)}</span>
                </div>`;
              })()}
              <div class="job-meta-row">
                ${jdMeta ? `${jdMeta}<span class="dot"></span>` : ''}
                <span class="ats-pill">${esc(job.provider || '—')}</span>
                <span class="dot"></span>
                ${ageBadgeHtml(job)}
              </div>
            </div>
          </div>

          ${hasAnal ? cardAnalHtml(anal) : ''}

          <div class="job-footer"></div>
        </div>

        <aside class="job-rail">
          <div class="company-row">
            ${compNameHtml}
            <button class="fav-btn js-fav ${fav ? 'active' : ''}" title="${fav ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${fav}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="${fav ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17.3 6.2 20.5l1.1-6.5L2.6 9.5l6.5-.9L12 2.7l2.9 5.9 6.5.9-4.7 4.5 1.1 6.5z"/></svg>
            </button>
          </div>
        </aside>
      `;

      /* footer */
      const footerEl = card.querySelector('.job-footer');
      footerEl.innerHTML = footerHtml(job);
      bindFooterEvents(footerEl, job);

      card.querySelector('.hide-btn').addEventListener('click', () => hideJob(key, job));

      /* events */
      card.querySelectorAll('.js-visit').forEach(el => {
        el.addEventListener('click', () => {
          markVisited(key);
          card.querySelector('.visited-flag') || el.insertAdjacentHTML('afterend', '<span class="visited-flag">Viewed</span>');
        });
      });
      card.querySelectorAll('.js-fav').forEach(el => {
        el.addEventListener('click', () => {
          toggleFav(comp);
          saveFaveMap();
          renderFavChips();
          renderCurrentView();
        });
      });
      card.querySelectorAll('.company-logo-frame img').forEach(img => {
        img.addEventListener('error', e => {
          const frame = e.target.closest('.company-logo-frame');
          if (frame) { frame.textContent = frame.dataset.fallback || '?'; }
        });
      });

      list.appendChild(card);
    }
    reapplySpinners();
  }

  /* ── Hide / undo ─────────────────────────────────────────────── */
  function hideJob(key, job) {
    setHidden(key, true);
    renderCurrentView();
    pushNotif('neutral', `Hidden "${job.title ?? ''}"`, null, () => { setHidden(key, false); renderCurrentView(); }, 5000);
  }

  /* ── Notification stack ──────────────────────────────────────── */
  // pushNotif(kind, title, body, onUndo, autoDismissMs, actions, options) -> notifId
  // kind: 'neutral' | 'success' | 'error'
  // actions: optional array of { label, className?, onClick?, autoDismiss?:boolean }
  function pushNotif(kind, title, body, onUndo, autoDismissMs, actions, options) {
    const id = ++notifSeq;
    const stack = document.getElementById('notif-stack');

    const el = document.createElement('div');
    el.className = `notif notif-${kind}`;
    el.dataset.nid = id;

    const textWrap = document.createElement('div');
    textWrap.className = 'notif-text';

    const titleEl = document.createElement('div');
    titleEl.className = 'notif-title';
    titleEl.textContent = title;
    textWrap.appendChild(titleEl);

    if (body) {
      const bodyEl = document.createElement('div');
      bodyEl.className = 'notif-body';
      bodyEl.textContent = body;
      textWrap.appendChild(bodyEl);
    }

    const actionsEl = document.createElement('div');
    actionsEl.className = 'notif-actions';

    if (onUndo) {
      const undoBtn = document.createElement('button');
      undoBtn.className = 'notif-undo';
      undoBtn.textContent = 'Undo';
      undoBtn.addEventListener('click', () => { dismissNotif(id); onUndo(); });
      actionsEl.appendChild(undoBtn);
    }

    if (!options?.hideClose) {
      const closeBtn = document.createElement('button');
      closeBtn.className = 'notif-close';
      closeBtn.innerHTML = '✕';
      closeBtn.addEventListener('click', () => dismissNotif(id));
      actionsEl.appendChild(closeBtn);
    }

    el.appendChild(textWrap);
    el.appendChild(actionsEl);
    stack.appendChild(el);

    // Trigger enter animation
    requestAnimationFrame(() => el.classList.add('notif-visible'));

    if (autoDismissMs) {
      setTimeout(() => dismissNotif(id), autoDismissMs);
    }

    // attach custom action buttons (6th arg)
    if (Array.isArray(actions) && actions.length) {
      const close = el.querySelector('.notif-close');
      for (const act of actions) {
        const b = document.createElement('button');
        b.className = act.className ? act.className : 'notif-action';
        b.textContent = act.label || 'Action';
        b.addEventListener('click', () => {
          try { if (typeof act.onClick === 'function') act.onClick(); } catch (e) { /* swallow */ }
          if (act.autoDismiss !== false) dismissNotif(id);
        });
        if (close) actionsEl.insertBefore(b, close);
        else actionsEl.appendChild(b);
      }
    }

    return id;
  }

  function dismissNotif(id) {
    const el = document.querySelector(`#notif-stack .notif[data-nid="${id}"]`);
    if (!el) return;
    el.classList.remove('notif-visible');
    el.classList.add('notif-exit');
    setTimeout(() => el.remove(), 300);
  }

  /* ── Analysis side panel ─────────────────────────────────────── */
  function scoreTier(s) { return s >= 4 ? 'high' : s >= 3 ? 'mid' : 'low'; }

  function renderPanelBody(job, activeTag) {
    const pipelines = job.pipelines || {};
    const pipelineTags = Object.keys(pipelines);

    // Resolve which tag to show: prefer given tag, else first available, else fall back to job.analysis
    let tag = activeTag;
    if (!tag || !pipelines[tag]) {
      tag = pipelineTags[0] || null;
    }

    const pipelineEntry = tag ? (pipelines[tag] || null) : null;
    const jdParseError = pipelineEntry?.jd_parse_error || null;
    const analysis = pipelineEntry?.analysis || (tag ? null : (job.analysis || null));
    if (!analysis) return;

    // Update stored active tag
    if (panelJobData) panelJobData.activeTag = tag;

    const score = Number(analysis.score_5 || 0);
    const tier  = scoreTier(score);
    const tierLabel = tier === 'high' ? 'Strong fit' : tier === 'mid' ? 'Partial fit' : 'Weak fit';
    const pct   = Math.round((score / 5) * 100);
    const pipeline = tag || analysis.pipeline || 'claude-ensemble';

    const blockerQuotes = analysis.blocker_quotes;
    function quoteHtml(quote) {
      if (!blockerQuotes) return '';
      return `<span class="ad-quote">${quote ? `“${esc(quote)}”` : 'No matching quote in the ad'}</span>`;
    }
    const evidence = blockerQuotes ? [...(analysis.evidence || [])] : [];
    for (const item of (blockerQuotes && analysis.requirement_match) || []) {
      const index = evidence.findIndex(e => e.requirement === item.requirement);
      if (index === -1) evidence.push(item);
      else if (!evidence[index].ad_quote && item.ad_quote) evidence[index] = item;
    }
    const evidenceHtml = evidence.length ? `
      <section class="panel-section">
        <div class="panel-section-label">Requirement evidence</div>
        <ul class="bullet-list">${evidence.map(item => `<li><span class="gap-content">
          ${esc(item.requirement)}${quoteHtml(item.ad_quote)}
          ${item.fit || item.strength || item.profile_evidence ? `<span class="gap-mitigation">${esc([item.fit || item.strength, item.profile_evidence].filter(Boolean).join(' · '))}</span>` : ''}
        </span></li>`).join('')}</ul>
      </section>` : '';
    const rawGaps = Array.isArray(analysis.gaps) ? (blockerQuotes ? analysis.gaps : analysis.gaps.slice(0, 4)) : [];
    const gaps = rawGaps.map(g => (typeof g === 'string' ? { gap: g, severity: null, mitigation: '' } : g));
    const blockers = Array.isArray(analysis.blockers) ? analysis.blockers : [];

    const SCORECARD_LABELS = {
      core_skills:           'Core skills',
      relevant_experience:   'Relevant exp.',
      target_alignment:      'Target align.',
      seniority_fit:         'Seniority fit',
      workplace_fit:         'Workplace fit',
      requirements_coverage: 'Req. coverage',
    };
    const scorecard = analysis.scorecard || null;

    const REC_TIER = {
      apply_now:        'high',
      worth_applying:   'mid',
      only_if_strategic:'low',
      do_not_apply:     'low',
    };
    const rec    = analysis.application_recommendation || null;
    const recTier = REC_TIER[rec] || 'mid';

    const toolMatch = Array.isArray(analysis.tool_match) ? analysis.tool_match : [];
    const standout  = analysis.standout_differentiator || analysis.remarques || null;

    // Pipeline tabs (only if multiple pipelines)
    const tabsHtml = pipelineTags.length > 1 ? `
      <div class="pipeline-tabs">
        ${pipelineTags.map(t => {
          const p = PIPELINES[t] || { color: '#6b7280', label: t };
          const isActive = t === tag;
          return `<button class="pipeline-tab${isActive ? ' active' : ''}" data-tab-pipeline="${esc(t)}" style="${isActive ? `border-color:${p.color};color:${p.color};background:${p.color}11;` : ''}">${esc(p.label || t)}</button>`;
        }).join('')}
      </div>` : '';

    const toolMatchHtml = toolMatch.length ? `
      <section class="panel-section">
        <div class="panel-section-label">Tool match</div>
        <div class="tool-chips">
          ${toolMatch.map(t => {
            const str = t.strength || 'partial';
            const imp = t.importance || '';
            const title = [t.profile_evidence, imp ? `importance: ${imp}` : ''].filter(Boolean).join(' · ');
            return `<span class="tool-chip" data-strength="${esc(str)}" title="${esc(title)}">${esc(t.tool || '?')}</span>`;
          }).join('')}
        </div>
      </section>` : '';

    const standoutHtml = standout ? `
      <section class="panel-section">
        <div class="panel-section-label">Standout</div>
        <blockquote class="standout-callout">${esc(standout)}</blockquote>
      </section>` : '';

    const scorecardHtml = scorecard ? `
      <section class="panel-section">
        <div class="panel-section-label">Scorecard</div>
        <div class="scorecard-rows">
          ${Object.entries(SCORECARD_LABELS).map(([key, label]) => {
            const dim = scorecard[key];
            if (!dim) return '';
            const s = Number(dim.score || 0);
            const pctDim = Math.round((s / 5) * 100);
            const dimTier = scoreTier(s);
            const reason = dim.reason ? esc(dim.reason) : '';
            return `<div class="sc-row" ${reason ? `title="${reason}"` : ''}>
              <span class="sc-label">${esc(label)}</span>
              <div class="sc-bar-wrap">
                <div class="sc-bar-fill" data-tier="${dimTier}" style="width:${pctDim}%"></div>
              </div>
              <span class="sc-score mono" data-tier="${dimTier}">${s.toFixed(1)}</span>
            </div>`;
          }).join('')}
        </div>
      </section>` : '';

    const allGapsEnhanced = [
      ...gaps.map(g => ({ text: g.gap, quote: g.ad_quote, severity: g.severity || null, mitigation: g.mitigation || '', blocker: false })),
      ...blockers.map(b => ({ text: typeof b === 'string' ? b : (b.gap || String(b)), quote: blockerQuotes && Object.hasOwn(blockerQuotes, b) && blockerQuotes[b], severity: 'blocker', mitigation: '', blocker: true })),
    ];
    const gapsEnhancedHtml = allGapsEnhanced.length ? `
      <section class="panel-section">
        <div class="panel-section-label">Gaps &amp; Blockers <span class="section-info" title="Dash color: red = blocker (hard stop), orange = medium gap, grey = minor gap. Italic text = suggested mitigation.">ⓘ</span></div>
        <ul class="bullet-list gap-list">
          ${allGapsEnhanced.map(g => {
            const sevAttr = g.severity ? ` data-severity="${esc(g.severity)}"` : '';
            const mit = g.mitigation ? `<span class="gap-mitigation">${esc(g.mitigation)}</span>` : '';
            return `<li${sevAttr}><span class="gap-content">${esc(g.text)}${quoteHtml(g.quote)}${mit}</span></li>`;
          }).join('')}
        </ul>
      </section>` : '';

    const jdWarningHtml = jdParseError ? `
      <div class="jd-parse-warning">
        <span class="jd-parse-warning-icon">⚠</span>
        <span>Job page could not be fetched — analysis ran on partial data.</span>
        <button class="btn btn-ghost btn-xs" id="panel-paste-jd">Paste JD</button>
      </div>` : '';

    document.getElementById('panel-body').innerHTML = `
      ${tabsHtml}
      ${jdWarningHtml}
      <section class="score-block">
        <div class="score-readout">
          <span class="score-num mono">${score.toFixed(1)}</span>
          <span class="score-max mono">/ 5.0</span>
          <span class="score-tag" data-tier="${esc(tier)}">${esc(tierLabel)}</span>
          ${rec ? `<span class="verdict-badge" data-tier="${esc(recTier)}">${esc(recLabel(rec))}</span>` : ''}
        </div>
        <div class="score-bar"><div class="score-bar-fill" data-tier="${esc(tier)}" style="width:${pct}%"></div></div>
      </section>
      <div class="panel-actions">
        <div class="panel-rerun-wrap">
          <button class="btn panel-reanalyze-btn panel-reanalyze--${esc(pipeline)}" id="panel-reanalyze" data-mode="${esc(pipeline)}">Re-run · ${esc(PIPELINES[pipeline]?.label || pipeline)}</button>
        </div>
        ${job.job_url ? `<a href="${esc(job.job_url)}" target="_blank" rel="noopener" class="btn btn-primary">Apply ↗</a>` : ''}
      </div>
      <div class="panel-col">
        ${analysis.role_summary?.tldr ? `
        <section class="panel-section">
          <div class="panel-section-label">Role TL;DR</div>
          <p style="font-size:13px;line-height:1.55;color:var(--ink-2);margin:0;">${esc(analysis.role_summary.tldr)}</p>
        </section>` : ''}
        ${scorecardHtml}
        ${evidenceHtml}
        ${toolMatchHtml}
        ${gapsEnhancedHtml}
        ${standoutHtml}
        <section class="panel-section panel-jd-section" id="panel-jd-section">
          <div class="panel-section-label panel-jd-toggle" id="panel-jd-toggle" style="cursor:pointer;user-select:none;">
            JD data <span id="panel-jd-caret" style="opacity:0.5;">▸</span>
          </div>
          <div id="panel-jd-body" style="display:none;"></div>
        </section>
        <section class="panel-section" id="panel-enrich-section">
          <div class="panel-section-label" id="panel-enrich-toggle" style="cursor:pointer;user-select:none;display:flex;align-items:center;gap:6px;">
            Company context <span id="panel-enrich-caret" style="opacity:0.5;">▸</span>
          </div>
          <div id="panel-enrich-body" style="display:none;"></div>
        </section>
      </div>
    `;

    document.getElementById('panel-footer').innerHTML = '';

    // Tab switching — use replaceWith to avoid accumulating listeners on re-render
    if (pipelineTags.length > 1) {
      const tabsContainer = document.getElementById('panel-body').querySelector('.pipeline-tabs');
      if (tabsContainer) {
        const newTabs = tabsContainer.cloneNode(true);
        newTabs.addEventListener('click', e => {
          const btn = e.target.closest('[data-tab-pipeline]');
          if (btn) renderPanelBody(job, btn.dataset.tabPipeline);
        });
        tabsContainer.replaceWith(newTabs);
      }
    }

    // Re-run main button uses same pipeline as the current analysis
    document.getElementById('panel-reanalyze')?.addEventListener('click', () => {
      closePanel();
      analyzeJob(job, null, pipeline);
    });

    // Paste JD button
    document.getElementById('panel-paste-jd')?.addEventListener('click', () => {
      openPasteJdModal(job, pipeline);
    });

    // JD data section — toggle + lazy load
    const jdToggle = document.getElementById('panel-jd-toggle');
    const jdBody   = document.getElementById('panel-jd-body');
    const jdCaret  = document.getElementById('panel-jd-caret');
    let jdLoaded = false;

    async function loadJdSection() {
      if (jdLoaded) return;
      jdLoaded = true;
      jdBody.innerHTML = '<div class="jd-loading" style="font-size:12px;padding:6px 0;opacity:0.6;">Loading…</div>';
      const params = new URLSearchParams({ provider: job.provider, source_key: job.source_key, job_id: job.job_id });
      try {
        const res  = await fetch(`/api/job-parsed?${params}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Request failed');
        jdBody.innerHTML = renderJdData(data);
      } catch (err) {
        const notYet = err.message?.includes('Run analysis first');
        jdBody.innerHTML = notYet
          ? `<div style="font-size:12px;opacity:0.5;padding:4px 0;">Available after first analysis run.</div>`
          : `<div class="jd-error" style="font-size:12px;">
              Could not load JD data.
              <button class="btn btn-ghost btn-xs jd-paste-analyze-btn" style="margin-left:6px;">Paste JD &amp; Analyze</button>
             </div>`;
        jdBody.querySelector('.jd-paste-analyze-btn')?.addEventListener('click', () => openPasteJdModal(job, 'claude-ensemble'));
      }
    }

    jdToggle?.addEventListener('click', () => {
      const open = jdBody.style.display !== 'none';
      jdBody.style.display = open ? 'none' : 'block';
      if (jdCaret) jdCaret.textContent = open ? '▸' : '▾';
      if (!open) loadJdSection();
    });

    // Company context section
    const enrichToggle = document.getElementById('panel-enrich-toggle');
    const enrichBody   = document.getElementById('panel-enrich-body');
    const enrichCaret  = document.getElementById('panel-enrich-caret');
    let enrichLoaded = false;

    function renderEnrichContent(context) {
      if (!context) {
        return `<div style="font-size:12px;opacity:0.5;padding:4px 0;">No company context found for this job.</div>`;
      }
      // Parse sections separated by double newline
      const sections = context.replace(/^## Company context\n\n?/, '').split(/\n\n+/);
      return sections.map(section => {
        const lines = section.trim().split('\n');
        const header = lines[0];
        const body   = lines.slice(1).join('\n').trim();
        // Detect source tag from header
        let tag = '';
        if (/glassdoor/i.test(header)) tag = '<span class="enrich-tag enrich-tag--glassdoor">Glassdoor</span>';
        else if (/levels\.fyi/i.test(header)) tag = '<span class="enrich-tag enrich-tag--levels">Levels.fyi</span>';
        else if (/job page/i.test(header)) tag = '<span class="enrich-tag enrich-tag--jd">Job page</span>';
        return `<div class="enrich-block">
          <div class="enrich-block-header">${tag}</div>
          <div class="enrich-block-body">${esc(body || lines[0])}</div>
        </div>`;
      }).join('');
    }

    async function loadEnrichSection(force = false) {
      if (enrichLoaded && !force) return;
      enrichLoaded = true;
      enrichBody.innerHTML = '<div style="font-size:12px;padding:6px 0;opacity:0.6;">Fetching…</div>';
      const params = new URLSearchParams({
        provider: job.provider,
        source_key: job.source_key,
        job_id: job.job_id,
        company_name: companyName(job),
      });
      if (force) params.set('force', '1');
      try {
        const res  = await fetch(`/api/enrich?${params}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Request failed');
        enrichBody.innerHTML = renderEnrichContent(data.context) +
          `<button class="btn btn-ghost btn-xs" id="panel-enrich-refresh" style="margin-top:8px;">↺ Refresh</button>`;
        document.getElementById('panel-enrich-refresh')?.addEventListener('click', () => loadEnrichSection(true));
      } catch (err) {
        enrichBody.innerHTML = `<div style="font-size:12px;color:var(--red);">Error: ${esc(err.message)}</div>`;
      }
    }

    enrichToggle?.addEventListener('click', () => {
      const open = enrichBody.style.display !== 'none';
      enrichBody.style.display = open ? 'none' : 'block';
      if (enrichCaret) enrichCaret.textContent = open ? '▸' : '▾';
      if (!open) loadEnrichSection();
    });
  }

  function openPanel(job, pipelineTagOrAnalysis) {
    // Accept either a pipeline tag string or legacy analysis object
    let tag = null;
    if (typeof pipelineTagOrAnalysis === 'string') {
      tag = pipelineTagOrAnalysis;
    } else if (pipelineTagOrAnalysis && typeof pipelineTagOrAnalysis === 'object') {
      // Legacy: received analysis object directly — infer tag from pipeline field
      tag = pipelineTagOrAnalysis.pipeline || null;
    }

    // Ensure there's something to show
    const pipelines = job.pipelines || {};
    const hasPipelines = Object.keys(pipelines).length > 0;
    const hasLegacyAnalysis = job.analysis && Number(job.analysis.score_5 || 0) > 0;
    if (!hasPipelines && !hasLegacyAnalysis) return;

    panelJobData = { job, activeTag: tag };

    const pComp = companyName(job);
    const pLogoUrl = logoUrl(pComp);
    const pLogoHtml = pLogoUrl
      ? `<span style="width:16px;height:16px;border-radius:4px;overflow:hidden;display:inline-flex;align-items:center;justify-content:center;background:#f4f4f4;border:1px solid #e3e3e3;flex-shrink:0;"><img src="${esc(pLogoUrl)}" alt="" width="16" height="16" style="object-fit:contain;display:block;" referrerpolicy="no-referrer"></span>`
      : `<span style="width:16px;height:16px;border-radius:4px;background:#f4f4f4;border:1px solid #e3e3e3;display:inline-flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;color:#5b5b5b;flex-shrink:0;">${esc((pComp.charAt(0) || '?').toUpperCase())}</span>`;

    const titleEl = document.getElementById('panel-title');
    if (job.job_url) {
      titleEl.innerHTML = `<a href="${esc(job.job_url)}" target="_blank" rel="noopener" style="color:inherit;text-decoration:underline;text-underline-offset:3px;">${esc(job.title ?? '—')} <span style="font-size:13px;opacity:0.5;">↗</span></a>`;
    } else {
      titleEl.textContent = job.title ?? '—';
    }
    document.getElementById('panel-company').innerHTML = `<span style="display:inline-flex;align-items:center;gap:6px;">${pLogoHtml}<span>${esc(pComp)} · ${esc(job.location || '—')}</span></span>`;

    // Role meta pills — sourced from the first available analysis's role_summary
    const firstAnalysis = (() => {
      const pls = job.pipelines || {};
      const firstTag = Object.keys(pls)[0];
      return firstTag ? (pls[firstTag]?.analysis || null) : (job.analysis || null);
    })();
    const rs = firstAnalysis?.role_summary || {};
    const pillValues = [rs.domain, rs.seniority, rs.remote_policy].filter(Boolean);
    const compLabel = formatCompensation(firstAnalysis?.compensation);
    const pillsHtml = [
      ...pillValues.map(v => `<span class="panel-pill">${esc(v)}</span>`),
      compLabel ? `<span class="panel-pill panel-pill--salary">💰 ${esc(compLabel)}</span>` : '',
    ].filter(Boolean).join('');
    document.getElementById('panel-pills').innerHTML = pillsHtml;

    renderPanelBody(job, tag);

    document.getElementById('panel-overlay').classList.add('open');
    document.getElementById('side-panel').classList.add('open');
  }

  function closePanel() {
    document.getElementById('panel-overlay').classList.remove('open');
    document.getElementById('side-panel').classList.remove('open');
  }

  /* ── Analyze ─────────────────────────────────────────────────── */
  const MODE_BTN_CLASS = {
    'claude-ensemble': 'js-analyze-claude-ens',
  };

  // activeAnalysisJobs is keyed by `jobKey|mode` to support concurrent pipelines per job
  function activeJobRunKey(job, mode) { return `${jobKey(job)}|${mode ?? 'claude-ensemble'}`; }
  function jobHasActiveRuns(job) {
    const prefix = jobKey(job) + '|';
    for (const k of activeAnalysisJobs.keys()) { if (k.startsWith(prefix)) return true; }
    return false;
  }

  function setMainBtnSpinner(job, label, mode, source = 'manual') {
    activeAnalysisJobs.set(activeJobRunKey(job, mode), { label, mode: mode ?? 'claude-ensemble', source });
    const card = document.querySelector(`.job-card[data-key="${CSS.escape(jobKey(job))}"]`);
    if (!card) return;
    card.querySelectorAll('.btn-analyze').forEach(b => { b.disabled = true; });
    const jsClass = MODE_BTN_CLASS[mode] || 'js-analyze-claude-ens';
    const activeBtn = card.querySelector(`.${jsClass}`);
    if (activeBtn) activeBtn.innerHTML = `<span class="btn-spinner"></span> ${label}`;
  }

  function restoreMainBtn(job, mode) {
    const jkey = jobKey(job);
    activeAnalysisJobs.delete(activeJobRunKey(job, mode));
    // Only re-render footer when no more active runs for this job
    const card = document.querySelector(`.job-card[data-key="${CSS.escape(jkey)}"]`);
    if (jobHasActiveRuns(job)) {
      // Still running other pipelines — just re-enable the button that just finished
      if (!card) return;
      const jsClass = MODE_BTN_CLASS[mode] || 'js-analyze-claude-ens';
      const btn = card.querySelector(`.${jsClass}`);
      if (btn) { btn.disabled = false; btn.innerHTML = `<span class="btn-spark ${PIPELINES[mode]?.spark || ''}">✦</span> ${PIPELINES[mode]?.label || mode}`; }
      return;
    }
    const footer = card?.querySelector('.job-footer');
    if (!footer) return;
    footer.innerHTML = footerHtml(job);
    bindFooterEvents(footer, job);
  }

  function reapplySpinners() {
    for (const [runKey, { label, mode }] of activeAnalysisJobs) {
      const jkey = runKey.split('|').slice(0, 3).join('|'); // provider|source_key|job_id
      const card = document.querySelector(`.job-card[data-key="${CSS.escape(jkey)}"]`);
      if (!card) continue;
      card.querySelectorAll('.btn-analyze').forEach(b => { b.disabled = true; });
      const jsClass = MODE_BTN_CLASS[mode] || 'js-analyze-claude-ens';
      const activeBtn = card.querySelector(`.${jsClass}`);
      if (activeBtn) activeBtn.innerHTML = `<span class="btn-spinner"></span> ${label}`;
    }
  }

  function modeLabel(mode) {
    return PIPELINES[mode]?.label || mode;
  }
  function modeDuration(mode) {
    return PIPELINES[mode]?.dur || '~25 sec';
  }

  let lastAutoAnalyzerPaused = null;

  function renderAutoAnalyzerToast(status) {
    const enabled = Boolean(status?.enabled);
    const paused = Boolean(status?.paused);
    const current = status?.current;

    // Update drawer toggle button
    const aaBtn = document.getElementById('qi-autoanalyze-btn');
    if (aaBtn) {
      if (enabled) {
        aaBtn.style.display = '';
        aaBtn.textContent = paused ? '▶ Auto-analyze' : '⏸ Auto-analyze';
        aaBtn.className = `qi-autoanalyze-btn${paused ? ' qi-aa-paused' : ' qi-aa-running'}`;
        aaBtn.title = paused ? 'Resume auto-analyze' : 'Pause auto-analyze';
        if (status.blocked_reason) {
          aaBtn.textContent = '⚠ Auto-analyze blocked';
          aaBtn.title = `Scoring unavailable: ${status.blocked_reason}`;
        }
        if (lastAutoAnalyzerPaused !== paused) {
          aaBtn.onclick = async () => {
            try { await fetch('/api/auto-analyzer', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paused: !paused }) }); } catch {}
            updateAutoAnalyzerStatus();
          };
          lastAutoAnalyzerPaused = paused;
        }
      } else {
        aaBtn.style.display = 'none';
      }
    }

    // Dismiss old bottom-left toast if it exists (replaced by drawer button)
    if (autoAnalyzerNotifId) { dismissNotif(autoAnalyzerNotifId); autoAnalyzerNotifId = null; }
  }

  async function updateAutoAnalyzerStatus() {
    const res = await fetch('/api/auto-analyzer');
    const status = await res.json();
    if (!res.ok || !status.enabled) return;

    renderAutoAnalyzerToast(status);
    const currentKey = status.current?.jobKey || null;
    const isActive = Boolean(currentKey);

    if (currentKey) {
      autoAnalyzerLastJobKey = currentKey;
      const job = allJobs.find(j => jobKey(j) === currentKey);
      if (job) setMainBtnSpinner(job, 'Analyzing…', 'claude-ensemble', 'auto');
    } else if (autoAnalyzerLastJobKey) {
      const runKey = autoAnalyzerLastJobKey + '|claude-ensemble';
      const state = activeAnalysisJobs.get(runKey);
      if (state?.source === 'auto') {
        activeAnalysisJobs.delete(runKey);
        if (autoAnalyzerLastActive) fetchJobs(currentPage);
        else renderCurrentView();
      }
      autoAnalyzerLastJobKey = null;
    }

    autoAnalyzerLastActive = isActive;
  }

  async function pollAutoAnalyzer() {
    try {
      await updateAutoAnalyzerStatus();
    } catch {
      // Keep the page usable if the status endpoint is temporarily unavailable.
    } finally {
      setTimeout(pollAutoAnalyzer, 5000);
    }
  }

  /* ── Crawl status indicator ─────────────────────────────────── */
  function formatElapsed(seconds) {
    if (seconds < 60) return `${seconds}s`;
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return s > 0 ? `${m}m ${s}s` : `${m}m`;
  }

  function formatNextRun(isoString) {
    if (!isoString) return '';
    const d = new Date(isoString);
    const now = new Date();
    const diffMs = d - now;
    if (diffMs <= 0) return 'soon';
    const diffMin = Math.round(diffMs / 60000);
    if (diffMin < 60) return `in ${diffMin}m`;
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    return m > 0 ? `in ${h}h ${m}m` : `in ${h}h`;
  }

  async function updateCrawlStatus() {
    const indicator = document.getElementById('crawl-indicator');
    const popover   = document.getElementById('crawl-popover');
    const fill      = document.getElementById('crawl-bar-fill');
    const pctEl     = document.getElementById('crawl-bar-pct');
    if (!indicator || !popover || !fill || !pctEl) return;

    const res = await fetch('/api/crawl-status');
    if (!res.ok) return;
    const data = await res.json();

    if (!data.active) {
      if (crawlWasActive) {
        // Crawl just finished — reset the processed counter
        const doneCount = lastQueueItems.filter(i => i.status === 'done' || i.status === 'permanent_error').length;
        processedCountOffset = doneCount;
        renderQueueItems(lastQueueItems);
        crawlWasActive = false;
      }
      indicator.classList.remove('active');
      if (data.total_jobs) {
        fill.style.width = '100%';
        pctEl.textContent = '100%';
      }
      const nextLabel = data.next_run ? `Next crawl ${formatNextRun(data.next_run)}` : '';
      popover.textContent = nextLabel;
      indicator.dataset.nextRun = nextLabel;
      return;
    }

    crawlWasActive = true;
    indicator.classList.add('active');
    delete indicator.dataset.nextRun;

    const p         = data.progress;
    const percent   = p ? (p.percent ?? 0) : 0;
    const totalJobs = p ? (p.total_jobs ?? 0) : 0;
    const elapsed   = p ? (p.elapsed_seconds ?? 0) : 0;

    fill.style.width  = `${percent}%`;
    pctEl.textContent = `${percent}%`;

    popover.innerHTML =
      `<strong>${totalJobs.toLocaleString()} jobs</strong> · ${formatElapsed(elapsed)}`;
  }

  async function pollCrawlStatus() {
    try {
      await updateCrawlStatus();
    } catch {
      // non-fatal
    } finally {
      setTimeout(pollCrawlStatus, 3000);
    }
  }

  // Shared error handler for analyzeJob / analyzeJobWithJd
  function _handleAnalyzeError(job, mode, notifId, e) {
    const comp = companyName(job);
    activeAnalysisJobs.delete(activeJobRunKey(job, mode));
    restoreMainBtn(job, mode);
    dismissNotif(notifId);
    pushNotif('error', `Failed · ${job.title ?? 'Job'} · ${comp}`, e.message || 'Analysis failed', false, null);
  }

  async function analyzeJob(job, _triggerEl, mode) {
    if (activeAnalysisJobs.has(activeJobRunKey(job, mode))) return;
    setMainBtnSpinner(job, 'Reading the ad…', mode);
    try {
      const read = await fetch('/api/job-parsed', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: job.provider, source_key: job.source_key, job_id: job.job_id }) });
      if (read.status === 422) {
        restoreMainBtn(job, mode);
        askForJd(job, mode);
        return;
      }
      if (!read.ok) throw new Error((await read.json()).error || 'Could not read the ad');
    } catch (e) {
      _handleAnalyzeError(job, mode, null, e);
      return;
    }
    const spinnerLabel = 'Analyzing fit…';
    setMainBtnSpinner(job, spinnerLabel, mode);
    const comp = companyName(job);
    const notifId = pushNotif(
      'neutral',
      `${job.title ?? 'Job'} · ${comp}`,
      `${modeLabel(mode)} · Est. ${modeDuration(mode)}`,
      false,
      5000
    );
    const payload = { job_keys: [{ provider: job.provider, source_key: job.source_key, job_id: job.job_id }], ...(mode ? { mode } : {}) };
    try {
      const res  = await fetch('/api/match-runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      activeRuns.set(data.run_id, { job, mode, startedAt: Date.now(), notifId });
      scheduleRunPoll(data.run_id);
    } catch (e) {
      _handleAnalyzeError(job, mode, notifId, e);
    }
  }

  // Another ad may be being pasted: do not replace it
  function askForJd(job, mode) {
    if (!document.getElementById('paste-jd-modal')) { openPasteJdModal(job, mode); return; }
    pushNotif('error', `Could not read the ad · ${job.title ?? 'Job'} · ${companyName(job)}`, null, false, null,
      [{ label: 'Paste it', onClick: () => openPasteJdModal(job, mode) }]);
  }

  function openPasteJdModal(job, mode) {
    const existing = document.getElementById('paste-jd-modal');
    if (existing) existing.remove();

    const modal = document.createElement('div');
    modal.id = 'paste-jd-modal';
    modal.className = 'paste-jd-modal-overlay';
    modal.innerHTML = `
      <div class="paste-jd-modal">
        <div class="paste-jd-modal-header">
          <span>Paste Job Description</span>
          <button class="paste-jd-close" id="paste-jd-close">✕</button>
        </div>
        <p class="paste-jd-hint"><strong>${esc(job.title ?? 'Job')} · ${esc(companyName(job))}</strong><br>Job page could not be fetched. Paste the full JD text below to run a proper analysis.</p>
        <textarea id="paste-jd-text" class="paste-jd-textarea" placeholder="Paste the full job description here…" rows="14"></textarea>
        <div class="paste-jd-modal-footer">
          <button class="btn btn-ghost" id="paste-jd-cancel">Cancel</button>
          <button class="btn btn-primary" id="paste-jd-submit">Analyze</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    const close = () => modal.remove();
    document.getElementById('paste-jd-close').addEventListener('click', close);
    document.getElementById('paste-jd-cancel').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

    document.getElementById('paste-jd-submit').addEventListener('click', async () => {
      const text = document.getElementById('paste-jd-text').value.trim();
      if (!text) return;
      close();
      closePanel();
      analyzeJobWithJd(job, text, mode);
    });
  }

  async function analyzeJobWithJd(job, jdText, mode) {
    const spinnerLabel = 'Analyzing fit…';
    setMainBtnSpinner(job, spinnerLabel, mode);
    const comp = companyName(job);
    const notifId = pushNotif('neutral', `${job.title ?? 'Job'} · ${comp}`,
      `${modeLabel(mode)} · Est. ${modeDuration(mode)}`, false, 5000);
    const payload = { provider: job.provider, source_key: job.source_key, job_id: job.job_id,
      jd_text: jdText, ...(mode ? { mode } : {}) };
    try {
      const res = await fetch('/api/match-runs-with-jd', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      activeRuns.set(data.run_id, { job, mode, startedAt: Date.now(), notifId });
      scheduleRunPoll(data.run_id);
    } catch (e) {
      _handleAnalyzeError(job, mode, notifId, e);
    }
  }

  function scheduleRunPoll(runId) {
    setTimeout(() => pollRun(runId), 2000);
  }

  async function pollRun(runId) {
    const ctx = activeRuns.get(runId);
    if (!ctx) return;
    const { job, mode, startedAt, notifId } = ctx;
    try {
      const res = await fetch(`/api/match-runs/${encodeURIComponent(runId)}`);
      const run = await res.json();
      if (!res.ok) throw new Error(run.error || 'Failed');

      // Orphaned run: server restarted and lost in-memory state — treat as completed
      if (run.status === 'running' && run.is_active === false) run.status = 'completed';

      if (run.status === 'completed' || run.status === 'failed') {
        activeRuns.delete(runId);
        activeAnalysisJobs.delete(activeJobRunKey(job, mode));
        dismissNotif(notifId);

        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        const durStr  = elapsed >= 60 ? `${Math.floor(elapsed / 60)}m ${elapsed % 60}s` : `${elapsed}s`;
        const comp    = companyName(job);
        // Cache the card lookup once — reused for footer patch and early-exit restores
        const card = document.querySelector(`.job-card[data-key="${CSS.escape(jobKey(job))}"]`);

        if (run.status === 'failed') {
          restoreMainBtn(job, mode);
          pushNotif('error', `Failed · ${job.title ?? 'Job'} · ${comp}`, `${modeLabel(mode)} · ${durStr} · ${run.error || 'Unknown error'}`, false, null);
          return;
        }

        // Fetch the updated job and patch the card
        const params = new URLSearchParams({ provider: job.provider, source_key: job.source_key, job_id: job.job_id });
        const jobRes = await fetch(`/api/job?${params}`);
        if (!jobRes.ok) { restoreMainBtn(job, mode); return; }

        const updatedJob = await jobRes.json();
        const idx = allJobs.findIndex(j => jobKey(j) === jobKey(job));
        if (idx !== -1) allJobs[idx] = updatedJob;
        if (card) {
          const score   = Number(updatedJob.analysis?.score_5 || 0);
          const hasAnal = updatedJob.analysis && score > 0;
          const footer  = card.querySelector('.job-footer');
          if (footer) {
            footer.innerHTML = footerHtml(updatedJob);
            bindFooterEvents(footer, updatedJob);
            // Re-apply spinners for any pipelines still running on this job
            reapplySpinners();
          }

          // If panel is open for this job, refresh it with the new pipeline data
          if (panelJobData && jobKey(panelJobData.job) === jobKey(updatedJob)) {
            const openTag = panelJobData.activeTag;
            panelJobData.job = updatedJob;
            openPanel(updatedJob, openTag || mode);
          }

          // Update content blocks too
          const anal       = updatedJob.analysis;
          const updScore   = Number(anal?.score_5 || 0);
          const updHasAnal = anal && updScore > 0;
          const jobMain    = card.querySelector('.job-main');
          const existingContent = card.querySelector('.job-content');
          if (updHasAnal && jobMain) {
            const html = cardAnalHtml(anal);
            if (html) {
              const tmp = document.createElement('div');
              tmp.innerHTML = html;
              const newContent = tmp.firstElementChild;
              if (existingContent) existingContent.replaceWith(newContent);
              else jobMain.querySelector('.job-footer')?.before(newContent);
            }
          }
        }

        if (document.getElementById('filter-score').value === 'none' && updatedJob.analysis?.score_5 > 0) fetchJobs(currentPage);
        pushNotif(
          'success',
          `Done · ${updatedJob.title ?? 'Job'} · ${comp}`,
          `${modeLabel(mode)} · ${durStr}${updatedJob.analysis?.score_5 ? ` · Score ${Number(updatedJob.analysis.score_5).toFixed(1)}/5` : ''}`,
          false,
          null,
          // actions: show an Open button to open the side panel on demand
          (updatedJob.pipelines && Object.keys(updatedJob.pipelines).length > 0) || updatedJob.analysis ? [
            {
              label: 'Open panel',
              className: 'btn btn-primary btn-sm',
              onClick: () => openPanel(updatedJob, mode)
            }
          ] : []
        );
        return;
      }

      scheduleRunPoll(runId);
    } catch (err) {
      activeRuns.delete(runId);
      activeAnalysisJobs.delete(activeJobRunKey(job, mode));
      dismissNotif(notifId);
      restoreMainBtn(job, mode);
      pushNotif('error', `Failed · ${job.title ?? 'Job'} · ${companyName(job)}`, `${modeLabel(mode)} · ${err.message || 'Network error'}`, false, null);
    }
  }

  /* ── Providers dropdown ──────────────────────────────────────── */
  const providerBtn  = document.getElementById('provider-btn');
  const providerMenu = document.getElementById('provider-menu');

  providerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    providerMenu.classList.toggle('open');
  });
  document.addEventListener('click', () => providerMenu.classList.remove('open'));
  providerMenu.addEventListener('click', e => e.stopPropagation());
  providerMenu.addEventListener('change', () => { syncProviderLabel(); onFilterChange(); });

  function getSelectedProviders() {
    return [...providerMenu.querySelectorAll('input[type="checkbox"]:checked')].map(i => i.value);
  }
  function syncProviderLabel() {
    const sel = getSelectedProviders();
    providerBtn.childNodes[0].textContent = sel.length === 0 ? 'All providers' : sel.length <= 2 ? sel.join(', ') : `${sel.length} providers`;
  }
  function setSelectedProviders(values) {
    const wanted = new Set(values || []);
    providerMenu.querySelectorAll('input[type="checkbox"]').forEach(i => { i.checked = wanted.has(i.value); });
    syncProviderLabel();
  }

  /* ── Favorites ───────────────────────────────────────────────── */
  function renderFavChips() {
    const entries = [...favoriteCompanies.entries()].map(([k, l]) => ({ key: k, label: l })).sort((a, b) => a.label.localeCompare(b.label));
    const wrap    = document.getElementById('fav-chips-wrap');
    const chips   = document.getElementById('fav-chips');
    chips.innerHTML = '';
    wrap.style.display = entries.length > 0 ? 'block' : 'none';
    for (const { key, label } of entries) {
      const chip = document.createElement('span');
      chip.className = 'fav-chip';
      chip.innerHTML = `<span>${esc(label)}</span><button class="fav-chip-remove" aria-label="Remove ${esc(label)}">×</button>`;
      chip.querySelector('.fav-chip-remove').addEventListener('click', () => {
        removeFav(key);
        renderFavChips();
        renderCurrentView();
      });
      chips.appendChild(chip);
    }
  }

  document.getElementById('open-fav-modal').addEventListener('click', () => {
    renderFavChips();
    document.getElementById('fav-modal').style.display = 'flex';
  });
  document.getElementById('close-fav-modal').addEventListener('click', () => {
    document.getElementById('fav-modal').style.display = 'none';
  });
  document.getElementById('fav-modal').addEventListener('click', e => {
    if (e.target === e.currentTarget) e.currentTarget.style.display = 'none';
  });
  document.getElementById('fav-add-btn').addEventListener('click', () => {
    const input = document.getElementById('fav-input');
    if (addFav(input.value)) { input.value = ''; renderFavChips(); renderCurrentView(); }
  });
  document.getElementById('fav-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('fav-add-btn').click();
  });

  /* ── Saved searches ──────────────────────────────────────────── */
  let savedSearches = [];
  let savedSearchesPromise = null;
  const activeSearchIds = new Set();

  function searchId(value) {
    return String(value ?? '').trim();
  }

  function activeSavedSearches() {
    return savedSearches.filter(s => activeSearchIds.has(searchId(s.id)));
  }

  /* ── URL state persistence ───────────────────────────────────── */
  function pushUrlState(page, method) {
    const p = buildSearchParams();
    // An emptied location stays empty on reload, instead of taking the profile's again
    if (!p.has('myLoc') && profileLocation) p.set('myLoc', '');
    for (const [name, menu] of [['tiers', tierMenu], ['types', typeMenu]]) {
      const boxes = checkboxes(menu);
      if (boxes.every(box => box.checked === box.defaultChecked)) p.delete(name);
      else p.set(name, boxes.filter(box => box.checked).map(box => box.value).join(',') || 'all');
    }
    if (p.has('favCompanies')) { p.delete('favCompanies'); p.set('fav', '1'); }
    const activeIds = activeSavedSearches().map(s => searchId(s.id));
    if (activeIds.length > 0)     p.set('searches', activeIds.join(','));
    if (page && page > 1)         p.set('page', String(page));
    const qs = p.toString();
    history[method](null, '', qs ? `?${qs}` : location.pathname);
  }

  function checkboxes(menu) {
    return [...menu.querySelectorAll('input[type="checkbox"]')];
  }

  function restoreFromUrl() {
    const p = new URLSearchParams(location.search);
    const fields = { title: 'filter-title', myLoc: 'filter-mylocation', company: 'filter-company', days: 'filter-days',
      inc: 'filter-include', exc: 'filter-exclude', score: 'filter-score' };
    for (const [name, id] of Object.entries(fields)) document.getElementById(id).value = p.get(name) ?? (name === 'myLoc' ? profileLocation || '' : '');
    document.getElementById('filter-remote').checked = p.get('remote') !== '0';
    document.getElementById('fav-only-toggle').checked       = p.get('fav') === '1';
    document.getElementById('evaluated-only-toggle').checked = p.get('evaluated') === '1';
    for (const [name, menu] of [['tiers', tierMenu], ['types', typeMenu]]) {
      const values = p.get(name)?.split(',');
      for (const box of checkboxes(menu)) box.checked = values ? values.includes(box.value) : box.defaultChecked;
    }
    syncTierLabel();
    syncTypeLabel();
    syncKeywordClearButtons();
    // sources: deferred to loadSources() since checkboxes don't exist yet at boot
    activeSearchIds.clear();
    if (p.has('searches')) {
      p.get('searches')
        .split(',')
        .map(searchId)
        .filter(id => id && id.toLowerCase() !== 'nan')
        .forEach(id => activeSearchIds.add(id));
    }
    return p.has('page') ? parseInt(p.get('page'), 10) || 1 : 1;
  }

  function applySearchLock(locked) {
    ['filter-title','filter-mylocation','filter-company','filter-days'].forEach(id => {
      document.getElementById(id).disabled = locked;
    });
    document.getElementById('filter-remote').disabled = locked;
    ['provider-btn', 'tier-btn', 'type-btn'].forEach(id => document.getElementById(id)?.toggleAttribute('disabled', locked));
  }

  async function loadSavedSearches() {
    const strip = document.getElementById('saved-searches-strip');
    try {
      const res = await fetch('/saved-searches.json');
      if (res.ok) savedSearches = await res.json();
    } catch {}
    const knownIds = new Set(savedSearches.map(s => searchId(s.id)).filter(Boolean));
    for (const id of [...activeSearchIds]) {
      if (!knownIds.has(id)) activeSearchIds.delete(id);
    }
    for (const s of savedSearches) {
      const id = searchId(s.id);
      if (!id) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'saved-btn';
      btn.dataset.searchId = id;
      btn.textContent = s.label;
      btn.addEventListener('click', () => {
        if (activeSearchIds.has(id)) {
          activeSearchIds.delete(id);
          btn.classList.remove('active');
        } else {
          activeSearchIds.add(id);
          btn.classList.add('active');
        }
        const multi = activeSearchIds.size > 1;
        applySearchLock(multi);
        if (activeSearchIds.size === 0) {
          fetchJobs(1);
          return;
        }
        if (!multi) {
          // Single search — fill inputs from saved search, but preserve user-typed values
          const single = savedSearches.find(x => activeSearchIds.has(searchId(x.id)));
          if (single) {
            if (single.title    != null) document.getElementById('filter-title').value       = single.title;
            if (single.location != null) document.getElementById('filter-mylocation').value = single.location;
            if (single.company)          document.getElementById('filter-company').value  = single.company;
            if (single.days     != null) document.getElementById('filter-days').value     = single.days;
            setSelectedProviders(single.sources || []);
          }
        }
        fetchJobs(1);
      });
      if (activeSearchIds.has(id)) btn.classList.add('active');
      strip.appendChild(btn);
    }
    // Apply lock state from restored URL
    const multi = activeSearchIds.size > 1;
    applySearchLock(multi);
  }
  savedSearchesPromise = loadSavedSearches();

  /* ── Filters ─────────────────────────────────────────────────── */
  function onFilterChange() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      fetchJobs(1);
    }, 250);
  }
  ['filter-title','filter-mylocation','filter-company','filter-days'].forEach(id => {
    document.getElementById(id).addEventListener('input', onFilterChange);
  });
  document.getElementById('filter-remote').addEventListener('change', onFilterChange);

  /* tier filter — dropdown */
  const tierBtn  = document.getElementById('tier-btn');
  const tierMenu = document.getElementById('tier-menu');
  tierBtn.addEventListener('click', e => { e.stopPropagation(); tierMenu.classList.toggle('open'); });
  document.addEventListener('click', () => tierMenu.classList.remove('open'));
  tierMenu.addEventListener('click', e => e.stopPropagation());
  function getSelectedTiers() {
    return [...tierMenu.querySelectorAll('input[type="checkbox"]:checked')].map(i => i.value);
  }
  function syncTierLabel() {
    const sel = getSelectedTiers();
    const allLabels = ['Intern', 'Entry', 'Mid', 'Senior'];
    tierBtn.childNodes[0].textContent = sel.length === 0 ? 'All levels' : sel.length === allLabels.length ? 'All levels' : sel.map(v => v.charAt(0).toUpperCase() + v.slice(1)).join(', ');
  }
  tierMenu.addEventListener('change', () => { syncTierLabel(); onFilterChange(); });

  /* employment type filter — dropdown */
  const typeBtn  = document.getElementById('type-btn');
  const typeMenu = document.getElementById('type-menu');
  typeBtn.addEventListener('click', e => { e.stopPropagation(); typeMenu.classList.toggle('open'); });
  document.addEventListener('click', () => typeMenu.classList.remove('open'));
  typeMenu.addEventListener('click', e => e.stopPropagation());
  function getSelectedTypes() {
    return [...typeMenu.querySelectorAll('input[type="checkbox"]:checked')].map(i => i.value);
  }
  function syncTypeLabel() {
    const sel = getSelectedTypes();
    const total = typeMenu.querySelectorAll('input[type="checkbox"]').length;
    typeBtn.childNodes[0].textContent = sel.length === 0 ? 'All types' : sel.length === total ? 'All types' : sel.join(', ');
  }
  typeMenu.addEventListener('change', () => { syncTypeLabel(); onFilterChange(); });

  /* keyword filters — server-side via onFilterChange */
  function syncKeywordClearButtons() {
    ['filter-include', 'filter-exclude'].forEach(id => {
      const val = document.getElementById(id).value;
      document.getElementById(id + '-clear').classList.toggle('visible', val.length > 0);
    });
  }
  ['filter-include', 'filter-exclude'].forEach(id => {
    document.getElementById(id).addEventListener('input', () => { syncKeywordClearButtons(); onFilterChange(); });
  });
  document.getElementById('filter-include-clear').addEventListener('click', () => {
    document.getElementById('filter-include').value = '';
    syncKeywordClearButtons();
    onFilterChange();
  });
  document.getElementById('filter-exclude-clear').addEventListener('click', () => {
    document.getElementById('filter-exclude').value = '';
    syncKeywordClearButtons();
    onFilterChange();
  });

  function refetchFromToggle() {
    fetchJobs(1);
  }
  document.getElementById('fav-only-toggle').addEventListener('change', refetchFromToggle);
  document.getElementById('evaluated-only-toggle').addEventListener('change', refetchFromToggle);
  document.getElementById('filter-score').addEventListener('change', refetchFromToggle);

  /* ── Render current view ─────────────────────────────────────── */
  function getRenderableJobs() {
    return allJobs.filter(job => !hiddenJobs.has(jobKey(job)));
  }

  function renderCurrentView() {
    const loading = document.getElementById('loading-state');
    const empty   = document.getElementById('empty-state');
    const list    = document.getElementById('jobs-list');
    if (loading.style.display !== 'none' && allJobs.length === 0) return;

    const jobs          = getRenderableJobs();
    const favOnly       = document.getElementById('fav-only-toggle').checked;
    const evaluatedOnly = document.getElementById('evaluated-only-toggle').checked;
    const countEl       = document.getElementById('result-count');
    const displayCount  = totalJobs > 0 ? totalJobs : jobs.length;
    countEl.textContent = evaluatedOnly
      ? `${displayCount.toLocaleString()} evaluated job${displayCount !== 1 ? 's' : ''}`
      : favOnly
        ? `${displayCount.toLocaleString()} favorite job${displayCount !== 1 ? 's' : ''}`
        : `${displayCount.toLocaleString()} job${displayCount !== 1 ? 's' : ''}`;

    if (jobs.length === 0) {
      list.style.display = 'none';
      empty.style.display = 'block';
      const msg = favOnly && favoriteCompanies.size === 0
        ? 'No favorite companies saved yet — add some to filter by favorites.'
        : 'No jobs match your filters.';
      document.getElementById('empty-msg').textContent = msg;
      return;
    }

    empty.style.display = 'none';
    renderJobs(jobs);
    list.style.display = 'flex';

    if (pendingScrollKey) {
      const key = pendingScrollKey;
      pendingScrollKey = null;
      requestAnimationFrame(() => {
        const card = document.querySelector(`.job-card[data-key="${CSS.escape(key)}"]`);
        if (card) {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          card.classList.add('apply-highlight');
          setTimeout(() => card.classList.remove('apply-highlight'), 1500);
        }
      });
    }
  }

  /* ── Fetch jobs ──────────────────────────────────────────────── */
  function buildSearchParams(overrides = {}) {
    const p = new URLSearchParams();
    const title   = overrides.title   ?? document.getElementById('filter-title').value.trim();
    const myLoc   = overrides.myLoc   ?? document.getElementById('filter-mylocation').value.trim();
    const remote  = overrides.remote  ?? document.getElementById('filter-remote').checked;
    const company = overrides.company ?? document.getElementById('filter-company').value.trim();
    const days    = overrides.days    ?? document.getElementById('filter-days').value.trim();
    const sources = overrides.sources ?? getSelectedProviders();
    const inc     = overrides.inc     ?? document.getElementById('filter-include').value.trim();
    const exc     = overrides.exc     ?? document.getElementById('filter-exclude').value.trim();
    const tiers   = overrides.tiers   ?? getSelectedTiers();
    const types   = overrides.types   ?? getSelectedTypes();
    if (title)          p.set('title', title);
    if (myLoc)          p.set('myLoc', myLoc);
    if (!remote)        p.set('remote', '0');
    if (company)        p.set('company', company);
    if (days)           p.set('days', days);
    if (sources.length) p.set('sources', sources.join(','));
    if (inc)            p.set('inc', inc);
    if (exc)            p.set('exc', exc);
    if (tiers.length > 0 && tiers.length < 4) p.set('tiers', tiers.join(','));
    if (types.length > 0 && types.length < 5) p.set('types', types.join(','));
    if (overrides.favCompanies === undefined) {
      const favOnly = document.getElementById('fav-only-toggle').checked;
      if (favOnly && favoriteCompanies.size > 0) {
        p.set('favCompanies', [...favoriteCompanies.keys()].join(','));
      } else if (favOnly) {
        p.set('favCompanies', '__none__');
      }
    }
    if (overrides.evaluated === undefined) {
      if (document.getElementById('evaluated-only-toggle').checked) p.set('evaluated', '1');
    }
    if (overrides.score === undefined) {
      const scoreVal = document.getElementById('filter-score').value;
      if (scoreVal) p.set('score', scoreVal);
    }
    return p;
  }

  const loadingHtml = document.getElementById('loading-state').innerHTML;

  async function fetchJobs(page = 1, historyMethod = 'replaceState') {
    requestedPage = page;
    fetchJobsController?.abort();
    fetchJobsController = new AbortController();
    const { signal } = fetchJobsController;
    document.getElementById('loading-state').innerHTML     = loadingHtml; // an earlier error took its place
    document.getElementById('loading-state').style.display = 'block';
    document.getElementById('jobs-list').style.display     = 'none';
    document.getElementById('empty-state').style.display   = 'none';
    document.getElementById('pagination').style.display    = 'none';

    try {
      if (activeSearchIds.size > 0 && savedSearches.length === 0 && savedSearchesPromise) {
        await savedSearchesPromise;
      }
      const active = activeSavedSearches();
      const params = active.length > 1
        ? buildSearchParams({ title: '', myLoc: '', remote: true, company: '', days: '', sources: [] })
        : buildSearchParams();
      if (active.length > 1) params.set('searches', active.map(s => searchId(s.id)).join(','));
      params.set('page', String(page));
      const res  = await fetch(`/api/jobs?${params}`, { signal });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      totalJobs   = data.total;
      pageSize    = data.pageSize;
      currentPage = data.page;
      allJobs     = data.jobs;
      const totalPages = Math.ceil(totalJobs / pageSize);
      if (totalPages > 1) {
        document.getElementById('page-info').textContent = `Page ${currentPage} / ${totalPages}`;
        document.getElementById('btn-prev').disabled = currentPage <= 1;
        document.getElementById('btn-next').disabled = currentPage >= totalPages;
        document.getElementById('pagination').style.display = 'flex';
      }
      document.getElementById('loading-state').style.display = 'none';
      if (historyMethod) pushUrlState(currentPage, historyMethod);
      renderCurrentView();
    } catch (err) {
      if (err?.name === 'AbortError') return;
      document.getElementById('loading-state').innerHTML = '<div style="color:var(--danger)">Error loading jobs.</div>';
    }
  }

  /* ── Fetch stats ─────────────────────────────────────────────── */
  async function fetchStats() {
    try {
      const res  = await fetch('/api/stats');
      const data = await res.json();
      const crawlDate = data.lastCrawl
        ? new Date(data.lastCrawl).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
        : 'unknown';
      document.getElementById('header-sub').textContent =
        `${data.total.toLocaleString()} roles across ${data.byProvider.length} ATS sources · last sync ${crawlDate}`;
      document.getElementById('header-meta').innerHTML =
        `<span><strong>${data.total.toLocaleString()}</strong> open</span>` +
        `<span><strong>${data.byProvider.length}</strong> sources</span>`;
    } catch {}
  }

  /* ── Fetch config ────────────────────────────────────────────── */
  async function fetchConfig() {
    try {
      const res  = await fetch('/api/config');
      const data = await res.json();
      logoDevPublishableKey = typeof data.logoDevPublishableKey === 'string' && data.logoDevPublishableKey.trim() ? data.logoDevPublishableKey.trim() : null;
      hasLogoDevBrandSearch = Boolean(data.hasLogoDevBrandSearch);
      matcherEnabled        = Boolean(data.matcherEnabled);
      if (data.ensemble) ensembleConfig = data.ensemble;
      if (typeof data.scoreNotifyMinScore === 'number') scoreNotifyMinScore = data.scoreNotifyMinScore;
      // Pre-fill My location from profile if not already set by URL state
      profileLocation = data.userLocation;
      const field = document.getElementById('filter-mylocation');
      if (profileLocation && !field.value && !new URLSearchParams(location.search).has('myLoc')) field.value = profileLocation;
      renderCurrentView();
    } catch {}
  }

  /* ── Load sources ────────────────────────────────────────────── */
  async function loadSources() {
    try {
      const res  = await fetch('/api/sources');
      const data = await res.json();
      providerMenu.innerHTML = '';
      for (const src of data.sources) {
        const label = document.createElement('label');
        label.className = 'provider-item';
        label.innerHTML = `<input type="checkbox" value="${esc(src)}" /><span>${esc(src)}</span>`;
        providerMenu.appendChild(label);
      }
      // Re-apply sources that were restored from URL (checkboxes didn't exist yet)
      const urlSources = new URLSearchParams(location.search).get('sources');
      if (urlSources) setSelectedProviders(urlSources.split(',').filter(Boolean));
      syncProviderLabel();
    } catch {}
  }

  /* ── Pagination ──────────────────────────────────────────────── */
  document.getElementById('btn-prev').addEventListener('click', () => fetchJobs(currentPage - 1, 'pushState'));
  document.getElementById('btn-next').addEventListener('click', () => fetchJobs(currentPage + 1, 'pushState'));

  /* ── Panel wiring ────────────────────────────────────────────── */
  document.getElementById('panel-overlay').addEventListener('click', closePanel);
  document.getElementById('panel-close').addEventListener('click', closePanel);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closePanel(); });

  /* ── Window focus refresh ────────────────────────────────────── */
  window.addEventListener('focus', () => {
    visitedJobs       = loadSet(VISITED_KEY);
    favoriteCompanies = loadFaveMap();
    renderFavChips();
    renderCurrentView();
  });

  /* ── JD data rendering (used in analysis panel) ─────────────── */

  // Extract salary numbers from compensation string (display only numbers with currency, no long text)
  function isRealCompensation(compensation) {
    const text = String(compensation || '').trim();
    if (!text) return false;
    if (/^(req|r|jr|job)[-_]?\d+[a-z0-9-]*$/i.test(text)) return false;
    if (/^\/?job\//i.test(text)) return false;
    // The crawler's own format: "USD 125000 - 141000 per year"
    if (/^(?!REQ|JOB)[A-Z]{3} [\d.]+(?: - [\d.]+)?(?: per [a-z]+)?$/.test(text)) return true;
    if (!/(salary|compensation|base pay|pay range|ote|equity|bonus|hour|annual|year|yr|[$€£]|\b\d{2,3}\s?k\b|\b\d{2,3}[,\s]\d{3}\b)/i.test(text)) return false;
    return /[$€£]\s?\d|\b\d{2,3}\s?k\b|\b\d{2,3}[,\s]\d{3}\b|\b\d+\s?-\s?\d+\b/i.test(text);
  }

  function extractSalaryRange(compensation) {
    if (!isRealCompensation(compensation)) return null;
    // The crawler's own format is already readable: "USD 9000 - 12000 per month"
    if (/^(?!REQ|JOB)[A-Z]{3} [\d.]+(?: - [\d.]+)?(?: per [a-z]+)?$/.test(compensation)) return compensation;
    
    // Detect currency symbol
    const currencyMatch = compensation.match(/[$€£]/);
    const currency = currencyMatch ? currencyMatch[0] : '';
    
    // Extract all numbers (handle formats like $100,000 €90 000 £80k etc.)
    const numbers = [];
    const matches = compensation.match(/[$€£]?\s*(\d{1,3}(?:[,\s]\d{3})+(?!\d)|\d+)(?:[kK])?/g) || [];
    
    for (const match of matches) {
      // Remove currency symbols, spaces, and commas; convert k/K suffix
      let num = match.replace(/[$€£\s,]/g, '');
      if (num.endsWith('k') || num.endsWith('K')) {
        num = String(parseInt(num) * 1000);
      }
      const parsed = parseInt(num, 10);
      if (!isNaN(parsed) && parsed >= 10000) { // Only keep reasonable salary values
        numbers.push(parsed);
      }
    }
    
    // Return unique sorted numbers as range display with currency
    if (numbers.length === 0) return null;
    const unique = [...new Set(numbers)].sort((a, b) => a - b);
    const prefix = currency ? currency + ' ' : '';
    if (unique.length === 1) return prefix + String(unique[0]);
    return prefix + unique.slice(0, 2).join(' - '); // Show min and max
  }

  // Format compensation for display. Accepts dict {min, max} (new parser) or string (legacy/fallback).
  function formatCompensation(comp) {
    if (!comp) return null;
    if (typeof comp === 'object') {
      const { min, max } = comp;
      if (!min && !max) return null;
      const fmt = v => v >= 1000 ? `$${Math.round(v / 1000)}k` : `$${v}`;
      return max ? `${fmt(min)}–${fmt(max)}` : `${fmt(min)}/yr`;
    }
    // Legacy string — use old extraction
    const salaryRange = extractSalaryRange(isRealCompensation(comp) ? comp : null);
    return salaryRange || (isRealCompensation(comp) ? comp : null);
  }

  function renderJdData(data) {
    const field = (label, value) => {
      if (value == null || value === '') return '';
      return `<div class="jd-field"><div class="jd-field-label">${esc(label)}</div><div class="jd-field-value">${esc(String(value))}</div></div>`;
    };
    const list = (label, items) => {
      if (!Array.isArray(items) || items.length === 0) return '';
      return `<div class="jd-field"><div class="jd-field-label">${esc(label)}</div><ul class="jd-field-list">${items.map(i => `<li>${esc(String(i))}</li>`).join('')}</ul></div>`;
    };
    const chips = (label, items) => {
      if (!Array.isArray(items) || items.length === 0) return '';
      return `<div class="jd-field"><div class="jd-field-label">${esc(label)}</div><div class="jd-chips">${items.map(i => `<span class="jd-chip">${esc(String(i))}</span>`).join('')}</div></div>`;
    };
    
    const compDisplay = formatCompensation(data.compensation);

    return [
      field('Title', data.title),
      field('Provider', data.provider),
      field('Location', data.location),
      field('Workplace type', data.workplace_type),
      field('Employment type', data.employment_type),
      field('Compensation', compDisplay),
      field('Posted', data.posted_datetime),
      chips('JD concepts', data.jd_concepts),
      list('Responsibilities', data.responsibilities),
      list('Requirements', data.requirements_summary),
      data.responsibilities?.length && data.requirements_summary?.length ? '' : field('Description', data.full_text),
    ].filter(Boolean).join('') || '<div class="jd-error">No structured data returned.</div>';
  }

  /* ── Queue drawer ────────────────────────────────────────────── */
  const QUEUE_ACTIVE_STATUSES = new Set(['todo', 'running', 'retrying', 'error']);
  const STATUS_ICON = { todo: '–', running: '↻', retrying: '↻', done: '✓', error: '✗', permanent_error: '⛔' };
  const STATUS_PILL_CLASS = {
    todo: 'qi-pill-todo', running: 'qi-pill-running', retrying: 'qi-pill-retrying',
    done: 'qi-pill-done', error: 'qi-pill-error', permanent_error: 'qi-pill-permanent_error',
  };
  const STATUS_LABEL = {
    todo: 'queued', running: 'running', retrying: 'retrying',
    done: 'done', error: 'error', permanent_error: 'failed',
  };

  let queueDrawerOpen = false;
  let queuePollTimer = null;
  let queueTickTimer = null;
  let lastQueueItems = [];
  let ensembleConfig = { scorers: [], synthesizer: '' }; // filled by fetchConfig
  let scoreNotifyMinScore = 4; // filled by fetchConfig
  const dismissedApplyKeys = new Set();
  let processedCountOffset = 0; // resets to current done+error count after each crawl
  let crawlWasActive = false;
  let applyBucketCollapsed = false;

  const queueBtn    = document.getElementById('queue-btn');
  const queueBadge  = document.getElementById('queue-badge');
  const queueOverlay = document.getElementById('queue-overlay');
  const queueDrawer  = document.getElementById('queue-drawer');
  const queueBody    = document.getElementById('queue-drawer-body');
  const queueClose   = document.getElementById('queue-drawer-close');

  function openQueueDrawer() {
    queueDrawerOpen = true;
    queueDrawer.classList.add('open');
    queueOverlay.classList.add('open');
    renderQueueItems(lastQueueItems); // paint immediately from cached data
    startQueuePoll();
  }

  function closeQueueDrawer() {
    queueDrawerOpen = false;
    queueDrawer.classList.remove('open');
    queueOverlay.classList.remove('open');
    stopQueuePoll();
  }

  queueBtn.addEventListener('click', () => queueDrawerOpen ? closeQueueDrawer() : openQueueDrawer());
  queueClose.addEventListener('click', closeQueueDrawer);
  queueOverlay.addEventListener('click', closeQueueDrawer);

  function fmtElapsed(ms) {
    if (ms < 0) ms = 0;
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60), rs = s % 60;
    return `${m}m${rs > 0 ? ` ${rs}s` : ''}`;
  }

  const TERMINAL_STATUSES = new Set(['done', 'error', 'permanent_error']);
  function subtaskElapsed(s, itemStatus) {
    if (s.status === 'todo') return '';
    const start = s.started_at ? new Date(s.started_at).getTime() : null;
    const end   = s.finished_at ? new Date(s.finished_at).getTime() : null;
    if (!start) return '';
    const ongoing = !end && !TERMINAL_STATUSES.has(itemStatus);
    const ms = ongoing ? Date.now() - start : (end ? end - start : Date.now() - start);
    return `<span class="qi-subtask-timer${ongoing ? ' qi-timer-live' : ''}" data-start="${s.started_at}" ${end ? `data-end="${s.finished_at}"` : ''}>${fmtElapsed(ms)}</span>`;
  }

  function itemElapsed(item) {
    const start = item.created_at ? new Date(item.created_at).getTime() : null;
    if (!start) return '';
    const endTs = item.updated_at && item.status !== 'running' ? new Date(item.updated_at).getTime() : null;
    const ongoing = item.status === 'running' || item.status === 'retrying';
    const ms = ongoing ? Date.now() - start : (endTs ? endTs - start : 0);
    return `<span class="qi-item-timer${ongoing ? ' qi-timer-live' : ''}" data-start="${item.created_at}" ${!ongoing && endTs ? `data-end="${item.updated_at}"` : ''}>${fmtElapsed(ms)}</span>`;
  }

  function tickTimers() {
    const now = Date.now();
    queueBody.querySelectorAll('.qi-timer-live').forEach(el => {
      const start = new Date(el.dataset.start).getTime();
      el.textContent = fmtElapsed(now - start);
    });
  }

  function renderQueueItems(items) {
    lastQueueItems = items;
    const active = items.filter(i => QUEUE_ACTIVE_STATUSES.has(i.status));
    const badge = active.length;
    queueBadge.textContent = String(badge);
    queueBtn.style.display = 'inline-flex';

    // Update processed stat + to-apply count beside queue button
    const totalProcessed = items.filter(i => i.status === 'done' || i.status === 'permanent_error').length;
    const displayedProcessed = Math.max(0, totalProcessed - processedCountOffset);
    const applyItems = items.filter(i => i.status === 'done' && i.score != null && i.score >= scoreNotifyMinScore && !dismissedApplyKeys.has(i.job_key))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    const procStat    = document.getElementById('queue-processed-stat');
    const procCount   = document.getElementById('queue-processed-count');
    const applyCount  = document.getElementById('queue-apply-count');
    if (procStat && procCount) {
      procCount.textContent = String(displayedProcessed);
      if (applyCount) applyCount.textContent = String(applyItems.length);
      procStat.style.display = displayedProcessed > 0 ? 'inline-flex' : 'none';
    }

    if (!queueDrawerOpen) return;

    const applyBucketHtml = applyItems.length > 0 ? `
      <div class="apply-bucket">
        <div class="apply-bucket-header" data-action="toggle-apply-bucket">
          <span class="apply-bucket-chevron${applyBucketCollapsed ? '' : ' open'}">▸</span>
          To Apply <span class="apply-bucket-badge">${applyItems.length}</span>
        </div>
        <div class="apply-bucket-list${applyBucketCollapsed ? ' collapsed' : ''}">
          ${applyItems.map(item => `
            <div class="apply-item" data-apply-key="${esc(item.job_key)}" title="Open job details">
              <div class="apply-item-meta">
                <span class="apply-item-title">${esc(item.title)}</span>
                <span class="apply-item-company">${esc(item.company)}</span>
              </div>
              <div class="apply-item-right">
                <span class="qi-score-badge">${item.score.toFixed(1)} / 5</span>
                <button class="apply-item-dismiss" data-dismiss-key="${esc(item.job_key)}" title="Remove from list">✕</button>
              </div>
            </div>`).join('')}
        </div>
      </div>
      <div class="queue-section-divider"></div>` : '';

    if (items.length === 0) {
      queueBody.innerHTML = applyBucketHtml + '<p class="queue-empty-msg">No items in queue.</p>' + '<p class="queue-help-tip">Jobs matching your saved searches are analyzed automatically.</p>';
      return;
    }

    // Sort: running first, then retrying, error, todo, permanent_error, done
    const ORDER = { running: 0, retrying: 1, error: 2, todo: 3, permanent_error: 4, done: 5 };
    const sorted = [...items].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9));

    queueBody.innerHTML = applyBucketHtml + sorted.map(item => {
      const isDone = item.status === 'done';
      const isErr = item.status === 'permanent_error' || item.status === 'error';
      const pillClass = STATUS_PILL_CLASS[item.status] ?? 'qi-pill-todo';
      const pillLabel = STATUS_LABEL[item.status] ?? item.status;

      const subtasksHtml = item.subtasks.map(s => `
        <div class="qi-subtask st-${esc(s.status)}">
          <span class="qi-subtask-icon">${s.status === 'running' || s.status === 'retrying' ? '<span class="btn-spinner"></span>' : (STATUS_ICON[s.status] ?? '–')}</span>
          <span class="qi-subtask-label">${esc(s.label)}</span>
          ${subtaskElapsed(s, item.status)}
          ${s.error ? `<span class="qi-subtask-error" title="${esc(s.error)}">${esc(s.error)}</span>` : ''}
        </div>`).join('');

      const retryInfo = item.status === 'retrying' && item.next_retry_at
        ? `<div class="qi-retry-info">Attempt ${item.attempt}/${item.max_attempts} · retry at ${new Date(item.next_retry_at).toLocaleTimeString()}</div>`
        : item.attempt > 1
        ? `<div class="qi-retry-info">Attempt ${item.attempt}/${item.max_attempts}</div>`
        : '';

      const errHtml = item.error && isErr
        ? `<div class="qi-error-msg">${esc(item.error)}</div>`
        : '';

      const isActive = item.status === 'running' || item.status === 'todo' || item.status === 'retrying';
      const actions = `
        <div class="qi-actions">
          ${isActive
            ? `<button class="qi-btn qi-btn-stop" data-id="${esc(item.id)}" data-action="stop" title="Stop">■ Stop</button>`
            : `<button class="qi-btn qi-btn-restart" data-id="${esc(item.id)}" data-action="restart" title="Restart">⟳ Restart</button>`}
          <button class="qi-btn qi-btn-dismiss" data-id="${esc(item.id)}" data-action="dismiss" title="Remove from queue">✕</button>
        </div>`;

      return `
        <div class="qi-card ${isDone ? 'qi-done' : ''}" data-qi-id="${esc(item.id)}">
          <div class="qi-header">
            <div>
              <div class="qi-title">${esc(item.title)}</div>
              <div class="qi-company">${esc(item.company)}</div>
            </div>
            <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0">
              <span class="qi-status-pill ${pillClass}">${pillLabel}</span>
              ${item.status === 'done' && item.score != null ? `<span class="qi-score-badge">${item.score.toFixed(1)} / 5</span>` : ''}
              <span class="qi-item-timer-wrap">Duration: ${itemElapsed(item)}</span>
              ${item.updated_at ? `<span class="qi-last-run">Updated at: ${new Date(item.updated_at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</span>` : ''}
            </div>
          </div>
          <div class="qi-subtasks">${subtasksHtml}</div>
          ${retryInfo}${errHtml}${actions}
        </div>`;
    }).join('') + '<p class="queue-help-tip">Jobs matching your saved searches are analyzed automatically.</p>';

    // Wire action buttons
    queueBody.querySelectorAll('[data-action]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        const action = btn.dataset.action;
        btn.disabled = true;
        try {
          if (action === 'stop') {
            await fetch(`/api/queue/${encodeURIComponent(id)}/stop`, { method: 'POST' });
          } else if (action === 'restart') {
            await fetch(`/api/queue/${encodeURIComponent(id)}/restart`, { method: 'POST' });
          } else if (action === 'dismiss') {
            await fetch(`/api/queue/${encodeURIComponent(id)}`, { method: 'DELETE' });
          }
          await fetchQueue();
        } catch (e) {
          btn.disabled = false;
        }
      });
    });

    // Wire apply-bucket toggle
    const applyHeader = queueBody.querySelector('[data-action="toggle-apply-bucket"]');
    if (applyHeader) {
      applyHeader.addEventListener('click', () => {
        applyBucketCollapsed = !applyBucketCollapsed;
        const list = queueBody.querySelector('.apply-bucket-list');
        const chevron = queueBody.querySelector('.apply-bucket-chevron');
        if (list) list.classList.toggle('collapsed', applyBucketCollapsed);
        if (chevron) chevron.classList.toggle('open', !applyBucketCollapsed);
      });
    }

    // Wire apply-item dismiss buttons
    queueBody.querySelectorAll('.apply-item-dismiss[data-dismiss-key]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissedApplyKeys.add(btn.dataset.dismissKey);
        renderQueueItems(lastQueueItems);
      });
    });

    // Wire apply-item click: open job detail panel (fetch job directly if not in current page)
    queueBody.querySelectorAll('.apply-item[data-apply-key]').forEach(row => {
      row.addEventListener('click', async () => {
        const key = row.dataset.applyKey;
        closeQueueDrawer();

        // Try the in-memory list first
        const inMemory = allJobs.find(j => jobKey(j) === key);
        if (inMemory) { openPanel(inMemory, null); return; }

        // Not in current page — fetch directly from the single-job API
        const [provider, source_key, job_id] = key.split('|');
        try {
          const res = await fetch(`/api/job?${new URLSearchParams({ provider, source_key, job_id })}`);
          if (!res.ok) return;
          const job = await res.json();
          openPanel(job, null);
        } catch (_) {}
      });
    });
  }

  async function fetchQueue() {
    try {
      const res = await fetch('/api/queue');
      if (!res.ok) return;
      const items = await res.json();
      renderQueueItems(items);
    } catch (_) {}
  }

  function startQueuePoll() {
    if (queuePollTimer) return;
    fetchQueue();
    queuePollTimer = setInterval(fetchQueue, 3000);
    queueTickTimer = setInterval(tickTimers, 1000);
  }

  function stopQueuePoll() {
    if (queuePollTimer) { clearInterval(queuePollTimer); queuePollTimer = null; }
    if (queueTickTimer) { clearInterval(queueTickTimer); queueTickTimer = null; }
  }

  // Lightweight background poll to keep badge fresh (every 15s when drawer is closed)
  setInterval(() => { if (!queueDrawerOpen) fetchQueue(); }, 15000);
  fetchQueue();

  /* ── Boot ────────────────────────────────────────────────────── */
  let requestedPage = restoreFromUrl();
  renderFavChips();
  syncHiddenJobs();
  fetchStats();
  // The first search needs the sources of the address and the profile's location
  Promise.all([loadSources(), fetchConfig()]).then(() => fetchJobs(requestedPage));
  pollAutoAnalyzer();
  pollCrawlStatus();

  window.addEventListener('popstate', () => {
    clearTimeout(debounceTimer);
    const page = restoreFromUrl();
    const urlSources = new URLSearchParams(location.search).get('sources');
    setSelectedProviders(urlSources ? urlSources.split(',').filter(Boolean) : []);
    document.querySelectorAll('.saved-btn').forEach(btn => {
      const id = searchId(btn.dataset.searchId);
      btn.classList.toggle('active', activeSearchIds.has(id));
    });
    applySearchLock(activeSearchIds.size > 1);
    fetchJobs(page, null);
  });
})();
