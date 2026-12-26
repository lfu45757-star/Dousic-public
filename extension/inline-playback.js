// Only the desktop's first-party profile view installs this, before page scripts bind media methods.
(() => {
  if (window.top !== window || location.origin !== 'https://www.douyin.com' ||
      !/^\/user\/[\w.-]{1,160}\/?$/.test(location.pathname)) return;

  let run = null;
  const mediaSession = navigator.mediaSession;
  const sessionActions = new Map();
  const maxDuration = 359999;
  const isTime = value => Number.isFinite(value) && value >= 0;
  const isDuration = value => isTime(value) && value > 0 && value <= maxDuration;
  const validRun = requestId => run && location.href === run.source && (requestId === undefined || requestId === run.requestId);
  const playing = element => !element.paused && !element.ended && !element.muted && element.volume > 0;
  const siteSaysPlaying = row => Boolean(row?.isConnected && [...row.querySelectorAll('button,[role="button"],[aria-label],[title]')].some(node =>
    /^(?:暂停(?:音乐|播放)?|Pause(?: music)?)$/iu.test((node.getAttribute('aria-label') || node.getAttribute('title') ||
      (node.matches('button,[role="button"]') ? node.textContent : '') || '').trim())));
  const isSongMedia = element => element instanceof HTMLAudioElement ||
    (element instanceof HTMLVideoElement && (element.videoWidth === 0 || !element.isConnected ||
      !element.getClientRects().length || getComputedStyle(element).visibility === 'hidden'));

  function remember(element, expected) {
    if (!validRun() || run !== expected || run.before.has(element) ||
        !(element instanceof HTMLMediaElement) || !playing(element) || run.candidates.size >= 12) return;
    run.candidates.add(element);
  }

  function observeMethod(proto, name, after) {
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, name);
    if (typeof descriptor?.value !== 'function') return;
    const original = descriptor.value;
    try {
      Object.defineProperty(proto, name, { ...descriptor, value: function (...args) {
        const result = Reflect.apply(original, this, args);
        try { after(this, args, result); } catch { /* Observation must not affect the site's own media calls. */ }
        return result;
      } });
    } catch { /* Document playing events remain available. */ }
  }

  observeMethod(HTMLMediaElement.prototype, 'play', (element, _args, result) => {
    if (!validRun() || !(element instanceof HTMLMediaElement)) return;
    const expected = run;
    result?.then(() => remember(element, expected), () => {});
  });
  document.addEventListener('playing', event => {
    if (event.isTrusted) remember(event.target, run);
  }, true);

  const sessionPrototype = mediaSession && Object.getPrototypeOf(mediaSession);
  observeMethod(sessionPrototype, 'setActionHandler', (session, [action, handler]) => {
    if (session !== mediaSession || !['seekto', 'play', 'pause'].includes(action)) return;
    if (typeof handler === 'function') sessionActions.set(action, handler);
    else sessionActions.delete(action);
  });
  observeMethod(sessionPrototype, 'setPositionState', (session, [state]) => {
    if (session !== mediaSession || !validRun()) return;
    const { position = 0, duration, playbackRate = 1 } = state || {};
    run.clock = isDuration(duration) && isTime(position) && position <= duration && Number.isFinite(playbackRate) && playbackRate > 0
      ? { position, duration, playbackRate, at: performance.now() } : null;
  });

  function arm(source, requestId, duration, automatic = false) {
    if (location.href !== source) return false;
    const row = document.querySelector('[data-dousic-play-highlight]');
    run = { source, requestId, before: new Set([...document.querySelectorAll('audio,video')].filter(playing)),
      candidates: new Set(), selected: null, finished: false, lastDuration: 0, clock: null, lastAudible: null,
      row, originalPauseLabel: siteSaysPlaying(row), originalSession: mediaSession?.playbackState, duration,
      automatic, userPaused: false, recovered: false, pauseSince: null };
    return true;
  }

  function sample(audible, requestId, allowRecovery = true) {
    if (!validRun(requestId)) return null;
    if (!run.selected) {
      // Include a newly activated mounted element even if its player starts via autoplay rather than .play().
      for (const media of document.querySelectorAll('audio,video')) remember(media, run);
      const active = [...run.candidates].filter(media => playing(media) && media.readyState >= 2);
      let candidates = active.filter(isSongMedia);
      if (!active.length && run.automatic && allowRecovery && run.candidates.size === 1) {
        const [pending] = run.candidates;
        if (pending.paused && !pending.ended && pending.readyState >= 2 && pending.currentTime > 0 &&
            pending.currentTime < 2 && isSongMedia(pending)) candidates = [pending];
      }
      if (!candidates.length && active.length === 1 && isDuration(run.duration) &&
          Math.abs(active[0].duration - run.duration) <= Math.max(2, run.duration * .06)) candidates = active;
      if (candidates.length === 1) {
        const selection = run;
        selection.selected = candidates[0];
        selection.onEnd = event => {
          if (event.isTrusted && run === selection) selection.finished = true;
        };
        selection.selected.addEventListener('ended', selection.onEnd, { once: true, capture: true });
      }
    }
    if (run.selected) {
      const media = run.selected;
      if (run.finished) return { paused: true, ended: true, canPause: false, position: run.lastDuration,
        duration: run.lastDuration, canSeek: false };
      const measured = isDuration(media.duration) ? media.duration : 0;
      if (measured) run.lastDuration = measured;
      const earlyPause = run.automatic && allowRecovery && !run.userPaused && !media.ended && media.paused &&
        isTime(media.currentTime) && media.currentTime < Math.min(3, measured * .45 || 3);
      if (earlyPause) {
        const now = performance.now();
        run.pauseSince ??= now;
        if (!run.recovered && now - run.pauseSince >= 550) {
          run.recovered = true;
          // This is the exact media element already playing after Dousic's automatic handoff.
          // Try once; a user pause, site rejection, or navigation is never overridden.
          if (![...run.candidates].some(other => other !== media && playing(other))) media.play()?.catch(() => {});
        }
        if (now - run.pauseSince < 1900)
          return { paused: false, ended: false, buffering: true, canPause: true, position: media.currentTime, duration: measured, canSeek: false };
      } else if (!media.paused) run.pauseSince = null;
      return { paused: media.paused, ended: media.ended, canPause: true,
        buffering: !media.paused && !media.ended && media.readyState < 2,
        position: isTime(media.currentTime) ? media.currentTime : null,
        duration: measured, canSeek: measured > 0 && media.seekable.length > 0 };
    }
    if (run.clock) {
      const { position, duration, playbackRate, at } = run.clock;
      const now = performance.now();
      const paused = mediaSession.playbackState === 'paused';
      const canPause = sessionActions.has('play') && sessionActions.has('pause');
      // Follow the site's reported clock only when the hardware media session is active.
      const current = Math.min(duration, position + (now - at) * playbackRate / 1000);
      if (audible && !paused) run.lastAudible = now;
      if (run.lastAudible !== null && !paused && current >= duration && now - run.lastAudible < 2200)
        return { paused: true, ended: true, canPause: false, position: duration, duration, canSeek: false };
      if (audible || (paused && run.lastAudible !== null))
        return { paused, ended: false, canPause, position: paused ? position : current, duration, canSeek: sessionActions.has('seekto') };
    }
    const mediaActive = [...run.candidates].some(media => playing(media) && media.readyState >= 2 && media.currentTime > 0);
    const sessionActive = mediaSession?.playbackState === 'playing' && run.originalSession !== 'playing';
    if ((!run.originalPauseLabel && siteSaysPlaying(run.row)) || mediaActive || sessionActive)
      return { paused: false, ended: false, canPause: false, position: null, duration: 0, canSeek: false };
    return null;
  }

  function seek(position, requestId) {
    if (!validRun(requestId) || !isTime(position)) return false;
    if (run.selected) {
      const media = run.selected;
      if (media.ended || !isDuration(media.duration)) return false;
      const target = Math.min(position, media.duration);
      const ranges = media.seekable;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= target && target <= ranges.end(i)) {
          media.currentTime = target;
          return true;
        }
      }
      return false;
    }
    const seekHandler = sessionActions.get('seekto');
    if (!run.clock || !seekHandler) return false;
    seekHandler({ action: 'seekto', seekTime: Math.min(position, run.clock.duration) });
    return true;
  }

  function toggle(resume, requestId) {
    if (!validRun(requestId) || run.finished || run.selected?.ended) return;
    run.userPaused = !resume;
    run.pauseSince = null;
    if (!run.selected) {
      const action = resume ? 'play' : 'pause';
      if (run.clock) sessionActions.get(action)?.({ action });
      return;
    }
    if (resume && run.selected.paused) run.selected.play().catch(() => {});
    else if (!resume && !run.selected.paused) run.selected.pause();
  }

  function retire(requestId) {
    if (!validRun(requestId) || !run.selected) return false;
    const old = run.selected;
    if ([...run.candidates, ...document.querySelectorAll('audio,video')].some(media => media !== old && playing(media))) return false;
    if (!old.paused && !old.ended) old.pause();
    if (!old.paused && !old.ended) return false;
    old.removeEventListener?.('ended', run.onEnd, true);
    run = null;
    return true;
  }

  Object.defineProperty(window, '__dousicPlayback', { value: Object.freeze({ arm, sample, seek, toggle, retire }) });
})();
