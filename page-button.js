// Download Anything: the Download button on Instagram and Twitter/X.
// Shows a button whenever a video post is open or in view (an Instagram reel,
// a post on X, or the video playing in the feed). The download itself is done
// by the background worker and the local helper (yt-dlp), like YouTube.
// The two sites share the panel; SITES below holds what differs.

(() => {
  if (window.__dlAnythingPage) return;
  window.__dlAnythingPage = true;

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

  function send(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch((e) => ({ ok: false, error: String(e.message || e) }));
    } catch {
      return Promise.resolve({ ok: false, error: "The extension was updated. Reload this page." });
    }
  }

  // ---------- Instagram: which reel is on screen ----------
  const CODE_RE = /\/(?:reels?|p|tv)\/([\w-]{5,})/;

  // The post shown in the address bar (a reel page, the reels feed, or a post
  // opened in a popup over the feed).
  function codeFromUrl() {
    return location.pathname.match(CODE_RE)?.[1] || null;
  }

  // On the home feed the URL doesn't change: use the video most in view and
  // the post link in the same <article>.
  function codeFromFeed() {
    let best = null;
    let bestArea = 0;
    for (const v of document.querySelectorAll("article video")) {
      const r = v.getBoundingClientRect();
      const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const hgt = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      const area = Math.max(0, w) * Math.max(0, hgt);
      if (area > bestArea) {
        const link = [...v.closest("article").querySelectorAll("a[href]")].find((a) => CODE_RE.test(a.getAttribute("href")));
        const code = link?.getAttribute("href").match(CODE_RE)?.[1];
        if (code) { best = code; bestArea = area; }
      }
    }
    return bestArea > innerWidth * innerHeight * 0.1 ? best : null;
  }

  function instagramCode() {
    const fromUrl = codeFromUrl();
    // A /p/ post can be a photo: only offer it when a video is on the page.
    if (fromUrl && (!/\/p\//.test(location.pathname) || document.querySelector("video"))) return fromUrl;
    return codeFromUrl() ? null : codeFromFeed();
  }

  // ---------- X: which post's video is on screen ----------
  const STATUS_RE = /\/status\/(\d+)(?:\/video\/(\d+))?/;
  // Videos that haven't started may only have the player box, not a <video>.
  const X_VIDEO = 'video, [data-testid="videoPlayer"]';

  // The post an <article> shows: the opened post if it links to that, else its
  // own link (the one on the date), which comes before a quoted post's links.
  function articlePostId(article, urlId) {
    const links = [...article.querySelectorAll('a[href*="/status/"]')].filter((a) => STATUS_RE.test(a.getAttribute("href")));
    const idOf = (a) => a.getAttribute("href").match(STATUS_RE)[1];
    if (urlId && links.some((a) => idOf(a) === urlId)) return urlId;
    const link = links.find((a) => a.querySelector("time")) || links[0];
    return link ? idOf(link) : null;
  }

  // A post id, or "id/2" for one video of a post opened in the full-size viewer.
  function twitterCode() {
    const [, urlId, index] = location.pathname.match(STATUS_RE) || [];
    if (index) return `${urlId}/${index}`;
    let best = null;
    let bestArea = 0;
    let urlPostHasVideo = false;
    for (const v of document.querySelectorAll(X_VIDEO)) {
      const article = v.closest("article");
      const id = article && articlePostId(article, urlId);
      if (!id) continue;
      if (id === urlId) urlPostHasVideo = true;
      const r = v.getBoundingClientRect();
      const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
      const hgt = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      const area = w * hgt;
      if (area > bestArea && area >= r.width * r.height * 0.4) { best = id; bestArea = area; }
    }
    return best || (urlPostHasVideo ? urlId : null);
  }

  const SITES = {
    instagram: {
      label: "Download reel",
      hint: "Download this reel",
      starting: "Getting the reel…",
      modeKey: "igMode",
      currentCode: instagramCode,
      url: (code) => `https://www.instagram.com/reel/${code}/`,
      accent: "#dd2a7b",
      accentSoft: "rgba(221,42,123,.1)",
      button: "linear-gradient(45deg, #f58529, #dd2a7b 55%, #8134af)",
      bottom: 84,
    },
    twitter: {
      label: "Download video",
      hint: "Download this video",
      starting: "Getting the video…",
      modeKey: "xMode",
      currentCode: twitterCode,
      url: (code) => `https://x.com/i/status/${code.replace("/", "/video/")}`,
      accent: "#1d9bf0",
      accentSoft: "rgba(29,155,240,.1)",
      button: "#1d9bf0",
      bottom: 150, // clear of X's own chat buttons in that corner
    },
  };
  const site = /(^|\.)instagram\.com$/.test(location.hostname) ? SITES.instagram : SITES.twitter;

  const state = { code: null, open: false, mode: "video", job: null };

  chrome.storage.local.get(site.modeKey).then((saved) => {
    if (saved[site.modeKey]) state.mode = saved[site.modeKey];
    render();
  });

  // ---------- DOM ----------
  const hostEl = h("div", { id: "dl-anything-page" });
  const root = hostEl.attachShadow({ mode: "open" });
  root.append(h("style", { text: CSS() }));

  const launcher = h("button", { class: "launcher", title: site.hint, onclick: () => setOpen(true) },
    icon("download"), h("span", { text: site.label }));

  const MODES = [
    ["video", "Video", "MP4"],
    ["mp3", "Audio", "MP3"],
    ["video+mp3", "Both", "MP4 + MP3"],
  ];
  const modeButtons = MODES.map(([mode, name, sub]) =>
    h("button", { class: "card", "data-mode": mode, onclick: () => { state.mode = mode; chrome.storage.local.set({ [site.modeKey]: mode }); render(); } },
      h("b", { text: name }), h("small", { text: sub })));

  const codeEl = h("div", { class: "code" });
  const downloadBtn = h("button", { class: "download", onclick: startDownload }, icon("download"), h("span", { text: "Download" }));
  const statusText = h("div", { class: "status-text" });
  const bar = h("div", { class: "bar indeterminate" }, h("div", { class: "bar-fill" }));
  const statusActions = h("div", { class: "status-actions" });
  const statusBox = h("div", { class: "status" }, statusText, bar, statusActions);

  const panel = h("div", { class: "panel" },
    h("div", { class: "header" },
      h("div", { class: "brand" }, icon("download"), h("span", { text: site.label })),
      h("button", { class: "icon-btn", title: "Close", onclick: () => setOpen(false) }, icon("close"))),
    codeEl,
    h("div", { class: "cards" }, modeButtons),
    downloadBtn,
    statusBox);

  root.append(launcher, panel);

  function setOpen(open) {
    state.open = open;
    if (open) loadJob();
    render();
  }

  function isActive(job) {
    return job && (job.state === "queued" || job.state === "running");
  }

  async function loadJob() {
    if (!state.code) return;
    const code = state.code;
    const res = await send({ type: "getJobs", key: code });
    if (state.code === code) state.job = res?.ok && res.jobs.length ? res.jobs[0] : null;
    render();
  }

  async function startDownload() {
    if (!state.code || isActive(state.job)) return;
    const code = state.code;
    state.job = { state: "queued", stage: "starting", key: code };
    render();
    const res = await send({
      type: "download",
      request: { url: site.url(code), mode: state.mode, audioQuality: "192", videoQuality: "best" },
    });
    if (state.code !== code) return;
    state.job = res?.ok ? res.job : { state: "error", error: res?.error || "Could not start the download." };
    render();
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type !== "jobUpdate") return;
    if (state.job?.id === msg.job.id || (!state.job?.id && msg.job.key === state.code)) {
      state.job = msg.job;
      render();
    }
  });

  const STAGES = {
    starting: site.starting,
    downloading: "Downloading…",
    processing: "Processing…",
    merging: "Joining video and audio…",
    converting: "Making the MP3…",
  };

  function render() {
    const has = !!state.code;
    launcher.style.display = has && !state.open ? "" : "none";
    panel.style.display = has && state.open ? "" : "none";
    if (!has) return;
    codeEl.textContent = site.url(state.code).replace(/^https:\/\/(www\.)?|\/$/g, "");
    for (const b of modeButtons) b.classList.toggle("on", b.dataset.mode === state.mode);
    downloadBtn.disabled = isActive(state.job);

    const job = state.job;
    statusBox.style.display = job ? "" : "none";
    if (!job) return;
    statusBox.className = "status " + job.state;
    statusActions.replaceChildren();
    const dismiss = () => h("button", { class: "small ghost", onclick: () => { state.job = null; render(); } }, "Dismiss");
    if (isActive(job)) {
      let text = STAGES[job.stage] || "Working…";
      const determinate = job.stage === "downloading" && job.percent != null;
      if (determinate) text = `Downloading… ${Math.floor(job.percent)}%`;
      statusText.textContent = text;
      bar.style.display = "";
      bar.classList.toggle("indeterminate", !determinate);
      bar.firstChild.style.width = determinate ? job.percent + "%" : "";
      if (job.id) statusActions.append(h("button", { class: "small", onclick: () => send({ type: "cancel", jobId: job.id }) }, "Cancel"));
    } else if (job.state === "done") {
      bar.style.display = "none";
      const names = (job.files || []).map((f) => f.split(/[\\/]/).pop());
      statusText.replaceChildren(h("b", { text: "Saved ✓" }), ...names.map((n) => h("div", { class: "file", text: n, title: n })));
      statusActions.append(h("button", { class: "small", onclick: () => send({ type: "reveal", path: job.files?.[0] }) }, "Show in folder"), dismiss());
    } else if (job.state === "cancelled") {
      bar.style.display = "none";
      statusText.textContent = "Download cancelled.";
      statusActions.append(dismiss());
    } else {
      bar.style.display = "none";
      statusText.textContent = "Download failed: " + (job.error || "unknown error");
      statusActions.append(dismiss());
    }
  }

  // Both sites are single-page apps: watch for URL changes and scrolling.
  function refresh() {
    const code = site.currentCode();
    if (code === state.code) return;
    // Keep an open panel on the reel it was opened for while its download runs.
    if (state.open && isActive(state.job) && !code) return;
    state.code = code;
    state.job = null;
    if (!code) state.open = false;
    if (state.open) loadJob();
    render();
  }

  function icon(name) {
    const paths = {
      download: "M12 3v11m0 0l-4.5-4.5M12 14l4.5-4.5M4 17v3h16v-3",
      close: "M6 6l12 12M18 6L6 18",
    };
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("class", "ic");
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", paths[name]);
    svg.append(p);
    return svg;
  }

  function CSS() {
    return `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
      .ic { width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
      button { font: inherit; cursor: pointer; color: inherit; }
      button:disabled { cursor: not-allowed; opacity: .5; }
      .launcher {
        position: fixed; right: 24px; bottom: ${site.bottom}px; z-index: 2147483000;
        display: flex; align-items: center; gap: 8px; padding: 11px 18px 11px 14px; border: 0; border-radius: 999px;
        background: ${site.button}; color: #fff; font-size: 14px; font-weight: 600;
        box-shadow: 0 6px 20px rgba(0,0,0,.35); transition: transform .15s;
      }
      .launcher:hover { transform: translateY(-1px); }
      .panel {
        position: fixed; right: 24px; bottom: ${site.bottom}px; z-index: 2147483000; width: 320px;
        background: #1f1f1f; color: #f1f1f1; border: 1px solid #333; border-radius: 14px;
        box-shadow: 0 16px 48px rgba(0,0,0,.5); padding: 14px 16px 16px; font-size: 13px;
      }
      .header { display: flex; align-items: center; justify-content: space-between; }
      .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; }
      .brand .ic { color: ${site.accent}; }
      .icon-btn { background: none; border: 0; padding: 4px; border-radius: 50%; color: #aaa; display: flex; }
      .icon-btn:hover { background: #333; color: #fff; }
      .code { color: #999; margin: 4px 0 12px; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .cards { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; }
      .card { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 9px 6px; background: #2a2a2a; border: 1.5px solid #2a2a2a; border-radius: 10px; }
      .card b { font-size: 13px; }
      .card small { color: #999; font-size: 11px; }
      .card.on { border-color: ${site.accent}; background: ${site.accentSoft}; }
      .download {
        width: 100%; margin-top: 12px; padding: 11px; border: 0; border-radius: 10px;
        background: ${site.button}; color: #fff; font-size: 14px; font-weight: 600;
        display: flex; align-items: center; justify-content: center; gap: 8px;
      }
      .status { margin-top: 12px; padding: 10px; background: #2a2a2a; border-radius: 10px; }
      .status.error { background: rgba(255,80,60,.12); color: #ffb4a9; }
      .status.done b { color: #6ee7a0; }
      .status-text { word-break: break-word; }
      .file { color: #ccc; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 2px; }
      .bar { height: 6px; background: #444; border-radius: 3px; overflow: hidden; margin-top: 8px; position: relative; }
      .bar-fill { height: 100%; width: 0; background: ${site.accent}; transition: width .2s; }
      .bar.indeterminate .bar-fill { width: 35%; position: absolute; animation: slide 1.2s ease-in-out infinite; }
      @keyframes slide { from { left: -35%; } to { left: 100%; } }
      .status-actions { display: flex; gap: 6px; margin-top: 8px; }
      .status-actions:empty { display: none; }
      .small { border: 1px solid #3a3a3a; background: #2a2a2a; border-radius: 8px; padding: 6px 10px; font-size: 12px; }
      .small:hover { background: #333; }
      .small.ghost { background: transparent; border-color: transparent; color: #aaa; }
    `;
  }

  function mount() {
    if (!document.body) return setTimeout(mount, 100);
    document.body.append(hostEl);
    refresh();
    render();
    setInterval(refresh, 700);
    addEventListener("scroll", () => requestAnimationFrame(refresh), { passive: true, capture: true });
  }
  mount();
})();
