(() => {
  const $ = (id) => document.getElementById(id);
  const clone = (o) => JSON.parse(JSON.stringify(o));

  const state = {
    info: null,
    slug: null,
    baseline: null,
    tracks: [],
    annotations: [],
    history: [],
    historyIdx: -1,
    selectedClipId: null,
    pxPerSec: 30,
    safeZoneExpanded: false,
    drawMode: false,
    draftStrokes: [],
    fps: 50,
  };

  let engine = null;

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 2000);
  }

  function fmtTc(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(Math.floor(s % 60)).padStart(2, '0');
    const cs = String(Math.floor((s - Math.floor(s)) * 100)).padStart(2, '0');
    return `${mm}:${ss}.${cs}`;
  }

  function fmtRuler(sec) {
    const s = Math.max(0, Math.round(sec));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function findClip(clipId) {
    for (const track of state.tracks) {
      const idx = (track.clips || []).findIndex((c) => c.id === clipId);
      if (idx !== -1) return { track, clip: track.clips[idx], idx };
    }
    return null;
  }

  // =========================================================================
  // 0. SMART GLOBAL HOVER TOOLTIP ENGINE (300ms delay, plain Chinese help!)
  // =========================================================================
  function initRichTooltips() {
    const tip = $('richTooltip');
    let timer = null;
    let activeTarget = null;

    function hide() {
      clearTimeout(timer);
      timer = null;
      activeTarget = null;
      tip.classList.add('hidden');
    }

    function showFor(el) {
      const title = el.getAttribute('data-tip-title');
      const desc = el.getAttribute('data-tip-desc');
      const key = el.getAttribute('data-tip-key');
      if (!title && !desc) return;

      $('rtTitle').textContent = title || '';
      $('rtDesc').textContent = desc || '';
      if (key) {
        $('rtKey').textContent = key;
        $('rtKey').classList.remove('hidden');
      } else {
        $('rtKey').classList.add('hidden');
      }

      tip.classList.remove('hidden');
      const r = el.getBoundingClientRect();
      const tr = tip.getBoundingClientRect();
      const pad = 10;

      // Prefer above if near bottom (e.g. timeline toolbar), otherwise below
      let top = r.bottom + 8;
      if (top + tr.height + pad > window.innerHeight) {
        top = Math.max(pad, r.top - tr.height - 8);
      }
      let left = r.left + r.width / 2 - tr.width / 2;
      left = Math.max(pad, Math.min(window.innerWidth - tr.width - pad, left));

      tip.style.top = `${Math.round(top)}px`;
      tip.style.left = `${Math.round(left)}px`;
    }

    document.addEventListener('mouseover', (e) => {
      const el = e.target.closest('[data-tip-title]');
      if (!el) { hide(); return; }
      if (el === activeTarget) return;
      hide();
      activeTarget = el;
      timer = setTimeout(() => {
        if (activeTarget === el) showFor(el);
      }, 300);
    });

    document.addEventListener('mouseout', (e) => {
      if (!activeTarget) return;
      const related = e.relatedTarget;
      if (related && activeTarget.contains(related)) return;
      hide();
    });

    document.addEventListener('pointerdown', hide);
    window.addEventListener('scroll', hide, true);
  }

  // =========================================================================
  // 1. UNDO / REDO COMMAND STACK
  // =========================================================================
  function resetHistory() {
    state.history = [{ tracks: clone(state.tracks), annotations: clone(state.annotations), label: '初始状态' }];
    state.historyIdx = 0;
    updateUndoBtns();
  }

  function commit(label, showToast = false) {
    state.history = state.history.slice(0, state.historyIdx + 1);
    state.history.push({ tracks: clone(state.tracks), annotations: clone(state.annotations), label });
    if (state.history.length > 80) state.history.shift();
    state.historyIdx = state.history.length - 1;
    updateUndoBtns();
    syncEngineAndUI();
    persistState();
    if (showToast) toast(label);
  }

  function undo() {
    if (state.historyIdx <= 0) return;
    const label = state.history[state.historyIdx].label;
    state.historyIdx -= 1;
    const snap = state.history[state.historyIdx];
    state.tracks = clone(snap.tracks);
    state.annotations = clone(snap.annotations);
    if (state.selectedClipId && !findClip(state.selectedClipId)) state.selectedClipId = null;
    updateUndoBtns();
    syncEngineAndUI();
    persistState();
    toast(`↩ 已撤销：${label}`);
  }

  function redo() {
    if (state.historyIdx >= state.history.length - 1) return;
    state.historyIdx += 1;
    const snap = state.history[state.historyIdx];
    state.tracks = clone(snap.tracks);
    state.annotations = clone(snap.annotations);
    updateUndoBtns();
    syncEngineAndUI();
    persistState();
    toast(`↪ 已重做：${snap.label}`);
  }

  function updateUndoBtns() {
    const canU = state.historyIdx > 0;
    const canR = state.historyIdx < state.history.length - 1;
    $('btnUndo').disabled = !canU;
    $('btnRedo').disabled = !canR;
  }

  function syncEngineAndUI() {
    if (engine) {
      engine.tracks = state.tracks;
      engine.refreshLive();
    }
    renderTimeline();
    renderInspector();
    renderChangesList();
    renderDrawCanvas();
    updateStageHud();
  }

  async function persistState() {
    if (!state.slug) return;
    $('saveIndicator').textContent = '保存中...';
    try {
      await fetch(`/api/projects/${encodeURIComponent(state.slug)}/state`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tracks: state.tracks, annotations: state.annotations }),
      });
      $('saveIndicator').textContent = '已自动保存';
    } catch {
      $('saveIndicator').textContent = '保存失败';
    }
  }

  // =========================================================================
  // 2. COLLAPSIBLE SAFE-ZONE OVERLAYS (Default ALL OFF!)
  // =========================================================================
  function updateSafeZoneAccordion() {
    $('safeZoneBody').classList.toggle('collapsed', !state.safeZoneExpanded);
    $('safeZoneArrow').textContent = state.safeZoneExpanded ? '▾' : '▸';
    const act = [];
    if ($('ovDouyin').checked) act.push('抖音');
    if ($('ovXhs').checked) act.push('小红书');
    if ($('ovShipinhao').checked) act.push('视频号');
    if ($('ovBili').checked) act.push('B站');
    if ($('ovFraming').checked) act.push('构图');
    const pill = $('safeZoneSummary');
    pill.textContent = act.length ? act.join(' · ') : '已关闭';
    pill.classList.toggle('off', act.length === 0);
  }

  function renderOverlays() {
    updateSafeZoneAccordion();
    const alpha = parseInt($('ovOpacity').value, 10) / 100;
    $('ovOpacityVal').textContent = `${Math.round(alpha * 100)}%`;

    const parts = [
      `<defs><pattern id="hatchRed" width="22" height="22" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="22" stroke="rgba(255,95,95,0.55)" stroke-width="4"/></pattern></defs>`
    ];
    if ($('ovDouyin').checked) {
      parts.push(`<g opacity="${alpha}">`);
      parts.push(`<rect x="0" y="0" width="1080" height="260" fill="rgba(235,45,45,0.34)"/><rect x="0" y="0" width="1080" height="260" fill="url(#hatchRed)"/>`);
      parts.push(`<line x1="0" y1="118" x2="1080" y2="118" stroke="rgba(255,255,255,0.35)" stroke-dasharray="10,8" stroke-width="2"/>`);
      parts.push(`<text x="72" y="210" fill="#fff" font-size="25" font-weight="700">抖音顶栏禁区 (0~260px)</text>`);
      parts.push(`<rect x="880" y="820" width="200" height="1000" fill="rgba(235,45,45,0.34)"/><rect x="880" y="820" width="200" height="1000" fill="url(#hatchRed)"/>`);
      parts.push(`<rect x="0" y="1450" width="880" height="160" fill="rgba(245,158,11,0.28)" stroke="rgba(251,191,36,0.9)" stroke-width="3" stroke-dasharray="14,10"/>`);
      parts.push(`<text x="72" y="1540" fill="#fef3c7" font-size="23" font-weight="600">尽量避开区：合集/弹幕/推荐</text>`);
      parts.push(`<rect x="0" y="1610" width="1080" height="310" fill="rgba(235,45,45,0.38)"/><rect x="0" y="1610" width="1080" height="310" fill="url(#hatchRed)"/>`);
      parts.push(`<rect x="0" y="0" width="60" height="1920" fill="rgba(34,211,238,0.12)"/><rect x="1020" y="0" width="60" height="1920" fill="rgba(34,211,238,0.12)"/>`);
      parts.push(`<line x1="60" y1="0" x2="60" y2="1920" stroke="#22d3ee" stroke-width="3.5" stroke-dasharray="18,12"/>`);
      parts.push(`<line x1="1020" y1="0" x2="1020" y2="1920" stroke="#22d3ee" stroke-width="3.5" stroke-dasharray="18,12"/>`);
      parts.push(`</g>`);
    }
    if ($('ovXhs').checked) {
      parts.push(`<g opacity="${alpha}">`);
      parts.push(`<rect x="0" y="0" width="1080" height="210" fill="rgba(244,114,182,0.2)" stroke="#f472b6" stroke-width="2.5"/>`);
      parts.push(`<rect x="890" y="960" width="190" height="800" fill="rgba(244,114,182,0.22)" stroke="#f472b6" stroke-width="2.5"/>`);
      parts.push(`<rect x="0" y="1560" width="1080" height="360" fill="rgba(244,114,182,0.22)" stroke="#f472b6" stroke-width="2.5"/>`);
      parts.push(`<rect x="8" y="240" width="1064" height="1440" fill="none" stroke="#f472b6" stroke-width="4" stroke-dasharray="16,10"/>`);
      parts.push(`</g>`);
    }
    if ($('ovShipinhao').checked) {
      parts.push(`<g opacity="${alpha}"><rect x="0" y="0" width="1080" height="210" fill="rgba(245,158,11,0.18)" stroke="#f59e0b" stroke-width="2.5"/><rect x="900" y="960" width="180" height="720" fill="rgba(245,158,11,0.2)" stroke="#f59e0b" stroke-width="2.5"/><rect x="0" y="1500" width="1080" height="420" fill="rgba(245,158,11,0.22)" stroke="#f59e0b" stroke-width="2.5"/></g>`);
    }
    if ($('ovBili').checked) {
      parts.push(`<g opacity="${alpha}"><rect x="0" y="0" width="1080" height="190" fill="rgba(56,189,248,0.18)" stroke="#38bdf8" stroke-width="2.5"/><rect x="910" y="940" width="170" height="760" fill="rgba(56,189,248,0.2)" stroke="#38bdf8" stroke-width="2.5"/><rect x="0" y="1600" width="1080" height="320" fill="rgba(56,189,248,0.2)" stroke="#38bdf8" stroke-width="2.5"/></g>`);
    }
    if ($('ovFraming').checked) {
      parts.push(`<g opacity="${Math.min(1, alpha + 0.15)}">`);
      parts.push(`<rect x="75" y="265" width="930" height="165" fill="rgba(34,197,94,0.10)" stroke="#22c55e" stroke-width="3"/>`);
      parts.push(`<line x1="220" y1="450" x2="860" y2="450" stroke="rgba(255,255,255,0.55)" stroke-width="2.5" stroke-dasharray="10,8"/>`);
      parts.push(`<line x1="120" y1="652" x2="900" y2="652" stroke="rgba(125,211,252,0.65)" stroke-width="2.5" stroke-dasharray="12,8"/>`);
      parts.push(`<rect x="75" y="1260" width="790" height="185" fill="rgba(34,197,94,0.14)" stroke="#22c55e" stroke-width="3"/>`);
      parts.push(`</g>`);
    }
    overlaySvg.innerHTML = parts.join('');
  }

  // =========================================================================
  // 3. REAL NLE RIPPLE ENGINE (Applies to Trim Left, Trim Right, Q/W, Delete!)
  // =========================================================================
  function getRippleMode() {
    return $('rippleMode').value || 'all'; // 'all' | 'track' | 'off'
  }

  /**
   * Shifts downstream clips cleanly from a base snapshot `baseTracks` into `state.tracks`.
   * - mode === 'off': no downstream clips moved
   * - mode === 'track': downstream clips on the SAME track (start >= pivotTime - 0.03) shift by deltaSec
   * - mode === 'all':
   *     * if editedTrack.kind === 'main': ALL unlocked tracks' downstream clips shift by deltaSec,
   *       and spanning background BGM clips starting before pivot & ending after pivot smoothly extend/shorten end!
   *     * otherwise: shifts downstream clips on the same track.
   */
  function applyRippleFromBase(baseTracks, editedTrackId, pivotTime, deltaSec, excludeClipId) {
    const mode = getRippleMode();
    if (mode === 'off' || Math.abs(deltaSec) < 0.001) return;

    const editedBaseTrack = baseTracks.find((t) => t.id === editedTrackId);
    const rippleAllTracks = mode === 'all' && editedBaseTrack && editedBaseTrack.kind === 'main';

    for (let ti = 0; ti < state.tracks.length; ti++) {
      const trk = state.tracks[ti];
      const bTrk = baseTracks[ti];
      if (!bTrk || trk.locked) continue;
      if (!rippleAllTracks && trk.id !== editedTrackId) continue;

      for (let ci = 0; ci < trk.clips.length; ci++) {
        const c = trk.clips[ci];
        if (c.id === excludeClipId) continue;
        const bc = bTrk.clips.find((x) => x.id === c.id);
        if (!bc) continue;

        if (bc.start >= pivotTime - 0.03) {
          const ns = Math.max(0, bc.start + deltaSec);
          const ne = Math.max(ns + 0.05, bc.end + deltaSec);
          c.start = Number(ns.toFixed(3));
          c.end = Number(ne.toFixed(3));
        } else if (rippleAllTracks && trk.kind === 'audio' && bc.start < pivotTime && bc.end > pivotTime) {
          // Keep spanning BGM end aligned with total duration!
          const maxEnd = bc.start + (bc.srcDuration || 9999) - (bc.srcStart || 0);
          c.end = Number(Math.max(bc.start + 0.5, Math.min(maxEnd, bc.end + deltaSec)).toFixed(3));
        }
      }
    }
  }

  // Single-clip Hide / Show (V key / Shift+E — like FCP / Jianying FCP preset!)
  function toggleDisableSelectedClip() {
    if (!state.selectedClipId) { toast('先在时间线上点选一个动效或片段，再按 V 隐藏/显示'); return; }
    const found = findClip(state.selectedClipId);
    if (!found) return;
    if (found.track.locked) { toast('该轨道已锁定，请先解锁'); return; }
    found.clip.disabled = !found.clip.disabled;
    const action = found.clip.disabled ? '👁 已隐藏片段' : '👁 已恢复显示';
    commit(`${action}「${found.clip.label.slice(0, 12)}」`, true);
  }

  function splitAtPlayhead() {
    const t = engine ? engine.playhead : 0;
    let target = state.selectedClipId ? findClip(state.selectedClipId) : null;
    if (!target || t <= target.clip.start + 0.08 || t >= target.clip.end - 0.08) {
      for (const kind of ['main', 'broll', 'fx', 'audio']) {
        const trk = state.tracks.find((x) => x.kind === kind && !x.locked);
        if (!trk) continue;
        const found = trk.clips.find((c) => t > c.start + 0.08 && t < c.end - 0.08);
        if (found) { target = { track: trk, clip: found, idx: trk.clips.indexOf(found) }; break; }
      }
    }
    if (!target) { toast('把红线放到某个片段中间再按 B 分割'); return; }
    if (target.track.locked) { toast('该轨道已锁定'); return; }
    const c = target.clip;
    const splitOffset = Number((t - c.start).toFixed(3));
    const leftClip = { ...clone(c), id: `${c.id}_s1_${Date.now() % 1000}`, end: Number(t.toFixed(3)) };
    const rightClip = {
      ...clone(c),
      id: `${c.id}_s2_${Date.now() % 1000}`,
      start: Number(t.toFixed(3)),
      srcStart: Number(((c.srcStart || 0) + splitOffset).toFixed(3)),
    };
    target.track.clips.splice(target.idx, 1, leftClip, rightClip);
    state.selectedClipId = rightClip.id;
    commit(`✂️ 分割「${c.label.slice(0, 10)}」`, true);
  }

  // Q: Trim start of clip to playhead (and ripple left if ripple mode active!)
  function trimStartToPlayhead() {
    const t = engine ? engine.playhead : 0;
    let target = state.selectedClipId ? findClip(state.selectedClipId) : null;
    if (!target || t <= target.clip.start + 0.05 || t >= target.clip.end - 0.08) {
      const mainTrk = state.tracks.find((x) => x.kind === 'main' && !x.locked);
      const found = mainTrk && mainTrk.clips.find((c) => t > c.start + 0.05 && t < c.end - 0.08);
      if (found) target = { track: mainTrk, clip: found, idx: mainTrk.clips.indexOf(found) };
    }
    if (!target) { toast('把红线放在片段中间再按 Q 前裁'); return; }
    if (target.track.locked) { toast('该轨道已锁定'); return; }

    const baseTracks = clone(state.tracks);
    const { track, clip } = target;
    const cutAmt = Number((t - clip.start).toFixed(3));
    const oldStart = clip.start;
    clip.srcStart = Number(((clip.srcStart || 0) + cutAmt).toFixed(3));

    if (getRippleMode() !== 'off') {
      // Pull THIS clip's end left too so its start stays at oldStart, and ripple everything after it!
      clip.end = Number((clip.end - cutAmt).toFixed(3));
      applyRippleFromBase(baseTracks, track.id, clip.end + cutAmt, -cutAmt, clip.id);
      if (engine) engine.seek(oldStart);
    } else {
      clip.start = Number(t.toFixed(3));
    }
    commit(`⇤ 前裁「${clip.label.slice(0, 10)}」(-${cutAmt.toFixed(2)}s)`, true);
  }

  // W: Trim end of clip to playhead (and ripple downstream clips left if ripple mode active!)
  function trimEndToPlayhead() {
    const t = engine ? engine.playhead : 0;
    let target = state.selectedClipId ? findClip(state.selectedClipId) : null;
    if (!target || t <= target.clip.start + 0.08 || t >= target.clip.end - 0.05) {
      const mainTrk = state.tracks.find((x) => x.kind === 'main' && !x.locked);
      const found = mainTrk && mainTrk.clips.find((c) => t > c.start + 0.08 && t < c.end - 0.05);
      if (found) target = { track: mainTrk, clip: found, idx: mainTrk.clips.indexOf(found) };
    }
    if (!target) { toast('把红线放在片段中间再按 W 后裁'); return; }
    if (target.track.locked) { toast('该轨道已锁定'); return; }

    const baseTracks = clone(state.tracks);
    const { track, clip } = target;
    const oldEnd = clip.end;
    const cutAmt = Number((oldEnd - t).toFixed(3));
    clip.end = Number(t.toFixed(3));
    applyRippleFromBase(baseTracks, track.id, oldEnd, -cutAmt, clip.id);
    commit(`⇥ 后裁「${clip.label.slice(0, 10)}」(-${cutAmt.toFixed(2)}s)`, true);
  }

  function deleteSelectedClip() {
    if (!state.selectedClipId) { toast('先在时间线上点选一个片段'); return; }
    const target = findClip(state.selectedClipId);
    if (!target) return;
    if (target.track.locked) { toast('该轨道已锁定'); return; }

    const baseTracks = clone(state.tracks);
    const { track, clip, idx } = target;
    const dur = clip.end - clip.start;
    track.clips.splice(idx, 1);
    applyRippleFromBase(baseTracks, track.id, clip.end, -dur, clip.id);
    state.selectedClipId = null;
    commit(`🗑 删除「${clip.label.slice(0, 10)}」`, true);
  }

  // =========================================================================
  // 4. REAL LIVE INSPECTOR & DIRECT CANVAS DRAG
  // =========================================================================
  function selectClip(clipId, seekIfOutside = false) {
    state.selectedClipId = clipId;
    const found = clipId ? findClip(clipId) : null;
    if (found && seekIfOutside && engine) {
      if (engine.playhead < found.clip.start || engine.playhead >= found.clip.end) {
        engine.seek(found.clip.start + 0.02);
      }
    }
    renderInspector();
    highlightSelectedClip();
  }

  function renderInspector() {
    const found = state.selectedClipId ? findClip(state.selectedClipId) : null;
    $('inspEmpty').classList.toggle('hidden', !!found);
    $('inspContent').classList.toggle('hidden', !found);
    $('inspSourceBadge').classList.toggle('hidden', !found);

    // Sync toolbar V button label
    const tbV = $('btnToolToggleDisable');
    if (found && found.clip.disabled) {
      tbV.textContent = '👁 恢复显示 (V)';
      tbV.classList.add('btn-accent');
    } else {
      tbV.textContent = '👁 隐藏/显示 (V)';
      tbV.classList.remove('btn-accent');
    }

    if (!found) return;
    const { track, clip } = found;
    $('inspSourceBadge').textContent = clip.disabled ? '已隐藏(V)' : (clip.sourceLabel || track.name);
    $('inspTitle').textContent = clip.label;
    $('inspDetail').textContent = `${track.name} · ${clip.detail || ''}`;
    $('inspTimeRange').textContent = `${fmtTc(clip.start)} ~ ${fmtTc(clip.end)} (长 ${(clip.end - clip.start).toFixed(2)}s)`;

    const inspV = $('btnInspToggleDisable');
    inspV.textContent = clip.disabled ? '👁 恢复显示 (V)' : '👁 隐藏这段 (V)';
    inspV.classList.toggle('btn-accent', !!clip.disabled);

    const isVisual = track.kind !== 'audio';
    $('inspTransformBlock').classList.toggle('hidden', !isVisual);
    if (isVisual) {
      const tr = clip.transform || { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
      $('trX').value = tr.xPct || 0; $('trXVal').textContent = `${Number(tr.xPct || 0).toFixed(1)}%`;
      $('trY').value = tr.yPct || 0; $('trYVal').textContent = `${Number(tr.yPct || 0).toFixed(1)}%`;
      $('trScale').value = Math.round((tr.scale ?? 1) * 100); $('trScaleVal').textContent = `${Math.round((tr.scale ?? 1) * 100)}%`;
      $('trOpacity').value = Math.round((tr.opacity ?? 1) * 100); $('trOpacityVal').textContent = `${Math.round((tr.opacity ?? 1) * 100)}%`;
    }

    const volPct = Math.round((clip.volume ?? 1) * 100);
    $('clipVol').value = volPct; $('clipVolVal').textContent = `${volPct}%`;
    if (document.activeElement !== $('inspMemo')) $('inspMemo').value = clip.memo || '';
  }

  function bindLiveTransform(id, prop, toModel, fmt) {
    $(id).addEventListener('input', (e) => {
      const found = state.selectedClipId ? findClip(state.selectedClipId) : null;
      if (!found) return;
      if (!found.clip.transform) found.clip.transform = { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
      const val = toModel(parseFloat(e.target.value));
      found.clip.transform[prop] = val;
      $(id + 'Val').textContent = fmt(val);
      if (engine) engine.refreshLive();
    });
    $(id).addEventListener('change', () => commit(`调整画面变换`, false));
  }
  bindLiveTransform('trX', 'xPct', (v) => v, (v) => `${v.toFixed(1)}%`);
  bindLiveTransform('trY', 'yPct', (v) => v, (v) => `${v.toFixed(1)}%`);
  bindLiveTransform('trScale', 'scale', (v) => v / 100, (v) => `${Math.round(v * 100)}%`);
  bindLiveTransform('trOpacity', 'opacity', (v) => v / 100, (v) => `${Math.round(v * 100)}%`);

  $('clipVol').addEventListener('input', (e) => {
    const found = state.selectedClipId ? findClip(state.selectedClipId) : null;
    if (!found) return;
    found.clip.volume = parseInt(e.target.value, 10) / 100;
    $('clipVolVal').textContent = `${e.target.value}%`;
    if (engine) engine.refreshLive();
  });
  $('clipVol').addEventListener('change', () => commit('调整片段音量', false));

  $('btnInspResetTransform').addEventListener('click', () => {
    const found = state.selectedClipId ? findClip(state.selectedClipId) : null;
    if (!found) return;
    found.clip.transform = { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
    commit('重置画面变换', true);
  });
  $('btnInspToggleDisable').addEventListener('click', toggleDisableSelectedClip);
  $('btnInspSplit').addEventListener('click', splitAtPlayhead);
  $('btnInspDelete').addEventListener('click', deleteSelectedClip);
  $('inspMemo').addEventListener('change', (e) => {
    const found = state.selectedClipId ? findClip(state.selectedClipId) : null;
    if (!found) return;
    found.clip.memo = e.target.value.trim();
    commit('更新片段备注', false);
  });

  // Direct drag on video canvas for selected visual layer
  (() => {
    const inter = $('stageInteract');
    let drag = null;
    inter.addEventListener('pointerdown', (e) => {
      if (state.drawMode) return;
      const found = state.selectedClipId ? findClip(state.selectedClipId) : null;
      if (!found || found.track.kind === 'audio' || found.track.locked || found.clip.disabled) return;
      const t = engine ? engine.playhead : 0;
      if (t < found.clip.start || t >= found.clip.end) return;
      if (!found.clip.transform) found.clip.transform = { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
      drag = { found, sx: e.clientX, sy: e.clientY, ox: found.clip.transform.xPct || 0, oy: found.clip.transform.yPct || 0, moved: false };
      inter.classList.add('grabbing');
      inter.setPointerCapture(e.pointerId);
    });
    inter.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const rect = $('videoFrame').getBoundingClientRect();
      const dx = ((e.clientX - drag.sx) / rect.width) * 100;
      const dy = ((e.clientY - drag.sy) / rect.height) * 100;
      if (Math.abs(dx) > 0.3 || Math.abs(dy) > 0.3) drag.moved = true;
      drag.found.clip.transform.xPct = Number(Math.max(-50, Math.min(50, drag.ox + dx)).toFixed(1));
      drag.found.clip.transform.yPct = Number(Math.max(-50, Math.min(50, drag.oy + dy)).toFixed(1));
      if (engine) engine.refreshLive();
      renderInspector();
    });
    inter.addEventListener('pointerup', () => {
      inter.classList.remove('grabbing');
      if (drag && drag.moved) commit(`拖动「${drag.found.clip.label.slice(0, 10)}」画面位置`, false);
      drag = null;
    });
  })();

  // =========================================================================
  // 5. RED-CIRCLE FREEHAND ANNOTATION
  // =========================================================================
  const drawCanvas = $('drawCanvas');
  const drawCtx = drawCanvas.getContext('2d');

  function setDrawMode(on) {
    state.drawMode = on;
    $('btnModeDraw').classList.toggle('active-draw', on);
    $('btnModeDraw').textContent = on ? '✏️ 画圈中（点此退出）' : '✏️ 画圈标意见';
    drawCanvas.classList.toggle('drawing', on);
    $('stageInteract').classList.toggle('disabled', on);
    if (on) {
      if (engine) engine.pause();
      state.draftStrokes = [];
      $('drawPopTime').textContent = `✏️ ${fmtTc(engine ? engine.playhead : 0)} · 直接在画面上画红圈`;
      $('drawPopInput').value = '';
      $('drawPopover').classList.remove('hidden');
      renderDrawCanvas();
    } else {
      state.draftStrokes = [];
      $('drawPopover').classList.add('hidden');
      renderDrawCanvas();
    }
  }

  function renderDrawCanvas() {
    drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
    const drawList = (strokes, color, width) => {
      drawCtx.strokeStyle = color; drawCtx.lineWidth = width; drawCtx.lineCap = 'round'; drawCtx.lineJoin = 'round';
      for (const pts of strokes) {
        if (pts.length < 2) continue;
        drawCtx.beginPath();
        drawCtx.moveTo(pts[0].x * drawCanvas.width, pts[0].y * drawCanvas.height);
        for (let i = 1; i < pts.length; i++) drawCtx.lineTo(pts[i].x * drawCanvas.width, pts[i].y * drawCanvas.height);
        drawCtx.stroke();
      }
    };
    const t = engine ? engine.playhead : 0;
    for (const a of state.annotations) {
      if (a.strokes?.length && Math.abs((a.time || 0) - t) <= 1.2) drawList(a.strokes, 'rgba(239,68,68,0.92)', 5);
    }
    if (state.draftStrokes.length) drawList(state.draftStrokes, '#ff3b30', 6);
  }

  (() => {
    let cur = null;
    drawCanvas.addEventListener('pointerdown', (e) => {
      if (!state.drawMode) return;
      const r = drawCanvas.getBoundingClientRect();
      cur = [{ x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }];
      state.draftStrokes.push(cur);
      drawCanvas.setPointerCapture(e.pointerId);
      renderDrawCanvas();
    });
    drawCanvas.addEventListener('pointermove', (e) => {
      if (!cur) return;
      const r = drawCanvas.getBoundingClientRect();
      cur.push({ x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
      renderDrawCanvas();
    });
    drawCanvas.addEventListener('pointerup', () => { cur = null; $('drawPopInput').focus(); });
  })();

  function saveDrawingAnnotation() {
    const text = $('drawPopInput').value.trim();
    if (!text && state.draftStrokes.length === 0) { toast('画个圈或写一句意见再保存'); return; }
    state.annotations.push({
      id: `ann_${Date.now()}`,
      time: Number((engine ? engine.playhead : 0).toFixed(2)),
      text: text || '（红圈标记位置）',
      strokes: clone(state.draftStrokes),
      createdAt: new Date().toISOString(),
    });
    setDrawMode(false);
    commit('添加画面画圈标注', true);
  }

  $('btnModeDraw').addEventListener('click', () => setDrawMode(!state.drawMode));
  $('btnClearStrokes').addEventListener('click', () => { state.draftStrokes = []; renderDrawCanvas(); });
  $('btnDrawCancel').addEventListener('click', () => setDrawMode(false));
  $('btnDrawSave').addEventListener('click', saveDrawingAnnotation);
  $('drawPopInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveDrawingAnnotation(); }
    if (e.key === 'Escape') setDrawMode(false);
  });

  // =========================================================================
  // 6. MULTI-TRACK TIMELINE (With Live Ripple Trim, V-Hide Visuals, Tooltips!)
  // =========================================================================
  function renderTimeline() {
    const tracks = state.tracks || [];
    const dur = Math.max(engine ? engine.duration : 177, 10);
    const pps = state.pxPerSec;
    const totalW = Math.max($('tlScroll').clientWidth, Math.ceil(dur * pps) + 120);
    $('tlCanvas').style.width = `${totalW}px`;

    $('tlHeadersList').innerHTML = tracks.map((t) => {
      const visOff = t.visible === false;
      const mutOff = t.muted === true;
      const lckOn = t.locked === true;
      return `
        <div class="tl-track-hdr${visOff ? ' is-hidden' : ''}">
          <div class="tl-track-meta">
            <div class="tl-track-hdr-top"><span class="tl-track-dot" style="background:${t.color}"></span><span>${esc(t.name)}</span></div>
            <div class="tl-track-sub">${esc(t.badge)} · ${t.clips.length}段</div>
          </div>
          <div class="tl-track-btns">
            ${t.kind !== 'audio' ? `<button class="trk-btn${visOff ? ' off' : ''}" data-trk-act="vis" data-trk-id="${t.id}" data-tip-title="隐藏/显示整条轨道" data-tip-desc="一键关闭或打开「${esc(t.name)}」这一整层的画面显示（如果只想藏单个片段，请选中那个片段按 V 键）。">${visOff ? '🚫' : '👁'}</button>` : ''}
            <button class="trk-btn${mutOff ? ' off' : ''}" data-trk-act="mute" data-trk-id="${t.id}" data-tip-title="静音/恢复整条轨道" data-tip-desc="关闭或打开「${esc(t.name)}」这一整层的声音。">${mutOff ? '🔇' : '🔊'}</button>
            <button class="trk-btn${lckOn ? ' locked' : ''}" data-trk-act="lock" data-trk-id="${t.id}" data-tip-title="锁定/解锁轨道" data-tip-desc="锁住「${esc(t.name)}」防止手滑误拖或误删，开启全轨跟随时锁住的轨也会保持不动。">${lckOn ? '🔒' : '🔓'}</button>
          </div>
        </div>
      `;
    }).join('');

    const step = pps >= 50 ? 2 : pps >= 25 ? 5 : pps >= 12 ? 10 : 15;
    let rulerHtml = '';
    for (let s = 0; s <= dur; s += step) {
      rulerHtml += `<div class="ruler-tick" style="left:${s * pps}px">${fmtRuler(s)}</div>`;
    }
    state.annotations.forEach((a) => {
      rulerHtml += `<div class="ruler-ann-dot" style="left:${(a.time || 0) * pps}px"></div>`;
    });
    $('tlRuler').innerHTML = rulerHtml;

    const cont = $('tlTracksContainer');
    cont.innerHTML = '';
    tracks.forEach((t) => {
      const lane = document.createElement('div');
      lane.className = `tl-track-lane${t.visible === false ? ' is-hidden' : ''}${t.locked ? ' is-locked' : ''}`;
      t.clips.forEach((c) => {
        const el = document.createElement('div');
        el.className = `tl-clip src-${c.source}${state.selectedClipId === c.id ? ' selected' : ''}${c.disabled ? ' disabled-clip' : ''}`;
        el.dataset.clipId = c.id;
        const leftPx = c.start * pps;
        const widthPx = Math.max(8, (c.end - c.start) * pps);
        el.style.left = `${leftPx}px`;
        el.style.width = `${widthPx}px`;

        const badge = c.disabled ? '已隐藏'
          : c.source === 'original_speech' ? '原片'
          : c.source === 'user_flash' ? '快闪'
          : c.source === 'photo' ? '样片'
          : c.source === 'bts' ? '花絮'
          : c.source === 'ai_compare' ? 'AI对比'
          : c.source === 'ai_fx' ? 'AI动效'
          : c.source === 'ai_sfx' ? 'AI音效' : 'BGM';

        el.innerHTML = `
          <div class="trim-handle left" data-trim="left"></div>
          <div class="tl-clip-top">
            ${widthPx > 42 ? `<span class="tl-src-badge">${badge}</span>` : ''}
            <span class="tl-clip-title">${esc(c.label)}</span>
          </div>
          ${widthPx > 38 ? `<div class="tl-clip-sub">${(c.end - c.start).toFixed(1)}s</div>` : ''}
          <div class="trim-handle right" data-trim="right"></div>
        `;
        lane.appendChild(el);
      });
      cont.appendChild(lane);
    });

    updatePlayheadUI(false);
  }

  function highlightSelectedClip() {
    document.querySelectorAll('.tl-clip').forEach((el) => {
      el.classList.toggle('selected', el.dataset.clipId === state.selectedClipId);
    });
  }

  $('tlHeadersList').addEventListener('click', (e) => {
    const btn = e.target.closest('.trk-btn');
    if (!btn) return;
    const trk = state.tracks.find((t) => t.id === btn.dataset.trkId);
    if (!trk) return;
    const act = btn.dataset.trkAct;
    if (act === 'vis') { trk.visible = trk.visible === false ? true : false; commit(`${trk.visible ? '显示' : '隐藏'}轨道「${trk.name}」`, true); }
    else if (act === 'mute') { trk.muted = !trk.muted; commit(`${trk.muted ? '静音' : '恢复声音'}轨道「${trk.name}」`, true); }
    else if (act === 'lock') { trk.locked = !trk.locked; commit(`${trk.locked ? '锁定' : '解锁'}轨道「${trk.name}」`, true); }
  });

  function snapTime(rawSec, excludeClipId) {
    if (!$('chkSnap').checked) return { val: rawSec, snapped: false };
    const threshSec = 8 / state.pxPerSec;
    const targets = [0, engine ? engine.playhead : 0];
    for (const t of state.tracks) {
      for (const c of t.clips) {
        if (c.id === excludeClipId) continue;
        targets.push(c.start, c.end);
      }
    }
    let best = rawSec, bestDiff = threshSec + 1, snapped = false;
    for (const tg of targets) {
      const diff = Math.abs(rawSec - tg);
      if (diff <= threshSec && diff < bestDiff) { best = tg; bestDiff = diff; snapped = true; }
    }
    return { val: best, snapped };
  }

  // LIVE Clip Move & Ripple-Aware Trim!
  (() => {
    let drag = null;
    $('tlTracksContainer').addEventListener('pointerdown', (e) => {
      const clipEl = e.target.closest('.tl-clip');
      if (!clipEl) return;
      const found = findClip(clipEl.dataset.clipId);
      if (!found) return;
      selectClip(found.clip.id, false);
      if (found.track.locked) { toast('该轨道已锁定'); return; }

      drag = {
        clipId: found.clip.id,
        trackId: found.track.id,
        mode: e.target.dataset.trim || 'move',
        startX: e.clientX,
        baseTracks: clone(state.tracks),
        initStart: found.clip.start,
        initEnd: found.clip.end,
        initSrcStart: found.clip.srcStart || 0,
        moved: false,
        clipEl,
      };
      clipEl.setPointerCapture(e.pointerId);
    });

    $('tlTracksContainer').addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dxSec = (e.clientX - drag.startX) / state.pxPerSec;
      if (!drag.moved && Math.abs(dxSec) < 3 / state.pxPerSec) return;
      drag.moved = true;

      // Restore base positions cleanly before applying incremental delta so ripple never accumulates drift!
      state.tracks = clone(drag.baseTracks);
      const found = findClip(drag.clipId);
      if (!found) return;
      const c = found.clip;
      const srcDur = c.srcDuration || 9999;
      let snapX = null;

      if (drag.mode === 'move') {
        const len = drag.initEnd - drag.initStart;
        const rawS = Math.max(0, drag.initStart + dxSec);
        const sSnap = snapTime(rawS, c.id);
        const eSnap = snapTime(rawS + len, c.id);
        let ns = rawS;
        if (sSnap.snapped) { ns = sSnap.val; snapX = ns * state.pxPerSec; }
        else if (eSnap.snapped) { ns = Math.max(0, eSnap.val - len); snapX = (ns + len) * state.pxPerSec; }
        c.start = Number(ns.toFixed(3));
        c.end = Number((ns + len).toFixed(3));
      } else if (drag.mode === 'left') {
        const minStart = Math.max(0, drag.initStart - drag.initSrcStart);
        const maxStart = drag.initEnd - 0.12;
        const rawS = Math.max(minStart, Math.min(maxStart, drag.initStart + dxSec));
        const sSnap = snapTime(rawS, c.id);
        const ns = Math.max(minStart, Math.min(maxStart, sSnap.snapped ? sSnap.val : rawS));
        if (sSnap.snapped) snapX = ns * state.pxPerSec;
        const delta = ns - drag.initStart;
        c.srcStart = Number(Math.max(0, drag.initSrcStart + delta).toFixed(3));
        if (getRippleMode() !== 'off') {
          // Ripple-trim left: clip stays anchored at initStart, end shortens/lengthens, downstream clips follow!
          c.start = drag.initStart;
          c.end = Number((drag.initEnd - delta).toFixed(3));
          applyRippleFromBase(drag.baseTracks, drag.trackId, drag.initEnd, -delta, c.id);
        } else {
          c.start = Number(ns.toFixed(3));
        }
      } else if (drag.mode === 'right') {
        const minEnd = drag.initStart + 0.12;
        const maxEnd = drag.initStart + Math.max(0.2, srcDur - (c.srcStart || 0));
        const rawE = Math.max(minEnd, Math.min(maxEnd, drag.initEnd + dxSec));
        const eSnap = snapTime(rawE, c.id);
        const ne = Math.max(minEnd, Math.min(maxEnd, eSnap.snapped ? eSnap.val : rawE));
        if (eSnap.snapped) snapX = ne * state.pxPerSec;
        const delta = ne - drag.initEnd;
        c.end = Number(ne.toFixed(3));
        // REAL-TIME RIPPLE ON TRIM RIGHT! Downstream clips slide live as you shorten/extend!
        applyRippleFromBase(drag.baseTracks, drag.trackId, drag.initEnd, delta, c.id);
      }

      const sl = $('snapLine');
      if (snapX !== null) { sl.style.left = `${snapX}px`; sl.classList.remove('hidden'); }
      else sl.classList.add('hidden');

      // Update ALL clip DOM boxes live (fast direct position update without destroying captured pointer!)
      const pps = state.pxPerSec;
      for (const trk of state.tracks) {
        for (const item of trk.clips) {
          const dom = $('tlTracksContainer').querySelector(`.tl-clip[data-clip-id="${item.id}"]`);
          if (dom) {
            dom.style.left = `${item.start * pps}px`;
            dom.style.width = `${Math.max(8, (item.end - item.start) * pps)}px`;
          }
        }
      }

      if (engine) {
        engine.tracks = state.tracks;
        engine.refreshLive();
      }
      renderInspector();
      updateStageHud();
    });

    $('tlTracksContainer').addEventListener('pointerup', () => {
      $('snapLine').classList.add('hidden');
      if (!drag) return;
      const { clipId, mode, moved } = drag;
      drag = null;
      const found = findClip(clipId);
      if (moved && found) {
        const verb = mode === 'move' ? '移动' : (getRippleMode() !== 'off' ? '联动修剪' : '独立修剪');
        commit(`${verb}「${found.clip.label.slice(0, 10)}」`, false);
      } else if (found) {
        if (engine && (engine.playhead < found.clip.start || engine.playhead >= found.clip.end)) {
          engine.seek(found.clip.start + 0.02);
        }
      }
    });
  })();

  // Ruler & Playhead Scrubbing + Cmd/Alt Wheel Zoom
  (() => {
    let scrubbing = false;
    function scrubAt(clientX) {
      const rect = $('tlCanvas').getBoundingClientRect();
      if (engine) engine.seek(Math.max(0, (clientX - rect.left) / state.pxPerSec));
    }
    $('tlRuler').addEventListener('pointerdown', (e) => { scrubbing = true; if (engine) engine.pause(); scrubAt(e.clientX); $('tlRuler').setPointerCapture(e.pointerId); });
    $('tlRuler').addEventListener('pointermove', (e) => { if (scrubbing) scrubAt(e.clientX); });
    $('tlRuler').addEventListener('pointerup', () => { scrubbing = false; });

    const phHead = $('tlPlayhead').querySelector('.tl-playhead-head');
    phHead.addEventListener('pointerdown', (e) => { e.stopPropagation(); scrubbing = true; if (engine) engine.pause(); phHead.setPointerCapture(e.pointerId); });
    phHead.addEventListener('pointermove', (e) => { if (scrubbing) scrubAt(e.clientX); });
    phHead.addEventListener('pointerup', () => { scrubbing = false; });

    $('tlScroll').addEventListener('wheel', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) {
        e.preventDefault();
        setZoom(state.pxPerSec * (e.deltaY < 0 ? 1.15 : 0.87));
      }
    }, { passive: false });
  })();

  function updatePlayheadUI(autoFollow = true) {
    const t = engine ? engine.playhead : 0;
    const d = engine ? engine.duration : 0;
    $('tcCurrent').textContent = fmtTc(t);
    $('tcDuration').textContent = fmtTc(d);
    const x = t * state.pxPerSec;
    $('tlPlayhead').style.left = `${x}px`;
    if (autoFollow && $('chkFollow').checked && engine && engine.playing) {
      const sc = $('tlScroll');
      if (x < sc.scrollLeft + 40 || x > sc.scrollLeft + sc.clientWidth - 90) {
        sc.scrollLeft = Math.max(0, x - sc.clientWidth * 0.25);
      }
    }
    renderDrawCanvas();
    updateStageHud();
  }

  function updateStageHud() {
    const t = engine ? engine.playhead : 0;
    const activeNames = [];
    for (const kind of ['fx', 'broll', 'main']) {
      const trk = state.tracks.find((x) => x.kind === kind);
      if (!trk || trk.visible === false) continue;
      const c = trk.clips.find((x) => !x.disabled && t >= x.start && t < x.end);
      if (c) activeNames.push(c.sourceLabel);
    }
    $('stageHud').textContent = activeNames.length ? `实时合成: ${activeNames.join(' + ')}` : '当前为黑屏空档';
  }

  // =========================================================================
  // 7. RIGHT LIVE AUTO-DIFF + RED-CIRCLE LIST
  // =========================================================================
  function renderChangesList() {
    const items = [];
    if (state.baseline) {
      const baseMap = new Map();
      for (const t of state.baseline.tracks) for (const c of t.clips) baseMap.set(c.id, { ...c, trackName: t.name });
      const curMap = new Map();
      for (const t of state.tracks) {
        if (t.visible === false) items.push({ kind: 'trk', time: 0, tag: '👁 隐藏轨道', title: t.name, body: '整轨已隐藏' });
        if (t.muted === true) items.push({ kind: 'trk', time: 0, tag: '🔇 静音轨道', title: t.name, body: '整轨已静音' });
        for (const c of t.clips) curMap.set(c.id, { ...c, trackName: t.name });
      }
      for (const [id, bc] of baseMap.entries()) {
        if (!curMap.has(id)) {
          const kids = [...curMap.values()].filter((x) => x.id.startsWith(id + '_s'));
          items.push({
            kind: 'clip', id: kids[0]?.id || null, time: bc.start,
            tag: kids.length ? '✂️ 已分割' : '🗑 已删除',
            title: `[${bc.trackName}] ${bc.label}`,
            body: kids.length ? `保留为 ${kids.map((k) => `${fmtTc(k.start)}~${fmtTc(k.end)}`).join(' + ')}` : `原 ${fmtTc(bc.start)}~${fmtTc(bc.end)} 已移除`,
          });
        }
      }
      const pureShiftGroups = new Map(); // deltaKey -> count
      for (const [id, cc] of curMap.entries()) {
        const bc = baseMap.get(id);
        if (!bc) continue;
        const dStart = Number((cc.start - bc.start).toFixed(2));
        const dEnd = Number((cc.end - bc.end).toFixed(2));
        const durChanged = Math.abs((cc.end - cc.start) - (bc.end - bc.start)) >= 0.03;
        const bt = bc.transform || { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
        const ct = cc.transform || { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
        const trChanged = Math.abs(ct.xPct - bt.xPct) >= 0.3 || Math.abs(ct.yPct - bt.yPct) >= 0.3 || Math.abs(ct.scale - bt.scale) >= 0.02 || Math.abs(ct.opacity - bt.opacity) >= 0.02;
        const volChanged = Math.abs((cc.volume ?? 1) - (bc.volume ?? 1)) >= 0.03;
        const disChanged = Boolean(cc.disabled) !== Boolean(bc.disabled);
        const memoChanged = Boolean(cc.memo);
        // Group bulk downstream ripple shifts so the sidebar stays ultra-clean!
        if (!durChanged && !trChanged && !volChanged && !disChanged && !memoChanged && Math.abs(dStart) >= 0.03 && Math.abs(dStart - dEnd) < 0.04) {
          const key = `${dStart > 0 ? '+' : ''}${dStart.toFixed(2)}s`;
          if (!pureShiftGroups.has(key)) pureShiftGroups.set(key, { count: 0, firstTime: cc.start, sample: cc, id });
          const g = pureShiftGroups.get(key);
          g.count += 1;
          if (cc.start < g.firstTime) { g.firstTime = cc.start; g.sample = cc; g.id = id; }
          continue;
        }
        const diffs = [];
        if (disChanged) diffs.push(cc.disabled ? '已隐藏(V键停用)' : '重新启用');
        if (Math.abs(dStart) >= 0.03 || Math.abs(dEnd) >= 0.03) {
          diffs.push(`${fmtTc(bc.start)}~${fmtTc(bc.end)} → ${fmtTc(cc.start)}~${fmtTc(cc.end)}`);
        }
        if (trChanged) diffs.push(`变换 x:${ct.xPct}% y:${ct.yPct}% 缩放:${Math.round(ct.scale * 100)}%`);
        if (volChanged) diffs.push(`音量 ${Math.round((cc.volume ?? 1) * 100)}%`);
        if (memoChanged) diffs.push(`备注：${cc.memo}`);
        if (diffs.length) {
          items.push({ kind: 'clip', id, time: cc.start, tag: cc.disabled ? '👁 已隐藏' : '⚡ 实时改动', title: `[${cc.trackName}] ${cc.label}`, body: diffs.join('；') });
        }
      }
      for (const [deltaKey, g] of pureShiftGroups.entries()) {
        if (g.count <= 2) {
          items.push({ kind: 'clip', id: g.id, time: g.firstTime, tag: '↔ 位置移动', title: `[${g.sample.trackName}] ${g.sample.label}`, body: `整体平移 ${deltaKey}` });
        } else {
          items.push({ kind: 'trk', time: g.firstTime, tag: '🌊 联动平移', title: `后续 ${g.count} 个片段已同步跟随`, body: `从 ${fmtTc(g.firstTime)} 起整体平移 ${deltaKey}（精确时间码已写入工程）` });
        }
      }
    }

    state.annotations.forEach((a) => {
      items.push({ kind: 'ann', id: a.id, time: a.time || 0, tag: '✏️ 画圈标注', title: a.text, body: a.strokes?.length ? `含 ${a.strokes.length} 笔红圈（点此跳转显示）` : '纯文字意见' });
    });

    items.sort((a, b) => a.time - b.time);
    $('changesCount').textContent = String(items.length);
    $('diffBadge').textContent = String(items.length);
    $('diffBadge').classList.toggle('hidden', items.length === 0);

    const list = $('changesList');
    if (items.length === 0) {
      list.innerHTML = `
        <div class="guide-card">
          <h4>上手提示（鼠标停在任意按钮上都有大白话注释）</h4>
          <p><strong>1. 单段隐藏对比（V 键）</strong>：点中任意动效或样片按 <code>V</code>（或点「隐藏/显示」），只藏这一个片段方便对比，再按 <code>V</code> 恢复。</p>
          <p><strong>2. 剪短后面自动跟移</strong>：底部「后续跟随」默认<strong>全轨一起跟随</strong>，把口播剪短时后面所有轨道一起前移不错位；不需要就切「独立剪」。</p>
          <p><strong>3. 双向同步给 AI</strong>：所有剪短、隐藏、挪位、画红圈都会自动汇总在这里，直接叫我读取就能按单出下一版或剪映草稿。</p>
        </div>
      `;
      return;
    }

    list.innerHTML = items.map((it) => `
      <div class="change-item${it.kind === 'ann' ? ' draw-ann' : ''}" data-kind="${it.kind}" data-id="${esc(it.id || '')}" data-time="${it.time}">
        <div class="change-top"><span class="change-tc">${fmtTc(it.time)}</span><span class="change-tag">${esc(it.tag)}</span></div>
        <div class="change-body"><strong>${esc(it.title)}</strong><br/>${esc(it.body)}</div>
        ${it.kind === 'ann' ? `<div class="change-foot"><span>点击跳转到该帧看红圈</span><button data-del-ann="${esc(it.id)}">删除</button></div>` : ''}
      </div>
    `).join('');
  }

  $('changesList').addEventListener('click', (e) => {
    const delAnn = e.target.closest('button[data-del-ann]');
    if (delAnn) {
      e.stopPropagation();
      state.annotations = state.annotations.filter((a) => a.id !== delAnn.dataset.delAnn);
      commit('删除画圈标注', true);
      return;
    }
    const card = e.target.closest('.change-item');
    if (!card || !engine) return;
    engine.pause();
    engine.seek(parseFloat(card.dataset.time) || 0);
    if (card.dataset.kind === 'clip' && card.dataset.id) selectClip(card.dataset.id, false);
  });

  // =========================================================================
  // 8. GLOBAL CONTROLS, SHORTCUTS & MODALS
  // =========================================================================
  $('btnPlay').addEventListener('click', () => engine && engine.togglePlay());
  $('btnBack1s').addEventListener('click', () => { if (engine) { engine.pause(); engine.seek(engine.playhead - 1); } });
  $('btnFwd1s').addEventListener('click', () => { if (engine) { engine.pause(); engine.seek(engine.playhead + 1); } });
  $('btnPrevFrame').addEventListener('click', () => { if (engine) { engine.pause(); engine.seek(engine.playhead - 1 / state.fps); } });
  $('btnNextFrame').addEventListener('click', () => { if (engine) { engine.pause(); engine.seek(engine.playhead + 1 / state.fps); } });
  $('speedSelect').addEventListener('change', (e) => engine && engine.setRate(parseFloat(e.target.value)));

  $('btnToolToggleDisable').addEventListener('click', toggleDisableSelectedClip);
  $('btnToolSplit').addEventListener('click', splitAtPlayhead);
  $('btnToolTrimLeft').addEventListener('click', trimStartToPlayhead);
  $('btnToolTrimRight').addEventListener('click', trimEndToPlayhead);
  $('btnToolDelete').addEventListener('click', deleteSelectedClip);
  $('btnUndo').addEventListener('click', undo);
  $('btnRedo').addEventListener('click', redo);

  $('btnResetAll').addEventListener('click', async () => {
    if (!state.baseline) return;
    if (!confirm('确定放弃所有改动，恢复到原始多轨版本吗？')) return;
    await fetch(`/api/projects/${encodeURIComponent(state.slug)}/reset`, { method: 'POST' });
    state.tracks = clone(state.baseline.tracks);
    state.annotations = [];
    state.selectedClipId = null;
    resetHistory();
    syncEngineAndUI();
    toast('已恢复到原始多轨版本');
  });

  function setZoom(pps) {
    state.pxPerSec = Math.max(6, Math.min(80, pps));
    $('tlZoom').value = String(Math.round(state.pxPerSec));
    renderTimeline();
  }
  $('tlZoom').addEventListener('input', (e) => setZoom(parseFloat(e.target.value)));
  $('btnZoomIn').addEventListener('click', () => setZoom(state.pxPerSec * 1.35));
  $('btnZoomOut').addEventListener('click', () => setZoom(state.pxPerSec / 1.35));
  $('btnZoomFit').addEventListener('click', () => setZoom(Math.max(300, $('tlScroll').clientWidth - 24) / Math.max(10, engine ? engine.duration : 177)));

  $('btnToggleSafeZone').addEventListener('click', () => { state.safeZoneExpanded = !state.safeZoneExpanded; updateSafeZoneAccordion(); });
  ['ovDouyin', 'ovXhs', 'ovShipinhao', 'ovBili', 'ovFraming', 'ovOpacity'].forEach((id) => {
    $(id).addEventListener('input', renderOverlays);
    $(id).addEventListener('change', renderOverlays);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      if (['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
    const k = e.key.toLowerCase();
    if (e.code === 'Space') { e.preventDefault(); engine && engine.togglePlay(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); if (engine) { engine.pause(); engine.seek(engine.playhead - (e.shiftKey ? 1 : 1 / state.fps)); } }
    else if (e.key === 'ArrowRight') { e.preventDefault(); if (engine) { engine.pause(); engine.seek(engine.playhead + (e.shiftKey ? 1 : 1 / state.fps)); } }
    else if (k === 'v' || (e.shiftKey && k === 'e')) { e.preventDefault(); toggleDisableSelectedClip(); }
    else if (k === 'b') { e.preventDefault(); splitAtPlayhead(); }
    else if (k === 'q') { e.preventDefault(); trimStartToPlayhead(); }
    else if (k === 'w') { e.preventDefault(); trimEndToPlayhead(); }
    else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); deleteSelectedClip(); }
    else if (k === 'd') { e.preventDefault(); setDrawMode(!state.drawMode); }
    else if (e.key === 'Escape' && state.drawMode) setDrawMode(false);
  });

  const openModal = (id) => $(id).classList.remove('hidden');
  const closeModal = (id) => $(id).classList.add('hidden');
  document.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', () => closeModal(el.dataset.close)));

  $('btnQr').addEventListener('click', () => {
    if (!state.info) return;
    $('lanUrlText').textContent = state.info.lanUrl;
    $('qrImg').src = `/api/qr.svg?text=${encodeURIComponent(state.info.lanUrl)}`;
    openModal('modalQr');
  });
  $('btnCopyLan').addEventListener('click', async () => { await navigator.clipboard.writeText($('lanUrlText').textContent); toast('已复制局域网链接'); });
  $('btnGuides').addEventListener('click', () => openModal('modalGuides'));
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      $('guideImg').src = btn.dataset.guide;
    });
  });
  $('btnExport').addEventListener('click', async () => {
    const res = await fetch(`/api/projects/${encodeURIComponent(state.slug)}/brief`);
    $('briefPreview').value = await res.text();
    openModal('modalExport');
  });
  $('btnCopyBrief').addEventListener('click', async () => { await navigator.clipboard.writeText($('briefPreview').value); toast('已复制改动清单'); });

  async function loadProject(slug) {
    state.slug = slug;
    const res = await fetch(`/api/projects/${encodeURIComponent(slug)}/state`);
    const data = await res.json();
    state.baseline = data.baseline;
    state.tracks = data.tracks || [];
    state.annotations = data.annotations || [];
    state.fps = data.baseline.fps || 50;
    state.selectedClipId = null;

    if (!engine) {
      engine = new window.MultiTrackEngine($('compositorMount'), (t, playing) => {
        $('btnPlay').textContent = playing ? '❚❚' : '▶';
        updatePlayheadUI(true);
      });
    }
    engine.setTracks(state.tracks, data.baseline.duration || 177.24);
    resetHistory();
    renderTimeline();
    renderInspector();
    renderChangesList();
    engine.seek(0);
  }

  $('projectSelect').addEventListener('change', (e) => loadProject(e.target.value));

  async function init() {
    initRichTooltips();
    renderOverlays();
    const res = await fetch('/api/info');
    state.info = await res.json();
    $('projectSelect').innerHTML = (state.info.projects || []).map((p) => `<option value="${esc(p.slug)}">${esc(p.title)}</option>`).join('');
    if (state.info.projects.length > 0) await loadProject(state.info.projects[0].slug);
  }
  init();
})();
