// Background service worker: owns the connection to the local helper
// (native messaging host) and the list of download jobs. The YouTube panel,
// the Instagram / X button and the popup talk to it with chrome.runtime
// messages.

const HOST_NAME = "com.ytclip.downloader"; // kept from v1 so the installed helper still works
const SETUP_HINT =
  "The download helper isn't installed. Run host\\install.ps1 from the extension folder, then reload the extension.";

let port = null;
let lastStatus = null;
const pingWaiters = [];
const jobs = new Map(); // jobId -> job

function connect() {
  if (port) return port;
  port = chrome.runtime.connectNative(HOST_NAME);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message || "The download helper stopped.";
    port = null;
    lastStatus = null;
    const notInstalled = /not found|forbidden|not allowed|native messaging host/i.test(err);
    const message = notInstalled ? SETUP_HINT : err;
    while (pingWaiters.length) pingWaiters.shift()({ ok: false, error: message });
    for (const job of jobs.values()) {
      if (isActive(job)) update(job.id, { state: "error", error: message });
    }
  });
  return port;
}

function isActive(job) {
  return job.state === "queued" || job.state === "running";
}

function onHostMessage(msg) {
  switch (msg.type) {
    case "pong":
      lastStatus = msg;
      while (pingWaiters.length) pingWaiters.shift()({ ok: true, status: msg });
      break;
    case "progress":
      update(msg.jobId, {
        state: "running",
        stage: msg.stage,
        percent: msg.percent ?? null,
        speed: msg.speed ?? null,
        eta: msg.eta ?? null,
        ...(msg.title && jobs.get(msg.jobId)?.autoTitle ? { title: msg.title, autoTitle: false } : {}),
      });
      break;
    case "done":
      update(msg.jobId, { state: "done", files: msg.files, percent: 100, stage: "done" });
      break;
    case "error":
      update(msg.jobId, { state: "error", error: msg.message });
      break;
    case "cancelled":
      update(msg.jobId, { state: "cancelled" });
      break;
  }
}

function update(jobId, patch) {
  const job = jobs.get(jobId);
  if (!job) return;
  Object.assign(job, patch, { updatedAt: Date.now() });
  broadcast(job);
  persist();
}

function broadcast(job) {
  const msg = { type: "jobUpdate", job };
  if (job.tabId != null) chrome.tabs.sendMessage(job.tabId, msg).catch(() => {});
  chrome.runtime.sendMessage(msg).catch(() => {}); // popup, if open
}

let persistTimer = null;
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    // Keep the 20 most recent jobs for the popup.
    const list = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 20);
    chrome.storage.session.set({ jobs: list });
  }, 150);
}

async function restore() {
  const { jobs: saved = [] } = await chrome.storage.session.get("jobs");
  for (const job of saved) {
    // A job that was running when the worker restarted lost its helper process.
    if (isActive(job)) Object.assign(job, { state: "error", error: "Interrupted. Please try again." });
    jobs.set(job.id, job);
  }
}
const restored = restore();

function ping(timeoutMs = 5000) {
  return new Promise((resolve) => {
    try {
      connect().postMessage({ type: "ping" });
    } catch (e) {
      resolve({ ok: false, error: SETUP_HINT });
      return;
    }
    const timer = setTimeout(() => {
      const i = pingWaiters.indexOf(done);
      if (i >= 0) pingWaiters.splice(i, 1);
      resolve({ ok: false, error: "The download helper did not answer." });
    }, timeoutMs);
    function done(result) {
      clearTimeout(timer);
      resolve(result);
    }
    pingWaiters.push(done);
  });
}

// Works out which site a link belongs to and a stable key for it
// (YouTube video id, Instagram shortcode or X post id), so pages can find their jobs.
function parseLink(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^(www|m|music|mobile)\./, "");
  if (host === "youtube.com" || host === "youtu.be") {
    let id = null;
    if (host === "youtu.be") id = u.pathname.slice(1, 12);
    else if (u.pathname === "/watch") id = u.searchParams.get("v");
    else id = u.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})/)?.[1];
    if (!id) return null;
    return { site: "youtube", key: id, videoId: id, url: `https://www.youtube.com/watch?v=${id}` };
  }
  if (host === "instagram.com") {
    const code = u.pathname.match(/^\/(?:[\w.]+\/)?(?:reels?|p|tv)\/([\w-]+)/)?.[1];
    if (!code) return null;
    return { site: "instagram", key: code, url: `https://www.instagram.com/reel/${code}/` };
  }
  if (host === "x.com" || host === "twitter.com") {
    // /video/2 picks one video of a post that has several; without it, all are saved.
    const m = u.pathname.match(/^\/(?:i\/web|\w+)\/status(?:es)?\/(\d+)(?:\/video\/(\d+))?/);
    if (!m) return null;
    const [, id, index] = m;
    return {
      site: "twitter",
      key: index ? `${id}/${index}` : id,
      url: `https://x.com/i/status/${id}` + (index ? `/video/${index}` : ""),
    };
  }
  return { site: "other", key: u.href, url: u.href };
}

// Sites where some videos are only shared with logged-in visitors.
const COOKIE_DOMAINS = { instagram: "instagram.com", twitter: "x.com" };
const SITE_NAMES = { instagram: "Instagram", twitter: "Twitter/X" };

async function siteCookies(site) {
  const domain = COOKIE_DOMAINS[site];
  if (!domain) return [];
  try {
    const list = await chrome.cookies.getAll({ domain });
    return list.map(({ domain, path, secure, expirationDate, name, value }) => ({ domain, path, secure, expirationDate, name, value }));
  } catch {
    return [];
  }
}

async function startDownload(req, tabId) {
  await restored;
  const link = req.url ? parseLink(req.url) : parseLink(`https://www.youtube.com/watch?v=${req.videoId}`);
  if (!link) return { invalid: "That doesn't look like a YouTube, Instagram or Twitter/X video link." };
  const id = crypto.randomUUID();
  const job = {
    id,
    tabId,
    site: link.site,
    key: link.key,
    url: link.url,
    videoId: link.videoId ?? null,
    title: req.title || (SITE_NAMES[link.site] ? `${SITE_NAMES[link.site]} ${link.key}` : link.url),
    autoTitle: !req.title,
    mode: req.mode,
    start: req.start,
    end: req.end,
    state: "queued",
    stage: "starting",
    percent: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  jobs.set(id, job);
  persist();
  broadcast(job);

  const status = await ping();
  if (!status.ok) {
    update(id, { state: "error", error: status.error });
    return job;
  }
  port.postMessage({
    type: "download",
    jobId: id,
    url: link.url,
    site: link.site,
    cookies: await siteCookies(link.site),
    mode: req.mode,
    start: req.start,
    end: req.end,
    audioQuality: req.audioQuality,
    videoQuality: req.videoQuality,
  });
  return job;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await restored;
    switch (msg.type) {
      case "ping":
        sendResponse(await ping());
        break;
      case "download": {
        const job = await startDownload(msg.request, sender.tab?.id ?? null);
        sendResponse(job.invalid ? { ok: false, error: job.invalid } : { ok: true, job });
        break;
      }
      case "cancel": {
        const job = jobs.get(msg.jobId);
        if (job && isActive(job) && port) port.postMessage({ type: "cancel", jobId: msg.jobId });
        else if (job && isActive(job)) update(msg.jobId, { state: "cancelled" });
        sendResponse({ ok: true });
        break;
      }
      case "reveal":
        if ((await ping()).ok) port.postMessage({ type: "reveal", path: msg.path });
        sendResponse({ ok: true });
        break;
      case "openFolder":
        if ((await ping()).ok) port.postMessage({ type: "openFolder", site: msg.site });
        sendResponse({ ok: true });
        break;
      case "getJobs": {
        let list = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
        if (msg.videoId) list = list.filter((j) => j.videoId === msg.videoId);
        if (msg.key) list = list.filter((j) => j.key === msg.key);
        sendResponse({ ok: true, jobs: list, status: lastStatus });
        break;
      }
      case "clearFinished":
        for (const [id, job] of jobs) if (!isActive(job)) jobs.delete(id);
        persist();
        sendResponse({ ok: true });
        break;
      default:
        sendResponse({ ok: false, error: "unknown message" });
    }
  })();
  return true; // async response
});
