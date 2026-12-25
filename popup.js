const $ = (id) => document.getElementById(id);
let jobs = [];

function fmt(t) {
  if (t == null) return "";
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const STAGES = {
  starting: "Getting video info…",
  downloading: "Downloading…",
  processing: "Processing…",
  merging: "Joining video and audio…",
  converting: "Making the MP3…",
};

function renderJobs() {
  const box = $("jobs");
  box.replaceChildren();
  if (!jobs.length) {
    box.append(el("div", "empty", "Nothing downloaded yet."));
    return;
  }
  for (const job of jobs) {
    const row = el("div", "job " + job.state);
    row.append(el("div", "t", job.title || job.key || job.videoId));
    const what = ({ instagram: "Instagram · ", twitter: "Twitter/X · " }[job.site] || "") +
      ({ mp3: "MP3", video: "Video", "video+mp3": "Video + MP3" }[job.mode] || job.mode) +
      (job.start != null ? ` · ${fmt(job.start)}–${fmt(job.end)}` : " · whole");
    const meta = el("div", "m");
    if (job.state === "queued" || job.state === "running") {
      let s = STAGES[job.stage] || "Working…";
      if (job.stage === "downloading" && job.percent != null) s = `Downloading ${Math.floor(job.percent)}%`;
      meta.append(el("span", "", `${what} · ${s}`));
      const cancel = el("button", "", "Cancel");
      cancel.onclick = () => chrome.runtime.sendMessage({ type: "cancel", jobId: job.id });
      meta.append(cancel);
      row.append(meta);
      if (job.percent != null) {
        const bar = el("div", "bar");
        const fill = el("div");
        fill.style.width = job.percent + "%";
        bar.append(fill);
        row.append(bar);
      }
    } else if (job.state === "done") {
      meta.append(el("span", "", `${what} · Saved ✓`));
      const show = el("button", "", "Show");
      show.onclick = () => chrome.runtime.sendMessage({ type: "reveal", path: job.files?.[0] });
      meta.append(show);
      row.append(meta);
    } else if (job.state === "cancelled") {
      meta.append(el("span", "", `${what} · Cancelled`));
      row.append(meta);
    } else {
      meta.append(el("span", "", job.error || "Failed"));
      row.append(meta);
    }
    box.append(row);
  }
}

async function checkHelper() {
  $("helper").className = "helper";
  $("helperText").textContent = "Checking download helper…";
  const res = await chrome.runtime.sendMessage({ type: "ping" });
  if (res?.ok) {
    const s = res.status;
    const missing = [!s.ytdlp && "yt-dlp", !s.ffmpeg && "ffmpeg"].filter(Boolean);
    $("helper").className = missing.length ? "helper bad" : "helper ok";
    $("helperText").textContent = missing.length
      ? `Helper is running, but ${missing.join(" and ")} is missing. Re-run install.ps1.`
      : `Helper ready · saving to ${s.downloadDir}`;
    $("setup").style.display = "none";
  } else {
    $("helper").className = "helper bad";
    $("helperText").textContent = "Download helper not found";
    $("setup").style.display = "block";
  }
}

async function loadJobs() {
  const res = await chrome.runtime.sendMessage({ type: "getJobs" });
  jobs = res?.jobs || [];
  renderJobs();
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "jobUpdate") return;
  const i = jobs.findIndex((j) => j.id === msg.job.id);
  if (i >= 0) jobs[i] = msg.job;
  else jobs.unshift(msg.job);
  renderJobs();
});

$("recheck").onclick = checkHelper;
$("openFolder").onclick = () => chrome.runtime.sendMessage({ type: "openFolder", site: "youtube" });
$("openIgFolder").onclick = () => chrome.runtime.sendMessage({ type: "openFolder", site: "instagram" });
$("openXFolder").onclick = () => chrome.runtime.sendMessage({ type: "openFolder", site: "twitter" });

// Paste a link: prefill from the clipboard or the current tab when it's a
// YouTube / Instagram / X page, and remember the chosen format.
const LINK_RE = /^https?:\/\/(?:[\w-]+\.)?(?:youtube\.com|youtu\.be|instagram\.com|x\.com|twitter\.com)\//i;
chrome.storage.local.get("pasteMode").then(({ pasteMode }) => {
  if (pasteMode) $("pasteMode").value = pasteMode;
});
$("pasteMode").onchange = () => chrome.storage.local.set({ pasteMode: $("pasteMode").value });
(async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (LINK_RE.test(text) && !$("link").value) { $("link").value = text; return; }
  } catch {}
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (tab?.url && LINK_RE.test(tab.url) && !$("link").value) $("link").placeholder = "Paste a link, e.g. " + tab.url.slice(0, 60);
})();
$("paste").onsubmit = async (e) => {
  e.preventDefault();
  const url = $("link").value.trim();
  $("pasteMsg").textContent = "";
  if (!LINK_RE.test(url)) {
    $("pasteMsg").textContent = "Paste a YouTube, Instagram or Twitter/X link.";
    return;
  }
  $("go").disabled = true;
  const res = await chrome.runtime.sendMessage({
    type: "download",
    request: { url, mode: $("pasteMode").value, audioQuality: "192", videoQuality: "best" },
  });
  $("go").disabled = false;
  if (!res?.ok) {
    $("pasteMsg").textContent = res?.error || "Could not start the download.";
    return;
  }
  $("link").value = "";
  loadJobs();
};
$("clear").onclick = async () => {
  await chrome.runtime.sendMessage({ type: "clearFinished" });
  loadJobs();
};

checkHelper();
loadJobs();
