/**
 * Ring 0: Real-Time Multi-Track Compositor & Master Clock Engine
 * Modeled after OpenCut / Shotcut / CapCut Web:
 * - Single high-precision Master Clock (`performance.now()` anchor-and-integrate)
 * - Evaluates EVERY track live at `playhead` on every animation frame (60fps)
 * - Dedicated ping-pong video slot pool per visual layer with 2.5s lookahead preloading
 *   -> Moving, trimming, splitting, deleting, or hiding ANY clip updates the viewport IMMEDIATELY!
 * - Gaps on Main + B-Roll show REAL black & silence (zero baked fake preview!)
 * - Web Audio API sample-accurate engine for independent audio tracks (BGM / Piano SFX)
 */

class MultiTrackEngine {
  constructor(stageContainer, onTick) {
    this.stage = stageContainer;
    this.onTick = onTick || (() => {});

    this.tracks = [];
    this.duration = 177.0;
    this.playhead = 0.0;
    this.playing = false;
    this.playbackRate = 1.0;

    this._anchorWall = 0;
    this._anchorMedia = 0;
    this._rafId = null;

    // Web Audio API context & decoded buffer cache for audio tracks
    this.audioCtx = null;
    this.audioBuffers = new Map(); // url -> AudioBuffer
    this.activeAudioNodes = new Map(); // clipId -> { src, gain, clipStart, trackId }

    // Create 3 composited visual layer groups (bottom -> top: main -> broll -> fx)
    this.slots = {
      main: [this._makeVideoSlot('layer-main', 1), this._makeVideoSlot('layer-main', 1)],
      broll: [this._makeVideoSlot('layer-broll', 2), this._makeVideoSlot('layer-broll', 2)],
      fx: [this._makeVideoSlot('layer-fx', 3), this._makeVideoSlot('layer-fx', 3)],
    };
    this._activeSlotByLayer = { main: null, broll: null, fx: null };
    this._preloadedUrlBySlot = new WeakMap();
    this._lastSyncWall = 0;
  }

  _makeVideoSlot(cls, zIndex) {
    const v = document.createElement('video');
    v.className = `comp-video ${cls}`;
    v.style.zIndex = String(zIndex);
    v.style.opacity = '0';
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.preload = 'auto';
    v.crossOrigin = 'anonymous';
    this.stage.appendChild(v);
    return { el: v, url: '', clipId: null };
  }

  setTracks(tracks, duration) {
    this.tracks = tracks || [];
    this.duration = Math.max(1, duration || this._calcMaxEnd());
    this._preloadAudioTracks();
    this.renderFrame(true);
    if (this.playing) this._syncAudio(true);
  }

  _calcMaxEnd() {
    let m = 10;
    for (const t of this.tracks) {
      for (const c of (t.clips || [])) {
        if (c.end > m) m = c.end;
      }
    }
    return m;
  }

  _ensureAudioCtx() {
    if (!this.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.audioCtx = new AC();
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
  }

  async _preloadAudioTracks() {
    const urls = new Set();
    for (const t of this.tracks) {
      if (t.kind === 'audio') {
        for (const c of (t.clips || [])) {
          if (c.mediaUrl) urls.add(c.mediaUrl);
        }
      }
    }
    for (const url of urls) {
      if (this.audioBuffers.has(url)) continue;
      this.audioBuffers.set(url, 'loading');
      try {
        const res = await fetch(url);
        const arr = await res.arrayBuffer();
        const tmpCtx = this.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        if (!this.audioCtx) this.audioCtx = tmpCtx;
        const buf = await tmpCtx.decodeAudioData(arr);
        this.audioBuffers.set(url, buf);
        if (this.playing) this._syncAudio(true);
      } catch (err) {
        this.audioBuffers.delete(url);
        console.warn('Audio decode failed:', url, err);
      }
    }
  }

  play() {
    if (this.playing) return;
    if (this.playhead >= this.duration - 0.04) this.playhead = 0;
    this._ensureAudioCtx();
    this.playing = true;
    this._anchorWall = performance.now();
    this._anchorMedia = this.playhead;
    this.renderFrame(true);
    this._syncAudio(true);
    this._loop();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = null;
    this._pauseAllVideos();
    this._stopAllAudio();
    this.onTick(this.playhead, false);
  }

  togglePlay() {
    if (this.playing) this.pause(); else this.play();
  }

  setRate(rate) {
    const wasPlaying = this.playing;
    if (wasPlaying) {
      this.playhead = this._computePlayhead();
      this._anchorWall = performance.now();
      this._anchorMedia = this.playhead;
    }
    this.playbackRate = rate;
    for (const layer of ['main', 'broll', 'fx']) {
      for (const s of this.slots[layer]) s.el.playbackRate = rate;
    }
    if (wasPlaying) this._syncAudio(true);
  }

  seek(sec) {
    const clamped = Math.max(0, Math.min(this.duration, sec));
    this.playhead = clamped;
    this._anchorWall = performance.now();
    this._anchorMedia = clamped;
    this.renderFrame(true);
    if (this.playing) this._syncAudio(true);
    this.onTick(this.playhead, this.playing);
  }

  /** Force immediate live preview refresh after ANY timeline mutation (drag/trim/split/delete/hide/mute)! */
  refreshLive() {
    this.duration = Math.max(5, this._calcMaxEnd());
    if (this.playhead > this.duration) this.playhead = this.duration;
    this.renderFrame(true);
    if (this.playing) this._syncAudio(true);
    this.onTick(this.playhead, this.playing);
  }

  _computePlayhead() {
    if (!this.playing) return this.playhead;
    return this._anchorMedia + ((performance.now() - this._anchorWall) / 1000) * this.playbackRate;
  }

  _loop() {
    if (!this.playing) return;
    const t = this._computePlayhead();
    if (t >= this.duration) {
      this.playhead = this.duration;
      this.pause();
      this.renderFrame(true);
      return;
    }
    this.playhead = t;
    this.renderFrame(false);
    this._syncAudio(false);
    this.onTick(this.playhead, true);
    this._rafId = requestAnimationFrame(() => this._loop());
  }

  _pauseAllVideos() {
    for (const layer of ['main', 'broll', 'fx']) {
      for (const s of this.slots[layer]) {
        if (!s.el.paused) s.el.pause();
      }
    }
  }

  _findClipAt(track, t) {
    if (!track || track.visible === false) return null;
    for (const c of (track.clips || [])) {
      if (c.disabled) continue;
      if (t >= c.start && t < c.end) return c;
    }
    return null;
  }

  _findNextClip(track, t) {
    if (!track || track.visible === false) return null;
    let best = null;
    for (const c of (track.clips || [])) {
      if (c.disabled) continue;
      if (c.start > t && c.start <= t + 2.8) {
        if (!best || c.start < best.start) best = c;
      }
    }
    return best;
  }

  renderFrame(forceSeek = false) {
    const t = this.playhead;
    const layerKinds = ['main', 'broll', 'fx'];
    const activeClips = {};

    for (const kind of layerKinds) {
      const track = this.tracks.find((tr) => tr.kind === kind);
      const activeClip = this._findClipAt(track, t);
      const nextClip = this._findNextClip(track, t);
      activeClips[kind] = activeClip;

      const pair = this.slots[kind];
      if (!activeClip) {
        // GAP OR HIDDEN TRACK -> Hide & pause both slots IMMEDIATELY!
        for (const s of pair) {
          s.el.style.opacity = '0';
          s.el.style.pointerEvents = 'none';
          if (!s.el.paused) s.el.pause();
          s.clipId = null;
        }
        this._activeSlotByLayer[kind] = null;
        // Still preload upcoming clip on slot[0] if idle
        if (nextClip && nextClip.mediaUrl && pair[0].url !== nextClip.mediaUrl) {
          this._loadIntoSlot(pair[0], nextClip.mediaUrl, nextClip.srcStart || 0);
        }
        continue;
      }

      // Pick the slot that ALREADY holds this clip's mediaUrl (zero reload!)
      let slot = pair.find((s) => s.url === activeClip.mediaUrl);
      if (!slot) {
        // Prefer the inactive slot so we don't thrash
        slot = pair.find((s) => s !== this._activeSlotByLayer[kind]) || pair[0];
        this._loadIntoSlot(slot, activeClip.mediaUrl, (activeClip.srcStart || 0) + (t - activeClip.start));
      }
      const other = pair.find((s) => s !== slot);

      // Hide & pause the other slot; use it to lookahead-preload the NEXT clip!
      if (other) {
        other.el.style.opacity = '0';
        if (!other.el.paused) other.el.pause();
        other.clipId = null;
        if (nextClip && nextClip.mediaUrl && nextClip.mediaUrl !== activeClip.mediaUrl && other.url !== nextClip.mediaUrl) {
          this._loadIntoSlot(other, nextClip.mediaUrl, nextClip.srcStart || 0);
        }
      }

      // Apply REAL transform (xPct, yPct, scale, opacity) & audio volume/mute!
      const tr = activeClip.transform || { xPct: 0, yPct: 0, scale: 1, opacity: 1 };
      slot.el.style.opacity = String(tr.opacity ?? 1);
      slot.el.style.transform = `translate(${tr.xPct || 0}%, ${tr.yPct || 0}%) scale(${tr.scale ?? 1})`;
      slot.el.playbackRate = this.playbackRate;

      const effectiveVol = (track && track.muted) ? 0 : Math.max(0, Math.min(1, activeClip.volume ?? 1));
      slot.el.muted = effectiveVol <= 0.001;
      slot.el.volume = effectiveVol;

      // Sync source media time accurately!
      const targetSrcTime = Math.max(0, (activeClip.srcStart || 0) + (t - activeClip.start));
      const clipChanged = slot.clipId !== activeClip.id;
      slot.clipId = activeClip.id;
      this._activeSlotByLayer[kind] = slot;

      const drift = Math.abs((slot.el.currentTime || 0) - targetSrcTime);
      if (forceSeek || clipChanged || !this.playing) {
        if (slot.el.readyState >= 1) {
          if (drift > 0.03) {
            try { slot.el.currentTime = targetSrcTime; } catch {}
          }
        } else {
          slot.el.dataset.pendingSeek = String(targetSrcTime);
        }
      } else if (drift > 0.16 && slot.el.readyState >= 2) {
        try { slot.el.currentTime = targetSrcTime; } catch {}
      }

      if (this.playing) {
        if (slot.el.paused && slot.el.readyState >= 2) {
          slot.el.play().catch(() => {});
        }
      } else {
        if (!slot.el.paused) slot.el.pause();
      }
    }

    return activeClips;
  }

  _loadIntoSlot(slot, url, initialSeek) {
    slot.url = url;
    slot.el.dataset.pendingSeek = String(initialSeek || 0);
    slot.el.src = url;
    slot.el.onloadedmetadata = () => {
      const ps = parseFloat(slot.el.dataset.pendingSeek || '0');
      if (!isNaN(ps) && ps > 0) {
        try { slot.el.currentTime = Math.min(ps, Math.max(0, (slot.el.duration || ps) - 0.02)); } catch {}
      }
      if (this.playing && this._activeSlotByLayer && Object.values(this._activeSlotByLayer).includes(slot)) {
        slot.el.play().catch(() => {});
      }
    };
    slot.el.load();
  }

  // =========================================================================
  // Web Audio Sample-Accurate Multi-Track Audio Engine (BGM & Independent SFX)
  // =========================================================================
  _stopAllAudio() {
    for (const node of this.activeAudioNodes.values()) {
      try { node.src.stop(); } catch {}
      try { node.src.disconnect(); } catch {}
      try { node.gain.disconnect(); } catch {}
    }
    this.activeAudioNodes.clear();
  }

  _syncAudio(forceRestart = false) {
    if (!this.playing || !this.audioCtx) return;
    if (forceRestart) this._stopAllAudio();

    const t = this.playhead;
    const shouldBeActive = new Set();

    for (const track of this.tracks) {
      if (track.kind !== 'audio') continue;
      for (const c of (track.clips || [])) {
        if (c.disabled) continue;
        if (t >= c.start && t < c.end) {
          shouldBeActive.add(c.id);
          const buf = this.audioBuffers.get(c.mediaUrl);
          if (!buf || buf === 'loading') continue;
          const vol = track.muted ? 0 : Math.max(0, Math.min(2, c.volume ?? 1));

          const existing = this.activeAudioNodes.get(c.id);
          if (existing) {
            existing.gain.gain.setTargetAtTime(vol, this.audioCtx.currentTime, 0.02);
            existing.src.playbackRate.value = this.playbackRate;
            continue;
          }

          const src = this.audioCtx.createBufferSource();
          src.buffer = buf;
          src.playbackRate.value = this.playbackRate;
          const gain = this.audioCtx.createGain();
          gain.gain.value = vol;
          src.connect(gain).connect(this.audioCtx.destination);

          const offset = Math.max(0, (c.srcStart || 0) + (t - c.start));
          const remain = Math.max(0.01, c.end - t);
          if (offset < buf.duration) {
            try {
              src.start(0, offset, remain);
              this.activeAudioNodes.set(c.id, { src, gain });
            } catch {}
          }
        }
      }
    }

    // Stop any audio clip that playhead just exited
    for (const [id, node] of this.activeAudioNodes.entries()) {
      if (!shouldBeActive.has(id)) {
        try { node.src.stop(); } catch {}
        try { node.src.disconnect(); } catch {}
        try { node.gain.disconnect(); } catch {}
        this.activeAudioNodes.delete(id);
      }
    }
  }
}

window.MultiTrackEngine = MultiTrackEngine;
