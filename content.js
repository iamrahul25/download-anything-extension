// Download Anything: the panel shown on YouTube watch pages.
// Lets the user pick a part of the video using the real player, preview it,
// choose MP3 or Video + MP3, and send the download to the background worker.
// The DOM is built with createElement because YouTube enforces Trusted Types
// (innerHTML assignments throw there).

(() => {
  if (window.__ytClipLoaded) return;
  window.__ytClipLoaded = true;

  const IS_MUSIC = location.hostname === "music.youtube.com";
  const MIN_CLIP = 0.5; // seconds

  // ---------- small utilities ----------
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function fmt(t, tenths = true) {
    if (!isFinite(t)) return "--:--";
    t = Math.max(0, t);
    const hours = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    let s = t % 60;
    let sec = tenths ? s.toFixed(1).padStart(4, "0") : String(Math.floor(s)).padStart(2, "0");
    if (tenths && sec === "60.0") sec = "59.9";
    return hours ? `${hours}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
  }

  // Accepts "83", "1:23", "1:23.5", "1:02:03"
  function parseTime(str) {
    str = String(str).trim();
    if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(str)) return NaN;
    return str.split(":").reduce((acc, part) => acc * 60 + parseFloat(part), 0);
  }

  function getVideoId() {
    const u = new URL(location.href);
    if (u.pathname === "/watch") return u.searchParams.get("v");
    const m = u.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})/);
    return m ? m[1] : null;
  }

  function getPlayer() {
    return document.querySelector("#movie_player") || document.querySelector(".html5-video-player");
  }

  function getVideo() {
    const p = getPlayer();
    return (p && p.querySelector("video")) || document.querySelector("video.html5-main-video") || document.querySelector("video");
  }

  function adShowing() {
    const p = getPlayer();
    return !!(p && p.classList.contains("ad-showing"));
  }

  function getTitle() {
    const el = IS_MUSIC
      ? document.querySelector("ytmusic-player-bar .title")
      : document.querySelector("ytd-watch-metadata h1, h1.ytd-watch-metadata, #title h1");
    const t = el?.textContent?.trim();
    return t || document.title.replace(/^\(\d+\)\s*/, "").replace(/ - YouTube( Music)?$/, "");
  }

  function send(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch((e) => ({ ok: false, error: String(e.message || e) }));
    } catch (e) {
      // The extension was reloaded or updated; this old copy of the script is orphaned.
      return Promise.resolve({ ok: false, error: "The extension was updated. Reload this page." });
    }
  }

  // ---------- state ----------
  const state = {
    videoId: null,
    title: "",
    duration: NaN,
    clip: false,
    start: 0,
    end: 0,
    mode: "mp3",
    audioQuality: "192",
    videoQuality: "720",
    loop: false,
    previewing: false,
    open: false,
    job: null,
    helperOk: null,
    helperError: "",
  };

  chrome.storage.local.get(["mode", "audioQuality", "videoQuality"]).then((prefs) => {
    Object.assign(state, Object.fromEntries(Object.entries(prefs).filter(([, v]) => v)));
    render();
  });

  function savePrefs() {
    chrome.storage.local.set({ mode: state.mode, audioQuality: state.audioQuality, videoQuality: state.videoQuality });
  }

  // ---------- DOM ----------
  const hostEl = h("div", { id: "ytclip-root" });
  const root = hostEl.attachShadow({ mode: "open" });
  root.append(h("style", { text: CSS() }));

  const launcher = h("button", { class: "launcher", title: "Download this video or a part of it", onclick: () => setOpen(!state.open) },
    icon("download"), h("span", { text: "Download" }));

  // Header
  const titleEl = h("div", { class: "vtitle" });
  const header = h("div", { class: "header" },
    h("div", { class: "brand" }, icon("note"), h("span", { text: "Download Anything" })),
    h("button", { class: "icon-btn", title: "Close", onclick: () => setOpen(false) }, icon("close")));

  // What: whole vs part
  const segWhole = h("button", { class: "seg", onclick: () => setClip(false) }, "Whole video");
  const segPart = h("button", { class: "seg", onclick: () => setClip(true) }, "Pick a part");

  // Timeline
  const rangeFill = h("div", { class: "range-fill" });
  const playhead = h("div", { class: "playhead" });
  const handleStart = h("div", { class: "handle start", title: "Drag to set the start", tabindex: "0", "aria-label": "Clip start" });
  const handleEnd = h("div", { class: "handle end", title: "Drag to set the end", tabindex: "0", "aria-label": "Clip end" });
  const track = h("div", { class: "track" }, h("div", { class: "rail" }), rangeFill, playhead, handleStart, handleEnd);
  const trackLabels = h("div", { class: "track-labels" }, h("span", { text: "0:00" }), h("span", { class: "dur" }));

  const startInput = h("input", { class: "time", type: "text", spellcheck: "false", "aria-label": "Start time" });
  const endInput = h("input", { class: "time", type: "text", spellcheck: "false", "aria-label": "End time" });
  const startNow = h("button", { class: "small", title: "Use the video's current time  ( [ key )", onclick: () => setPoint("start", getVideo()?.currentTime) }, "Set to now");
  const endNow = h("button", { class: "small", title: "Use the video's current time  ( ] key )", onclick: () => setPoint("end", getVideo()?.currentTime) }, "Set to now");

  const clipLen = h("span", { class: "len" });
  const previewBtn = h("button", { class: "small primary-outline", onclick: togglePreview });
  const loopBox = h("input", { type: "checkbox", onchange: (e) => (state.loop = e.target.checked) });
  const clipBlock = h("div", { class: "clip" },
    track, trackLabels,
    h("div", { class: "times" },
      h("label", { class: "time-field" }, h("span", { class: "lbl", text: "Start" }), startInput, startNow),
      h("label", { class: "time-field" }, h("span", { class: "lbl", text: "End" }), endInput, endNow)),
    h("div", { class: "preview-row" },
      previewBtn,
      h("label", { class: "loop" }, loopBox, "Loop"),
      clipLen),
    h("div", { class: "hint", text: "Tip: play the video and press [ to mark the start and ] to mark the end." }));

  // Format
  const fmtMp3 = h("button", { class: "card", onclick: () => setMode("mp3") },
    icon("note"), h("div", {}, h("b", { text: "MP3 only" }), h("small", { text: "Just the song" })));
  const fmtVideo = h("button", { class: "card", onclick: () => setMode("video+mp3") },
    icon("video"), h("div", {}, h("b", { text: "Video + MP3" }), h("small", { text: "MP4 video and the MP3" })));

  const audioSel = h("select", { onchange: (e) => { state.audioQuality = e.target.value; savePrefs(); } },
    h("option", { value: "320" }, "320 kbps (best)"),
    h("option", { value: "192" }, "192 kbps"),
    h("option", { value: "128" }, "128 kbps (smaller)"));
  const videoSel = h("select", { onchange: (e) => { state.videoQuality = e.target.value; savePrefs(); } },
    h("option", { value: "best" }, "Best available"),
    h("option", { value: "1080" }, "1080p"),
    h("option", { value: "720" }, "720p"),
    h("option", { value: "480" }, "480p"),
    h("option", { value: "360" }, "360p"));
  const videoQRow = h("label", { class: "q" }, h("span", { text: "Video quality" }), videoSel);

  const downloadBtn = h("button", { class: "download", onclick: startDownload });
  const problem = h("div", { class: "problem" });

  // Job status
  const statusText = h("div", { class: "status-text" });
  const bar = h("div", { class: "bar" }, h("div", { class: "bar-fill" }));
  const statusActions = h("div", { class: "status-actions" });
  const statusBox = h("div", { class: "status" }, statusText, bar, statusActions);

  // Setup needed
  const setupBox = h("div", { class: "setup" },
    h("b", { text: "One-time setup needed" }),
    h("p", { text: "This extension uses a small helper app on your PC to download and convert. Open the extension's folder and run:" }),
    h("code", { text: "powershell -ExecutionPolicy Bypass -File host\\install.ps1" }),
    h("p", { text: "Then reload this page." }),
    h("button", { class: "small", onclick: checkHelper }, "Check again"));

  const panel = h("div", { class: "panel", role: "dialog", "aria-label": "YT Clip Downloader" },
    header, titleEl,
    h("div", { class: "section-label", text: "What do you want?" }),
    h("div", { class: "segs" }, segWhole, segPart),
    clipBlock,
    h("div", { class: "section-label", text: "Format" }),
    h("div", { class: "cards" }, fmtMp3, fmtVideo),
    h("div", { class: "qualities" }, h("label", { class: "q" }, h("span", { text: "MP3 quality" }), audioSel), videoQRow),
    problem,
    downloadBtn,
    statusBox,
    setupBox);

  root.append(launcher, panel);

  // ---------- timeline interaction ----------
  function timeFromX(clientX) {
    const r = track.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    return frac * (state.duration || 0);
  }

  function dragHandle(which) {
    return (e) => {
      if (!isFinite(state.duration)) return;
      e.preventDefault();
      e.stopPropagation();
      const el = which === "start" ? handleStart : handleEnd;
      el.setPointerCapture(e.pointerId);
      const video = getVideo();
      const wasPlaying = video && !video.paused;
      if (wasPlaying) video.pause();
      stopPreview();
      const move = (ev) => {
        setPoint(which, timeFromX(ev.clientX), { seek: true });
      };
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    };
  }
  handleStart.addEventListener("pointerdown", dragHandle("start"));
  handleEnd.addEventListener("pointerdown", dragHandle("end"));

  // Arrow keys nudge a focused handle by 0.1s (1s with Shift).
  for (const [el, which] of [[handleStart, "start"], [handleEnd, "end"]]) {
    el.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      e.stopPropagation();
      const step = (e.shiftKey ? 1 : 0.1) * (e.key === "ArrowLeft" ? -1 : 1);
      setPoint(which, state[which] + step, { seek: true });
    });
  }

  // Clicking the track seeks the video there.
  track.addEventListener("pointerdown", (e) => {
    if (e.target === handleStart || e.target === handleEnd) return;
    const v = getVideo();
    if (v && isFinite(state.duration)) v.currentTime = timeFromX(e.clientX);
  });

  function bindTimeInput(input, which) {
    const commit = () => {
      const t = parseTime(input.value);
      if (isFinite(t)) setPoint(which, t, { seek: true });
      else render();
    };
    input.addEventListener("change", commit);
    input.addEventListener("keydown", (e) => {
      e.stopPropagation(); // keep YouTube's shortcuts from firing while typing
      if (e.key === "Enter") { commit(); input.blur(); }
    });
    input.addEventListener("keyup", (e) => e.stopPropagation());
    input.addEventListener("keypress", (e) => e.stopPropagation());
  }
  bindTimeInput(startInput, "start");
  bindTimeInput(endInput, "end");

  // ---------- actions ----------
  function setOpen(open) {
    state.open = open;
    if (open) {
      refreshVideo();
      checkHelper();
      loadJob();
    } else {
      stopPreview();
    }
    render();
  }

  function setClip(on) {
    state.clip = on;
    if (on) {
      refreshVideo();
      // First time: start the clip at the current position.
      if (state.end <= state.start && isFinite(state.duration)) resetRange();
    } else {
      stopPreview();
    }
    render();
  }

  function setMode(mode) {
    state.mode = mode;
    savePrefs();
    render();
  }

  function resetRange() {
    const v = getVideo();
    const now = v && isFinite(v.currentTime) ? v.currentTime : 0;
    const d = state.duration;
    if (!isFinite(d) || d <= 0) { state.start = 0; state.end = 0; return; }
    state.start = Math.min(now, Math.max(0, d - 30));
    state.end = Math.min(d, state.start + 30);
  }

  function setPoint(which, t, { seek = false } = {}) {
    if (!isFinite(t) || !isFinite(state.duration)) return;
    if (!state.clip) state.clip = true;
    const d = state.duration;
    t = Math.min(d, Math.max(0, t));
    if (which === "start") {
      state.start = t;
      if (state.end - state.start < MIN_CLIP) state.end = Math.min(d, state.start + Math.max(MIN_CLIP, 10));
    } else {
      state.end = t;
      if (state.end - state.start < MIN_CLIP) state.start = Math.max(0, state.end - Math.max(MIN_CLIP, 10));
    }
    if (seek) {
      const v = getVideo();
      if (v) v.currentTime = which === "start" ? state.start : Math.max(state.start, state.end - 0.05);
    }
    render();
  }

  // Preview: play from start, stop (or loop) at end. Checked every animation
  // frame so the stop is precise rather than the ~250ms of timeupdate.
  let previewRaf = 0;
  function togglePreview() {
    if (state.previewing) return stopPreview(true);
    const v = getVideo();
    if (!v || !(state.end > state.start)) return;
    state.previewing = true;
    v.currentTime = state.start;
    v.play().catch(() => {});
    const tick = () => {
      if (!state.previewing) return;
      const vid = getVideo();
      if (!vid) return stopPreview();
      // The user sought elsewhere by hand: stop managing playback.
      if (vid.currentTime < state.start - 1 || vid.currentTime > state.end + 1) return stopPreview();
      if (vid.currentTime >= state.end) {
        if (state.loop) vid.currentTime = state.start;
        else { vid.pause(); vid.currentTime = state.end; return stopPreview(); }
      }
      previewRaf = requestAnimationFrame(tick);
    };
    previewRaf = requestAnimationFrame(tick);
    render();
  }

  function stopPreview(pause = false) {
    if (!state.previewing) return;
    state.previewing = false;
    cancelAnimationFrame(previewRaf);
    if (pause) getVideo()?.pause();
    render();
  }

  async function checkHelper() {
    const res = await send({ type: "ping" });
    state.helperOk = !!res?.ok;
    state.helperError = res?.ok ? "" : res?.error || "";
    render();
  }

  async function loadJob() {
    if (!state.videoId) return;
    const res = await send({ type: "getJobs", videoId: state.videoId });
    if (res?.ok && res.jobs.length) state.job = res.jobs[0];
    render();
  }

  function validationError() {
    if (!state.videoId) return "Open a video first.";
    if (adShowing()) return "Wait for the ad to finish.";
    if (state.clip) {
      if (!isFinite(state.duration)) return "Waiting for the video to load…";
      if (state.end - state.start < MIN_CLIP) return "The end must be after the start.";
    }
    return "";
  }

  async function startDownload() {
    if (validationError() || isActiveJob(state.job)) return;
    stopPreview();
    const request = {
      videoId: state.videoId,
      title: state.title,
      mode: state.mode,
      start: state.clip ? round1(state.start) : null,
      end: state.clip ? round1(state.end) : null,
      audioQuality: state.audioQuality,
      videoQuality: state.videoQuality,
    };
    state.job = { state: "queued", stage: "starting", percent: null, videoId: state.videoId };
    render();
    const res = await send({ type: "download", request });
    if (res?.ok) state.job = res.job;
    else state.job = { state: "error", error: res?.error || "Could not start the download." };
    render();
  }

  function round1(x) {
    return Math.round(x * 10) / 10;
  }

  function isActiveJob(job) {
    return job && (job.state === "queued" || job.state === "running");
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type !== "jobUpdate") return;
    const job = msg.job;
    if (state.job?.id === job.id || (!state.job?.id && job.videoId === state.videoId)) {
      state.job = job;
      if (job.state === "error" && /helper/i.test(job.error || "")) state.helperOk = false;
      render();
    }
  });

  // Keyboard: [ and ] mark start / end while the panel is open.
  document.addEventListener("keydown", (e) => {
    if (!state.open || e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.composedPath()[0];
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      e.stopPropagation();
      setPoint(e.key === "[" ? "start" : "end", getVideo()?.currentTime);
    }
  }, true);

  // ---------- progress-bar overlay on the YouTube player ----------
  const overlay = document.createElement("div");
  overlay.id = "ytclip-range-overlay";
  Object.assign(overlay.style, {
    position: "absolute", top: "0", bottom: "0", pointerEvents: "none", zIndex: "40",
    background: "rgba(62,166,255,.55)", boxShadow: "inset 2px 0 #3ea6ff, inset -2px 0 #3ea6ff",
    borderRadius: "2px", display: "none",
  });

  function updateOverlay() {
    const bar = getPlayer()?.querySelector(".ytp-progress-bar");
    const show = state.open && state.clip && isFinite(state.duration) && state.duration > 0 && !adShowing() && bar;
    if (!show) { overlay.style.display = "none"; return; }
    if (overlay.parentElement !== bar) bar.append(overlay);
    overlay.style.left = (state.start / state.duration) * 100 + "%";
    overlay.style.width = ((state.end - state.start) / state.duration) * 100 + "%";
    overlay.style.display = "block";
  }

  // ---------- page tracking ----------
  function refreshVideo() {
    const v = getVideo();
    const d = v && !adShowing() ? v.duration : NaN;
    if (isFinite(d) && d > 0 && d !== state.duration) {
      state.duration = d;
      if (state.end > d || state.end <= state.start) {
        state.end = Math.min(state.end, d);
        if (state.end - state.start < MIN_CLIP) resetRange();
      }
    }
    state.title = getTitle();
  }

  function onNavigate() {
    const id = getVideoId();
    if (id === state.videoId) return;
    stopPreview();
    state.videoId = id;
    state.duration = NaN;
    state.start = 0;
    state.end = 0;
    state.clip = false;
    state.job = null;
    // Let the new page settle, then pick up title/duration.
    setTimeout(() => { refreshVideo(); render(); }, 800);
    if (state.open) loadJob();
    render();
  }

  window.addEventListener("yt-navigate-finish", onNavigate);
  setInterval(() => {
    onNavigate();
    if (state.open) {
      const before = state.duration;
      refreshVideo();
      if (before !== state.duration) render();
    }
  }, 700);

  // Keep the playhead marker moving while the panel is open.
  function animate() {
    if (state.open && state.clip) {
      const v = getVideo();
      if (v && isFinite(state.duration) && state.duration > 0 && !adShowing()) {
        playhead.style.left = (v.currentTime / state.duration) * 100 + "%";
        playhead.style.display = "block";
      } else {
        playhead.style.display = "none";
      }
    }
    requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);

  // ---------- render ----------
  function render() {
    const onWatch = !!state.videoId;
    hostEl.classList.toggle("music", IS_MUSIC);
    launcher.style.display = onWatch && !state.open ? "" : "none";
    panel.style.display = onWatch && state.open ? "" : "none";
    updateOverlay();
    if (!onWatch || !state.open) return;

    titleEl.textContent = state.title || "";
    titleEl.title = state.title || "";

    segWhole.classList.toggle("on", !state.clip);
    segPart.classList.toggle("on", state.clip);
    clipBlock.style.display = state.clip ? "" : "none";

    if (state.clip) {
      const d = state.duration;
      const ok = isFinite(d) && d > 0;
      const sp = ok ? (state.start / d) * 100 : 0;
      const ep = ok ? (state.end / d) * 100 : 0;
      handleStart.style.left = sp + "%";
      handleEnd.style.left = ep + "%";
      rangeFill.style.left = sp + "%";
      rangeFill.style.width = Math.max(0, ep - sp) + "%";
      trackLabels.querySelector(".dur").textContent = ok ? fmt(d, false) : "--:--";
      if (root.activeElement !== startInput) startInput.value = ok ? fmt(state.start) : "";
      if (root.activeElement !== endInput) endInput.value = ok ? fmt(state.end) : "";
      clipLen.textContent = ok ? `Clip length ${fmt(Math.max(0, state.end - state.start))}` : "Loading video…";
      previewBtn.replaceChildren(icon(state.previewing ? "stop" : "play"), state.previewing ? "Stop" : "Play clip");
      loopBox.checked = state.loop;
    }

    fmtMp3.classList.toggle("on", state.mode === "mp3");
    fmtVideo.classList.toggle("on", state.mode !== "mp3");
    audioSel.value = state.audioQuality;
    videoSel.value = state.videoQuality;
    videoQRow.style.display = state.mode === "mp3" ? "none" : "";

    const err = validationError();
    const busy = isActiveJob(state.job);
    problem.textContent = err;
    problem.style.display = err ? "" : "none";
    downloadBtn.disabled = !!err || busy || state.helperOk === false;
    const what = state.mode === "mp3" ? "MP3" : "Video + MP3";
    downloadBtn.replaceChildren(icon("download"),
      busy ? "Downloading…" : state.clip ? `Download clip as ${what}` : `Download ${what}`);

    setupBox.style.display = state.helperOk === false ? "" : "none";
    if (state.helperOk === false && state.helperError && !/install/i.test(state.helperError)) {
      setupBox.querySelector("p").textContent = state.helperError;
    }

    renderJob();
  }

  const STAGES = {
    starting: "Getting video info…",
    downloading: "Downloading…",
    processing: "Processing…",
    merging: "Joining video and audio…",
    converting: "Making the MP3…",
  };

  function renderJob() {
    const job = state.job;
    statusBox.style.display = job ? "" : "none";
    if (!job) return;
    statusBox.className = "status " + job.state;
    const fill = bar.firstChild;
    statusActions.replaceChildren();

    if (isActiveJob(job)) {
      let text = STAGES[job.stage] || "Working…";
      if (job.stage === "downloading" && job.percent != null) {
        text = `Downloading… ${Math.floor(job.percent)}%`;
        if (job.speed) text += ` · ${job.speed}`;
        if (job.eta) text += ` · ${job.eta} left`;
      }
      statusText.textContent = text;
      bar.style.display = "";
      const determinate = job.stage === "downloading" && job.percent != null;
      bar.classList.toggle("indeterminate", !determinate);
      fill.style.width = determinate ? job.percent + "%" : "";
      if (job.id) {
        statusActions.append(h("button", { class: "small", onclick: () => send({ type: "cancel", jobId: job.id }) }, "Cancel"));
      }
    } else if (job.state === "done") {
      bar.style.display = "none";
      const names = (job.files || []).map((f) => f.split(/[\\/]/).pop());
      statusText.replaceChildren(h("b", { text: "Saved ✓" }), ...names.map((n) => h("div", { class: "file", text: n, title: n })));
      statusActions.append(
        h("button", { class: "small", onclick: () => send({ type: "reveal", path: job.files?.[0] }) }, "Show in folder"),
        h("button", { class: "small ghost", onclick: () => { state.job = null; render(); } }, "Dismiss"));
    } else if (job.state === "cancelled") {
      bar.style.display = "none";
      statusText.textContent = "Download cancelled.";
      statusActions.append(h("button", { class: "small ghost", onclick: () => { state.job = null; render(); } }, "Dismiss"));
    } else {
      bar.style.display = "none";
      statusText.textContent = "Download failed: " + (job.error || "unknown error");
      statusActions.append(h("button", { class: "small ghost", onclick: () => { state.job = null; render(); } }, "Dismiss"));
    }
  }

  // ---------- icons ----------
  function icon(name) {
    const paths = {
      download: "M12 3v11m0 0l-4.5-4.5M12 14l4.5-4.5M4 17v3h16v-3",
      note: "M9 18V5l11-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm11-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0z",
      video: "M3 6h12v12H3zM15 10l6-3v10l-6-3",
      close: "M6 6l12 12M18 6L6 18",
      play: "M7 5l12 7-12 7z",
      stop: "M6 6h12v12H6z",
    };
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "ic");
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", paths[name]);
    if (name === "play" || name === "stop") p.setAttribute("fill", "currentColor");
    svg.append(p);
    return svg;
  }

  function CSS() {
    return `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: "Roboto", "YouTube Sans", Arial, sans-serif; }
      .ic { width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
      button { font: inherit; cursor: pointer; color: inherit; }
      button:disabled { cursor: not-allowed; opacity: .5; }

      .launcher {
        position: fixed; right: 24px; bottom: 24px; z-index: 2147483000;
        display: flex; align-items: center; gap: 8px;
        padding: 11px 18px 11px 14px; border: 0; border-radius: 999px;
        background: #ff0033; color: #fff; font-size: 14px; font-weight: 600;
        box-shadow: 0 6px 20px rgba(0,0,0,.35); transition: transform .15s, background .15s;
      }
      .launcher:hover { background: #e6002e; transform: translateY(-1px); }
      :host(.music) .launcher, :host(.music) .panel { bottom: 96px; }

      .panel {
        position: fixed; right: 24px; bottom: 24px; z-index: 2147483000;
        width: 360px; max-height: calc(100vh - 100px); overflow-y: auto;
        background: #1f1f1f; color: #f1f1f1; border: 1px solid #333; border-radius: 14px;
        box-shadow: 0 16px 48px rgba(0,0,0,.5); padding: 14px 16px 16px; font-size: 13px;
      }
      .header { display: flex; align-items: center; justify-content: space-between; }
      .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; }
      .brand .ic { color: #ff0033; }
      .icon-btn { background: none; border: 0; padding: 4px; border-radius: 50%; color: #aaa; display: flex; }
      .icon-btn:hover { background: #333; color: #fff; }
      .vtitle { color: #aaa; margin: 4px 0 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .section-label { color: #aaa; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; margin: 12px 0 6px; }

      .segs { display: grid; grid-template-columns: 1fr 1fr; background: #2a2a2a; border-radius: 10px; padding: 3px; }
      .seg { border: 0; background: none; padding: 8px; border-radius: 8px; color: #ccc; font-weight: 500; }
      .seg.on { background: #f1f1f1; color: #0f0f0f; }

      .clip { margin-top: 12px; }
      .track { position: relative; height: 28px; cursor: pointer; touch-action: none; margin: 0 7px; }
      .rail { position: absolute; left: 0; right: 0; top: 12px; height: 4px; background: #444; border-radius: 2px; }
      .range-fill { position: absolute; top: 10px; height: 8px; background: #3ea6ff; border-radius: 4px; }
      .playhead { position: absolute; top: 5px; width: 2px; height: 18px; margin-left: -1px; background: #ff0033; border-radius: 1px; pointer-events: none; display: none; }
      .handle {
        position: absolute; top: 4px; width: 14px; height: 20px; margin-left: -7px;
        background: #fff; border: 2px solid #3ea6ff; border-radius: 4px; cursor: ew-resize; touch-action: none;
        box-shadow: 0 1px 4px rgba(0,0,0,.4);
      }
      .handle:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
      .track-labels { display: flex; justify-content: space-between; color: #888; font-size: 11px; margin: 0 2px; }

      .times { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px; }
      .time-field { display: flex; flex-direction: column; gap: 4px; }
      .lbl { color: #aaa; font-size: 11px; }
      input.time {
        width: 100%; background: #0f0f0f; color: #fff; border: 1px solid #3a3a3a; border-radius: 8px;
        padding: 7px 9px; font-size: 15px; font-variant-numeric: tabular-nums; outline: none;
      }
      input.time:focus { border-color: #3ea6ff; }

      .small { border: 1px solid #3a3a3a; background: #2a2a2a; border-radius: 8px; padding: 6px 10px; font-size: 12px; display: inline-flex; align-items: center; gap: 6px; justify-content: center; }
      .small:hover { background: #333; }
      .small .ic { width: 14px; height: 14px; }
      .small.primary-outline { border-color: #3ea6ff; color: #3ea6ff; background: transparent; }
      .small.primary-outline:hover { background: rgba(62,166,255,.12); }
      .small.ghost { background: transparent; border-color: transparent; color: #aaa; }

      .preview-row { display: flex; align-items: center; gap: 12px; margin-top: 10px; }
      .loop { display: flex; align-items: center; gap: 4px; color: #ccc; cursor: pointer; }
      .len { margin-left: auto; color: #aaa; font-variant-numeric: tabular-nums; }
      .hint { color: #777; font-size: 11px; margin-top: 8px; }

      .cards { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .card {
        display: flex; align-items: center; gap: 10px; text-align: left; padding: 10px;
        background: #2a2a2a; border: 1.5px solid #2a2a2a; border-radius: 10px;
      }
      .card .ic { width: 22px; height: 22px; color: #aaa; }
      .card b { display: block; font-size: 13px; }
      .card small { color: #999; font-size: 11px; }
      .card.on { border-color: #ff0033; background: rgba(255,0,51,.08); }
      .card.on .ic { color: #ff0033; }

      .qualities { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
      .q { display: flex; flex-direction: column; gap: 4px; color: #aaa; font-size: 11px; }
      select { background: #0f0f0f; color: #fff; border: 1px solid #3a3a3a; border-radius: 8px; padding: 6px 8px; font-size: 12px; }

      .problem { color: #ffb4a9; margin-top: 10px; font-size: 12px; }
      .download {
        width: 100%; margin-top: 12px; padding: 11px; border: 0; border-radius: 10px;
        background: #ff0033; color: #fff; font-size: 14px; font-weight: 600;
        display: flex; align-items: center; justify-content: center; gap: 8px;
      }
      .download:hover:not(:disabled) { background: #e6002e; }

      .status { margin-top: 12px; padding: 10px; background: #2a2a2a; border-radius: 10px; }
      .status.error { background: rgba(255,80,60,.12); color: #ffb4a9; }
      .status.done b { color: #6ee7a0; }
      .status-text { word-break: break-word; }
      .file { color: #ccc; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
      .bar { height: 6px; background: #444; border-radius: 3px; overflow: hidden; margin-top: 8px; position: relative; }
      .bar-fill { height: 100%; width: 0; background: #ff0033; transition: width .2s; }
      .bar.indeterminate .bar-fill { width: 35%; position: absolute; animation: slide 1.2s ease-in-out infinite; }
      @keyframes slide { from { left: -35%; } to { left: 100%; } }
      .status-actions { display: flex; gap: 6px; margin-top: 8px; }
      .status-actions:empty { display: none; }

      .setup { margin-top: 12px; padding: 10px; border-radius: 10px; background: rgba(255,190,60,.1); color: #ffd98a; }
      .setup p { margin: 6px 0; color: #ddd; }
      .setup code { display: block; background: #0f0f0f; color: #fff; padding: 6px 8px; border-radius: 6px; font-family: Consolas, monospace; font-size: 11px; user-select: all; }
    `;
  }

  // ---------- boot ----------
  function mount() {
    if (!document.body) return setTimeout(mount, 100);
    document.body.append(hostEl);
    onNavigate();
    render();
  }
  mount();
})();
