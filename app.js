/* Standalone Zero-Copy .tar Offline Study Viewer (Zero External Dependencies) */
(function (global) {
  "use strict";

  const textDecoder = new TextDecoder("utf-8");

  function decodeTarString(bytes) {
    let end = bytes.indexOf(0);
    if (end === -1) end = bytes.length;
    return textDecoder.decode(bytes.subarray(0, end));
  }

  function parseTarNumber(bytes) {
    if (bytes.length > 0 && (bytes[0] & 0x80) !== 0) {
      // GNU/POSIX base-256 big-endian integer
      let val = 0;
      for (let i = 1; i < bytes.length; i++) {
        val = val * 256 + bytes[i];
      }
      return val;
    }
    const str = decodeTarString(bytes).trim();
    if (!str) return 0;
    return parseInt(str, 8) || 0;
  }

  function parsePaxRecords(text) {
    const out = {};
    let idx = 0;
    while (idx < text.length) {
      const space = text.indexOf(" ", idx);
      if (space === -1) break;
      const recLen = parseInt(text.slice(idx, space), 10);
      if (!recLen || Number.isNaN(recLen)) break;
      const rec = text.slice(space + 1, idx + recLen - 1);
      const eq = rec.indexOf("=");
      if (eq !== -1) {
        out[rec.slice(0, eq)] = rec.slice(eq + 1);
      }
      idx += recLen;
    }
    return out;
  }

  /**
   * Zero-copy POSIX/USTAR (+PAX/GNU LongLink) tar index parser using File.slice().
   * Returns a map of relative archive paths -> { name, size, offset }.
   */
  async function indexTarFile(file) {
    const entries = [];
    let offset = 0;
    let nextPaxPath = null;
    let nextGnuLongPath = null;

    while (offset + 512 <= file.size) {
      const hdrBuf = new Uint8Array(await file.slice(offset, offset + 512).arrayBuffer());
      // Two zero blocks mark end-of-archive
      let allZero = true;
      for (let i = 0; i < 512; i++) {
        if (hdrBuf[i] !== 0) {
          allZero = false;
          break;
        }
      }
      if (allZero) break;

      const rawName = decodeTarString(hdrBuf.subarray(0, 100));
      const size = parseTarNumber(hdrBuf.subarray(124, 136));
      const typeFlag = hdrBuf[156] === 0 ? "0" : String.fromCharCode(hdrBuf[156]);
      const prefix = decodeTarString(hdrBuf.subarray(345, 500));

      const dataOffset = offset + 512;
      const paddedSize = Math.ceil(size / 512) * 512;

      if (typeFlag === "x") {
        const paxText = await file.slice(dataOffset, dataOffset + size).text();
        const pax = parsePaxRecords(paxText);
        if (pax.path) nextPaxPath = pax.path;
        offset = dataOffset + paddedSize;
        continue;
      }
      if (typeFlag === "L") {
        nextGnuLongPath = (await file.slice(dataOffset, dataOffset + size).text()).replace(/\0+$/, "");
        offset = dataOffset + paddedSize;
        continue;
      }

      let fullName = prefix ? `${prefix}/${rawName}` : rawName;
      if (nextGnuLongPath) {
        fullName = nextGnuLongPath;
        nextGnuLongPath = null;
      }
      if (nextPaxPath) {
        fullName = nextPaxPath;
        nextPaxPath = null;
      }

      if (typeFlag === "0" || typeFlag === "\0") {
        entries.push({
          name: fullName.replace(/^\.\//, ""),
          size,
          offset: dataOffset,
        });
      }

      offset = dataOffset + paddedSize;
    }

    return entries;
  }

  function guessMimeType(filename) {
    const lower = filename.toLowerCase();
    if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
    if (lower.endsWith(".webm")) return "video/webm";
    if (lower.endsWith(".mkv")) return "video/x-matroska";
    if (lower.endsWith(".mov")) return "video/quicktime";
    if (lower.endsWith(".m4a")) return "audio/mp4";
    if (lower.endsWith(".mp3")) return "audio/mpeg";
    if (lower.endsWith(".wav")) return "audio/wav";
    if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return "audio/ogg";
    return "application/octet-stream";
  }

  async function loadSessionFromTar(file) {
    const entries = await indexTarFile(file);
    if (!entries.length) throw new Error("Empty or invalid .tar archive");

    // Strip common "<session_id>/" top prefix if present
    let metaEntry = entries.find((e) => e.name === "meta.json" || e.name.endsWith("/meta.json"));
    if (!metaEntry) throw new Error("meta.json not found inside .tar archive");

    const prefix = metaEntry.name.endsWith("/meta.json")
      ? metaEntry.name.slice(0, metaEntry.name.length - "meta.json".length)
      : "";

    const byRel = new Map();
    for (const e of entries) {
      const rel = prefix && e.name.startsWith(prefix) ? e.name.slice(prefix.length) : e.name;
      byRel.set(rel, e);
    }

    const meta = JSON.parse(await file.slice(metaEntry.offset, metaEntry.offset + metaEntry.size).text());

    let qaHistory = { entries: [] };
    const qaEntry = byRel.get("qa_history.json");
    if (qaEntry) {
      qaHistory = JSON.parse(await file.slice(qaEntry.offset, qaEntry.offset + qaEntry.size).text());
    }

    const chapters = new Map();
    const dubBlobs = new Map();
    const dubVideoBlobs = new Map();
    for (const [rel, ent] of byRel.entries()) {
      if (/^chapters\/ch_\d+\.json$/.test(rel)) {
        const chObj = JSON.parse(await file.slice(ent.offset, ent.offset + ent.size).text());
        chapters.set(chObj.chapter_id, chObj);
        continue;
      }
      const dvm = /^chapters\/(ch_\d+)_dub\.mp4$/.exec(rel);
      if (dvm) {
        dubVideoBlobs.set(
          dvm[1],
          file.slice(ent.offset, ent.offset + ent.size, "video/mp4")
        );
        continue;
      }
      const dm = /^chapters\/(ch_\d+)_dub\.(m4a|mp3|wav)$/.exec(rel);
      if (dm) {
        dubBlobs.set(
          dm[1],
          file.slice(ent.offset, ent.offset + ent.size, guessMimeType(rel))
        );
      }
    }

    let mediaBlob = null;
    let mediaName = meta.media_filename || null;
    let mediaEntry = mediaName ? byRel.get(mediaName) : null;
    if (!mediaEntry) {
      for (const [rel, ent] of byRel.entries()) {
        if (/^media\.[A-Za-z0-9]+$/.test(rel)) {
          mediaEntry = ent;
          mediaName = rel;
          break;
        }
      }
    }
    if (mediaEntry) {
      mediaBlob = file.slice(
        mediaEntry.offset,
        mediaEntry.offset + mediaEntry.size,
        guessMimeType(mediaName || "media.mp4")
      );
    }

    return { meta, chapters, qaHistory, mediaBlob, dubBlobs, dubVideoBlobs };
  }

  // Export parser helpers for automated tests in Node/headless browser
  global.JPTar = { indexTarFile, loadSessionFromTar, parseTarNumber };

  // Browser UI bootstrap (skipped if loaded in non-DOM test runner)
  if (typeof document === "undefined") return;

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderMarkdownSafe(md) {
    const src = String(md || "").replace(/\r\n/g, "\n");
    const lines = src.split("\n");
    const out = [];
    let inList = false;
    let listTag = "ul";

    function inlineFmt(text) {
      let s = escapeHtml(text);
      s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
      s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      s = s.replace(/\*([^*]+)\*/g, "<em>$1</em>");
      return s;
    }
    function closeList() {
      if (inList) {
        out.push(`</${listTag}>`);
        inList = false;
      }
    }

    for (const raw of lines) {
      const line = raw.trimEnd();
      if (!line.trim()) { closeList(); continue; }
      const h = line.match(/^(#{1,3})\s+(.+)$/);
      if (h) { closeList(); out.push(`<h${h[1].length}>${inlineFmt(h[2])}</h${h[1].length}>`); continue; }
      const ul = line.match(/^\s*[-*]\s+(.+)$/);
      if (ul) {
        if (!inList || listTag !== "ul") { closeList(); listTag = "ul"; inList = true; out.push("<ul>"); }
        out.push(`<li>${inlineFmt(ul[1])}</li>`); continue;
      }
      const ol = line.match(/^\s*\d+\.\s+(.+)$/);
      if (ol) {
        if (!inList || listTag !== "ol") { closeList(); listTag = "ol"; inList = true; out.push("<ol>"); }
        out.push(`<li>${inlineFmt(ol[1])}</li>`); continue;
      }
      closeList();
      out.push(`<p>${inlineFmt(line)}</p>`);
    }
    closeList();
    return out.join("\n");
  }

  function formatTime(sec) {
    if (sec === null || sec === undefined || isNaN(sec)) return "--:--";
    const total = Math.max(0, Math.floor(sec));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function buildAnnotatedTextFragment(jaText, annotations, onClickAnn) {
    const frag = document.createDocumentFragment();
    const text = String(jaText || "");
    if (!text) return frag;
    const matches = [];
    for (const ann of annotations || []) {
      if (!ann || !ann.surface) continue;
      let start = 0;
      while (true) {
        const pos = text.indexOf(ann.surface, start);
        if (pos === -1) break;
        matches.push({ start: pos, end: pos + ann.surface.length, len: ann.surface.length, ann });
        start = pos + ann.surface.length;
      }
    }
    matches.sort((a, b) => a.start - b.start || b.len - a.len);
    const chosen = [];
    let cursor = 0;
    for (const m of matches) {
      if (m.start >= cursor) { chosen.push(m); cursor = m.end; }
    }
    let pos = 0;
    for (const m of chosen) {
      if (m.start > pos) frag.appendChild(document.createTextNode(text.slice(pos, m.start)));
      const span = document.createElement("span");
      const t = ["vocab", "phrase", "grammar"].includes(m.ann.type) ? m.ann.type : "vocab";
      span.className = `ann-span ann-${t}`;
      span.textContent = text.slice(m.start, m.end);
      span.addEventListener("click", (ev) => { ev.stopPropagation(); onClickAnn(m.ann); });
      frag.appendChild(span);
      pos = m.end;
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
    return frag;
  }

  function buildWordJumpFragment(jaText, words, onClickWord, registerSpan) {
    const frag = document.createDocumentFragment();
    const text = String(jaText || "");
    const list = Array.isArray(words) ? words : [];
    if (!list.length) { frag.appendChild(document.createTextNode(text)); return frag; }
    let i = 0, wIdx = 0;
    while (i < text.length && wIdx < list.length) {
      const tok = list[wIdx].text || "";
      if (tok && text.startsWith(tok, i)) {
        const span = document.createElement("span");
        span.className = "word-token";
        span.textContent = tok;
        const wordObj = list[wIdx];
        span.addEventListener("click", (ev) => { ev.stopPropagation(); onClickWord(wordObj); });
        registerSpan(span, wordObj);
        frag.appendChild(span);
        i += tok.length;
        wIdx++;
      } else {
        frag.appendChild(document.createTextNode(text[i]));
        i++;
      }
    }
    if (i < text.length) frag.appendChild(document.createTextNode(text.slice(i)));
    return frag;
  }

  const $ = (id) => document.getElementById(id);
  const state = {
    bundle: null,
    mediaUrl: null,
    dubMediaUrl: null,
    activeBlobKey: "",
    activeMediaIsDub: false,
    activeMediaChapterStart: 0,
    mediaSwapSeq: 0,
    currentChapterId: null,
    activeTab: "explain",
    jaMobileMode: "study",
    audioChannel: "original",
    repeatSentence: false,
    autoScroll: true,
    activeSegmentId: null,
    wordEntries: [],
    segmentRows: new Map(),
  };

  function isMobile() { return window.innerWidth < 1024; }
  function getCurrentChapterMeta() {
    return state.bundle?.meta?.chapters?.find((c) => c.id === state.currentChapterId) || null;
  }
  function hasMergedDubVideo(chId) {
    return Boolean(state.bundle?.meta?.has_video && state.bundle?.dubVideoBlobs?.has(chId));
  }
  function hasDubAvailable(chId) {
    return Boolean(hasMergedDubVideo(chId) || state.bundle?.dubBlobs?.has(chId));
  }
  function isDubChannelActive() {
    const meta = state.bundle?.meta;
    const ch = getCurrentChapterMeta();
    return Boolean(
      state.audioChannel === "dub" &&
        meta &&
        meta.source_lang !== "ja" &&
        ch &&
        ch.dub_status === "ready" &&
        hasDubAvailable(ch.id)
    );
  }
  function isAudioOnlyDub() {
    const ch = getCurrentChapterMeta();
    return Boolean(isDubChannelActive() && !state.bundle?.meta?.has_video && ch && state.bundle?.dubBlobs?.has(ch.id));
  }
  function isDualSyncLegacyDub() {
    const ch = getCurrentChapterMeta();
    return Boolean(isDubChannelActive() && state.bundle?.meta?.has_video && ch && !hasMergedDubVideo(ch.id) && state.bundle?.dubBlobs?.has(ch.id));
  }
  function getChapterStartOffset() {
    return Number(getCurrentChapterMeta()?.start || 0);
  }
  function getEffectiveSegmentTiming(seg) {
    if (isDubChannelActive() && seg.dub_start !== null && seg.dub_start !== undefined) {
      return {
        start: seg.dub_start,
        end: seg.dub_end !== null && seg.dub_end !== undefined ? seg.dub_end : seg.dub_start,
      };
    }
    return { start: seg.start, end: seg.end };
  }
  function getActiveMediaEl() {
    if (!state.bundle || state.bundle.meta?.source_type === "text") return null;
    if (state.bundle.meta.has_video && state.bundle.mediaBlob) return $("videoPlayer");
    if (state.bundle.mediaBlob) return $("audioPlayer");
    return null;
  }
  function getCurrentPlaybackGlobalTime() {
    if (!state.bundle?.meta) return 0;
    const p = getActiveMediaEl();
    if (!p) return 0;
    if (state.activeMediaIsDub && !isDualSyncLegacyDub()) {
      return state.activeMediaChapterStart + Number(p.currentTime || 0);
    }
    return Number(p.currentTime || 0);
  }
  function swapPlayerBlobSource(player, blobKey, blob, { seekTo = null, shouldPlay = false, rate = 1 } = {}) {
    if (!player || !blob) return;
    if (state.activeBlobKey === blobKey) {
      player.muted = false;
      player.playbackRate = rate;
      return;
    }
    const seq = ++state.mediaSwapSeq;
    state.activeBlobKey = blobKey;
    if (state.mediaUrl) {
      URL.revokeObjectURL(state.mediaUrl);
      state.mediaUrl = null;
    }
    state.mediaUrl = URL.createObjectURL(blob);
    player.pause();
    player.muted = false;
    player.classList.remove("hidden");
    player.src = state.mediaUrl;
    player.playbackRate = rate;

    const finishSwap = () => {
      if (seq !== state.mediaSwapSeq) return;
      if (seekTo !== null && seekTo !== undefined && Number.isFinite(seekTo)) {
        const clamped = Math.max(0, seekTo);
        player.currentTime = Number.isFinite(player.duration) && player.duration > 0
          ? Math.min(clamped, Math.max(0, player.duration - 0.05))
          : clamped;
      }
      player.playbackRate = rate;
      if (shouldPlay) player.play().catch(() => {});
    };
    if (player.readyState >= 1) {
      finishSwap();
    } else {
      player.addEventListener("loadedmetadata", finishSwap, { once: true });
      player.load();
    }
  }
  function applyAudioChannelUI({ preservePlayback = false } = {}) {
    const meta = state.bundle?.meta;
    const ch = getCurrentChapterMeta();
    const hasMedia = Boolean(state.bundle?.mediaBlob && meta && meta.source_type !== "text");
    const dubReady = Boolean(
      hasMedia &&
        meta.source_lang !== "ja" &&
        ch &&
        ch.dub_status === "ready" &&
        hasDubAvailable(ch.id)
    );
    $("audioChannelGroup").classList.toggle("hidden", !dubReady);
    if (!dubReady && state.audioChannel === "dub") {
      state.audioChannel = "original";
    }
    document.querySelectorAll("#audioChannelGroup [data-channel]").forEach((b) =>
      b.classList.toggle("active", b.dataset.channel === state.audioChannel)
    );
    const dubActive = isDubChannelActive();
    const jaDisplay = Boolean(hasMedia && meta && (meta.source_lang === "ja" || dubActive));
    $("jaModeToggleGroup").classList.toggle("hidden", !jaDisplay);

    const vp = $("videoPlayer");
    const ap = $("audioPlayer");
    const dap = $("dubAudioPlayer");
    const player = getActiveMediaEl();
    if (!hasMedia || !player) return;

    const rate = parseFloat($("playbackSpeed").value || "1");
    const chStart = getChapterStartOffset();
    const dualLegacy = isDualSyncLegacyDub();

    // Clean up legacy secondary audio element when using merged dub.mp4 or audio swap
    if (state.dubMediaUrl) {
      URL.revokeObjectURL(state.dubMediaUrl);
      state.dubMediaUrl = null;
    }
    dap.pause();
    dap.removeAttribute("src");
    dap.load();
    dap.classList.add("hidden");

    if (dualLegacy && ch && state.bundle.dubBlobs.has(ch.id)) {
      vp.muted = true;
      state.dubMediaUrl = URL.createObjectURL(state.bundle.dubBlobs.get(ch.id));
      dap.src = state.dubMediaUrl;
      dap.playbackRate = rate;
      dap.currentTime = Math.max(0, Number(vp.currentTime || 0) - chStart);
      if (!vp.paused) dap.play().catch(() => {});
      return;
    }

    const useSingleDubSrc = Boolean(
      dubActive &&
        ch &&
        ((meta.has_video && state.bundle.dubVideoBlobs?.has(ch.id)) ||
          (!meta.has_video && state.bundle.dubBlobs?.has(ch.id)))
    );
    const nextBlobKey = useSingleDubSrc ? `dub:${ch.id}` : "orig";
    const nextBlob = useSingleDubSrc
      ? (meta.has_video ? state.bundle.dubVideoBlobs.get(ch.id) : state.bundle.dubBlobs.get(ch.id))
      : state.bundle.mediaBlob;

    let seekTo = null;
    let shouldPlay = false;
    if (preservePlayback && state.activeBlobKey && state.activeBlobKey !== nextBlobKey) {
      shouldPlay = !player.paused;
      const prevGlobal = state.activeMediaIsDub
        ? state.activeMediaChapterStart + Number(player.currentTime || 0)
        : Number(player.currentTime || 0);
      seekTo = useSingleDubSrc ? Math.max(0, prevGlobal - chStart) : Math.max(0, prevGlobal);
    } else if (state.activeBlobKey && state.activeBlobKey !== nextBlobKey && ch && ch.start !== null) {
      seekTo = useSingleDubSrc ? 0 : ch.start;
    }

    state.activeMediaIsDub = useSingleDubSrc;
    state.activeMediaChapterStart = useSingleDubSrc ? chStart : 0;
    swapPlayerBlobSource(player, nextBlobKey, nextBlob, { seekTo, shouldPlay, rate });
  }

  function openMobileExplainSheet() {
    if (!isMobile()) return;
    $("explainPanel").classList.add("mobile-open");
    $("mobileBackdrop").classList.remove("hidden");
  }

  function closeMobileOverlays() {
    $("chapterSidebar").classList.remove("mobile-open");
    $("explainPanel").classList.remove("mobile-open");
    $("mobileBackdrop").classList.add("hidden");
  }

  async function handleTarSelection(file) {
    $("landingError").classList.add("hidden");
    try {
      const bundle = await loadSessionFromTar(file);
      if (state.mediaUrl) {
        URL.revokeObjectURL(state.mediaUrl);
        state.mediaUrl = null;
      }
      if (state.dubMediaUrl) {
        URL.revokeObjectURL(state.dubMediaUrl);
        state.dubMediaUrl = null;
      }
      state.audioChannel = "original";
      state.bundle = bundle;
      openBundleInStudyView(bundle);
    } catch (err) {
      $("landingError").textContent = err.message || String(err);
      $("landingError").classList.remove("hidden");
    }
  }

  function openBundleInStudyView(bundle) {
    const { meta, chapters, qaHistory, mediaBlob } = bundle;
    $("landingView").classList.add("hidden");
    $("studyView").classList.remove("hidden");
    $("sessionTitle").textContent = meta.title || "Offline Session";
    $("sessionTitle").classList.remove("hidden");

    const hasMedia = Boolean(mediaBlob && meta.source_type !== "text");
    const isTextOnly = !hasMedia;
    const hideSidebar = meta.source_type === "text" && meta.chapters.length <= 1;

    $("mobileChaptersBtn").classList.toggle("hidden", hideSidebar);
    $("chapterSidebar").classList.toggle("hidden", hideSidebar);
    $("mediaPanel").classList.toggle("hidden", isTextOnly);
    $("textModeToolbar").classList.toggle("hidden", !isTextOnly);
    $("textModeBadge").textContent =
      meta.source_type === "text" ? "📄 Offline Text" : "📝 Lightweight Archive (No Media)";
    $("jaModeToggleGroup").classList.toggle("hidden", isTextOnly || meta.source_lang !== "ja");

    state.mediaSwapSeq += 1;
    state.activeBlobKey = "";
    state.activeMediaIsDub = false;
    state.activeMediaChapterStart = 0;
    for (const el of [$("videoPlayer"), $("audioPlayer"), $("dubAudioPlayer")]) {
      el.pause();
      el.removeAttribute("src");
      el.load();
      el.classList.add("hidden");
    }
    $("videoPlayer").muted = false;
    if (hasMedia) {
      const player = meta.has_video ? $("videoPlayer") : $("audioPlayer");
      swapPlayerBlobSource(player, "orig", mediaBlob, {
        rate: parseFloat($("playbackSpeed").value || "1"),
      });
    }

    const qaCount = (qaHistory?.entries || []).length;
    $("qaCountBadge").textContent = String(qaCount);

    renderChapters(meta, chapters);
    const firstReady = meta.chapters.find((c) => chapters.has(c.id)) || meta.chapters[0];
    if (firstReady) {
      selectChapter(firstReady.id, false);
    }
    renderQaHistoryTab();
  }

  function renderChapters(meta, chaptersMap) {
    const list = $("chapterList");
    list.innerHTML = "";
    for (const ch of meta.chapters || []) {
      const available = chaptersMap.has(ch.id) && ch.status !== "unprocessed";
      const item = document.createElement("div");
      item.className = `chapter-item${ch.id === state.currentChapterId ? " active" : ""}${available ? "" : " disabled"}`;
      const timeRange =
        ch.start !== null && ch.end !== null
          ? `${formatTime(ch.start)} – ${formatTime(ch.end)}`
          : "Full Text";
      item.innerHTML = `
        <div class="chapter-item-top">
          <span>${escapeHtml(ch.title)}</span>
          <span class="badge ${available ? "badge-ready" : ""}">${available ? "Ready" : "Unprocessed"}</span>
        </div>
        <div class="chapter-item-sub"><span>${timeRange}</span><span>${ch.id}</span></div>
      `;
      if (available) {
        item.addEventListener("click", () => {
          closeMobileOverlays();
          selectChapter(ch.id, true);
        });
      }
      list.appendChild(item);
    }
  }

  function selectChapter(chapterId, shouldSeek) {
    state.currentChapterId = chapterId;
    applyAudioChannelUI({ preservePlayback: false });
    renderChapters(state.bundle.meta, state.bundle.chapters);
    renderTranscript();
    const ch = state.bundle.meta.chapters.find((c) => c.id === chapterId);
    const p = getActiveMediaEl();
    if (shouldSeek && p && ch && ch.start !== null && p.readyState >= 1) {
      if (state.activeMediaIsDub) {
        p.currentTime = 0;
      } else {
        p.currentTime = ch.start;
        if (isDualSyncLegacyDub()) {
          $("dubAudioPlayer").currentTime = 0;
        }
      }
    }
  }

  function qaCountForSegment(chapterId, segmentId) {
    const entries = state.bundle?.qaHistory?.entries || [];
    return entries.filter((e) => e.chapter_id === chapterId && e.segment_id === segmentId).length;
  }

  function renderTranscript() {
    const container = $("transcriptContainer");
    const meta = state.bundle?.meta;
    const chData = state.bundle?.chapters.get(state.currentChapterId);
    container.innerHTML = "";
    state.wordEntries = [];
    state.segmentRows.clear();

    if (!meta || !chData || !chData.segments?.length) {
      container.innerHTML = `<div style="padding:24px;color:var(--text-muted);">No processed segments in this chapter.</div>`;
      return;
    }

    const hasMedia = Boolean(state.bundle.mediaBlob && meta.source_type !== "text");
    const isJaSource = meta.source_lang === "ja";
    const dubActive = isDubChannelActive();
    const showCompactMobileJa = hasMedia && isJaSource && isMobile();

    for (const seg of chData.segments) {
      const timing = getEffectiveSegmentTiming(seg);
      const row = document.createElement("div");
      row.className = "sentence-row";
      if (state.activeSegmentId === seg.id) row.classList.add("active");

      const num = document.createElement("div");
      num.className = `sentence-num${!hasMedia || timing.start === null ? " no-jump" : ""}`;
      num.textContent = String(seg.id + 1);
      if (hasMedia && timing.start !== null) {
        num.addEventListener("click", () => jumpToTime(timing.start, seg.id));
      }
      row.appendChild(num);

      const body = document.createElement("div");
      body.className = "sentence-body";

      if (hasMedia && !isJaSource && dubActive) {
        // Row 1: Media + non-ja + Dub Yes
        const upperText = (seg.dub_text && seg.dub_text.trim()) ? seg.dub_text : (seg.ja_text || seg.original_text);
        const dubWords = Array.isArray(seg.dub_words) ? seg.dub_words : [];
        const wordsDiv = document.createElement("div");
        wordsDiv.className = "sentence-words";
        wordsDiv.appendChild(
          buildWordJumpFragment(
            upperText,
            dubWords,
            (w) => { if (w.start !== null) jumpToTime(w.start, seg.id); },
            (span, w) => state.wordEntries.push({ span, start: w.start, end: w.end, segmentId: seg.id, text: w.text || "" })
          )
        );
        if (!dubWords.length && timing.start !== null) {
          wordsDiv.addEventListener("click", () => jumpToTime(timing.start, seg.id));
        }
        body.appendChild(wordsDiv);

        if (seg.ja_text) {
          const jaDiv = document.createElement("div");
          jaDiv.className = "sentence-ja";
          jaDiv.appendChild(buildAnnotatedTextFragment(seg.ja_text, seg.annotations, (ann) => showAnnotation(ann)));
          body.appendChild(jaDiv);
        }
      } else if (hasMedia && !isJaSource) {
        // Row 2: Media + non-ja + Dub No
        const origWords = Array.isArray(seg.words) ? seg.words : [];
        const origDiv = document.createElement("div");
        origDiv.className = `sentence-orig${origWords.length ? " sentence-orig-words" : ""}${timing.start === null ? " no-jump" : ""}`;
        origDiv.appendChild(
          buildWordJumpFragment(
            seg.original_text,
            origWords,
            (w) => { if (w.start !== null) jumpToTime(w.start, seg.id); },
            (span, w) => state.wordEntries.push({ span, start: w.start, end: w.end, segmentId: seg.id, text: w.text || "" })
          )
        );
        if (timing.start !== null) {
          origDiv.addEventListener("click", () => jumpToTime(timing.start, seg.id));
        }
        body.appendChild(origDiv);

        if (seg.ja_text) {
          const jaDiv = document.createElement("div");
          jaDiv.className = "sentence-ja";
          jaDiv.appendChild(buildAnnotatedTextFragment(seg.ja_text, seg.annotations, (ann) => showAnnotation(ann)));
          body.appendChild(jaDiv);
        }
      } else if (hasMedia && isJaSource) {
        // Row 3: Media + ja -> selected vi/en
        const jaSrcText = seg.ja_text || seg.original_text;
        const jaWords = Array.isArray(seg.words) ? seg.words : [];
        if (jaWords.length && (!showCompactMobileJa || state.jaMobileMode === "wordjump")) {
          const wordsDiv = document.createElement("div");
          wordsDiv.className = "sentence-words";
          wordsDiv.appendChild(
            buildWordJumpFragment(
              jaSrcText,
              jaWords,
              (w) => { if (w.start !== null) jumpToTime(w.start, seg.id); },
              (span, w) => state.wordEntries.push({ span, start: w.start, end: w.end, segmentId: seg.id, text: w.text || "" })
            )
          );
          body.appendChild(wordsDiv);
        }
        if (!showCompactMobileJa || state.jaMobileMode === "study") {
          const jaDiv = document.createElement("div");
          jaDiv.className = "sentence-ja";
          jaDiv.appendChild(
            buildAnnotatedTextFragment(jaSrcText, seg.annotations, (ann) => showAnnotation(ann))
          );
          body.appendChild(jaDiv);
        }
        if (seg.translated_text && seg.translated_text.trim()) {
          const transDiv = document.createElement("div");
          transDiv.className = "sentence-trans";
          transDiv.textContent = seg.translated_text;
          body.appendChild(transDiv);
        }
      } else if (!hasMedia && !isJaSource) {
        // Row 4: Text + non-ja -> ja
        const origDiv = document.createElement("div");
        origDiv.className = "sentence-orig no-jump";
        origDiv.textContent = seg.original_text;
        body.appendChild(origDiv);

        if (seg.ja_text) {
          const jaDiv = document.createElement("div");
          jaDiv.className = "sentence-ja";
          jaDiv.appendChild(buildAnnotatedTextFragment(seg.ja_text, seg.annotations, (ann) => showAnnotation(ann)));
          body.appendChild(jaDiv);
        }
      } else {
        // Row 5: Text + ja -> selected vi/en
        const jaSrcText = seg.ja_text || seg.original_text;
        const jaDiv = document.createElement("div");
        jaDiv.className = "sentence-ja";
        jaDiv.appendChild(buildAnnotatedTextFragment(jaSrcText, seg.annotations, (ann) => showAnnotation(ann)));
        body.appendChild(jaDiv);

        if (seg.translated_text && seg.translated_text.trim()) {
          const transDiv = document.createElement("div");
          transDiv.className = "sentence-trans";
          transDiv.textContent = seg.translated_text;
          body.appendChild(transDiv);
        }
      }

      row.appendChild(body);

      const qaCnt = qaCountForSegment(chData.chapter_id, seg.id);
      if (qaCnt > 0) {
        const actions = document.createElement("div");
        actions.className = "sentence-actions";
        const badge = document.createElement("span");
        badge.className = "qa-dot-badge";
        badge.textContent = `Q&A ${qaCnt}`;
        badge.addEventListener("click", () => {
          switchExplainTab("qa");
          renderQaHistoryTab(seg.id);
          openMobileExplainSheet();
        });
        actions.appendChild(badge);
        row.appendChild(actions);
      }

      container.appendChild(row);
      state.segmentRows.set(seg.id, { row, seg });
    }
    applySearchHighlight();
  }

  function showAnnotation(ann) {
    switchExplainTab("explain");
    $("explainTabBody").innerHTML = `
      <div class="explain-card">
        <div class="explain-card-head">
          <span class="explain-surface">${escapeHtml(ann.surface)}</span>
          <span class="badge">${escapeHtml(ann.type)}</span>
        </div>
        <div class="explain-meta">
          ${ann.reading ? `Reading: <strong>${escapeHtml(ann.reading)}</strong>` : ""}
          ${ann.base_form ? ` · Base: <strong>${escapeHtml(ann.base_form)}</strong>` : ""}
          ${ann.vi_kanji ? ` · Vi-Kanji: <strong>${escapeHtml(ann.vi_kanji)}</strong>` : ""}
        </div>
        <div class="md-body">${renderMarkdownSafe(ann.explanation || "")}</div>
      </div>
    `;
    openMobileExplainSheet();
  }

  function switchExplainTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll("#explainPanel [data-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.tab === tab)
    );
    $("explainTabBody").classList.toggle("hidden", tab !== "explain");
    $("qaTabBody").classList.toggle("hidden", tab !== "qa");
    if (tab === "qa") renderQaHistoryTab();
  }

  function renderQaHistoryTab(filterSegmentId = null) {
    const body = $("qaTabBody");
    body.innerHTML = "";
    let entries = [...(state.bundle?.qaHistory?.entries || [])].reverse();
    if (filterSegmentId !== null) {
      entries = entries.filter(
        (e) => e.chapter_id === state.currentChapterId && e.segment_id === filterSegmentId
      );
    }
    if (!entries.length) {
      body.innerHTML = `<div class="explain-placeholder"><p>No saved Q&amp;A entries in this archive.</p></div>`;
      return;
    }
    for (const entry of entries) {
      const card = document.createElement("div");
      card.className = "explain-card";
      const followupsHtml = (entry.followups || [])
        .map((t) => {
          const roleClass = t.role === "user" ? "user" : "assistant";
          const roleLabel = t.role === "user" ? "You" : "Tutor";
          const contentHtml = t.role === "user" ? escapeHtml(t.content) : renderMarkdownSafe(t.content);
          return `<div class="chat-bubble ${roleClass}"><div class="chat-bubble-role">${roleLabel}</div><div class="md-body">${contentHtml}</div></div>`;
        })
        .join("");
      card.innerHTML = `
        <div class="explain-card-head">
          <strong>${escapeHtml(entry.selected_text)}</strong>
          <div style="display:flex;gap:4px;">
            ${entry.used_visual_context ? '<span class="badge badge-warn">👁 Visual</span>' : ""}
            <span class="badge">${escapeHtml(entry.query_type)}</span>
          </div>
        </div>
        <div class="explain-meta">${escapeHtml(entry.chapter_id)} #${entry.segment_id + 1} · ${escapeHtml(entry.model)}</div>
        <div class="md-body">${renderMarkdownSafe(entry.response_markdown)}</div>
        ${followupsHtml ? `<div class="explain-chat-thread" style="margin-top:8px;">${followupsHtml}</div>` : ""}
      `;
      body.appendChild(card);
    }
  }

  function jumpToTime(seconds, segmentId = null) {
    const p = getActiveMediaEl();
    if (!p || seconds === null || seconds === undefined) return;
    const chStart = getChapterStartOffset();
    if (state.activeMediaIsDub && !isDualSyncLegacyDub()) {
      p.currentTime = Math.max(0, seconds - chStart);
    } else {
      p.currentTime = Math.max(0, seconds);
      if (isDualSyncLegacyDub()) {
        const dap = $("dubAudioPlayer");
        dap.currentTime = Math.max(0, seconds - chStart);
        dap.playbackRate = parseFloat($("playbackSpeed").value || "1");
        dap.play().catch(() => {});
      }
    }
    p.play().catch(() => {});
    if (segmentId !== null) setActiveSegment(segmentId, false);
  }

  function setActiveSegment(segId, shouldScroll = true) {
    if (state.activeSegmentId === segId) return;
    if (state.activeSegmentId !== null) {
      state.segmentRows.get(state.activeSegmentId)?.row.classList.remove("active");
    }
    state.activeSegmentId = segId;
    const entry = state.segmentRows.get(segId);
    if (entry) {
      entry.row.classList.add("active");
      if (shouldScroll && state.autoScroll) {
        entry.row.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }
  }

  function onTimeUpdate(player) {
    if (player !== getActiveMediaEl()) return;
    const t = getCurrentPlaybackGlobalTime();
    const meta = state.bundle?.meta;
    const chData = state.bundle?.chapters.get(state.currentChapterId);
    if (!meta || !chData) return;

    if (isDualSyncLegacyDub() && player === $("videoPlayer")) {
      const dap = $("dubAudioPlayer");
      const targetLocal = Math.max(0, t - getChapterStartOffset());
      if (Math.abs(dap.currentTime - targetLocal) > 0.25 && dap.readyState >= 2) {
        dap.currentTime = targetLocal;
      }
    }

    let activeWordSeg = null;
    for (const w of state.wordEntries) {
      const isNow = w.start !== null && w.end !== null && t >= w.start && t <= w.end;
      w.span.classList.toggle("current", isNow);
      if (isNow) activeWordSeg = w.segmentId;
    }

    if (state.repeatSentence && state.activeSegmentId !== null) {
      const activeObj = state.segmentRows.get(state.activeSegmentId)?.seg;
      const timing = activeObj ? getEffectiveSegmentTiming(activeObj) : null;
      if (timing && timing.start !== null && timing.end !== null) {
        if (t > timing.end + 0.15 || t < timing.start - 0.4) {
          jumpToTime(timing.start, activeObj.id);
          return;
        }
      }
    } else if (activeWordSeg !== null) {
      setActiveSegment(activeWordSeg, true);
    } else {
      const seg = chData.segments.find((s) => {
        const timing = getEffectiveSegmentTiming(s);
        return timing.start !== null && timing.end !== null && t >= timing.start - 0.08 && t <= timing.end + 0.08;
      });
      if (seg) setActiveSegment(seg.id, true);
    }

    const ch = meta.chapters.find((c) => c.id === state.currentChapterId);
    if (ch && ch.end !== null && t > ch.end + 0.25 && !state.repeatSentence) {
      const nextCh = meta.chapters.find(
        (c) => c.index === ch.index + 1 && state.bundle.chapters.has(c.id) && c.status !== "unprocessed"
      );
      if (nextCh && $("autoAdvanceToggle").checked) {
        selectChapter(nextCh.id, true);
      } else if (!$("autoAdvanceToggle").checked && !player.paused) {
        player.pause();
      }
    }
  }

  function applySearchHighlight() {
    const hasMedia = Boolean(state.bundle?.mediaBlob && state.bundle?.meta?.source_type !== "text");
    const q = ((hasMedia ? $("transcriptSearch").value : $("textSearch").value) || "").trim();
    const qLower = q.toLowerCase();
    for (const item of state.wordEntries) {
      item.span.classList.toggle("search-match", Boolean(qLower && item.text.toLowerCase().includes(qLower)));
    }
    for (const { row, seg } of state.segmentRows.values()) {
      const hit =
        qLower &&
        ((seg.ja_text && seg.ja_text.toLowerCase().includes(qLower)) ||
          (seg.translated_text && seg.translated_text.toLowerCase().includes(qLower)) ||
          (seg.dub_text && seg.dub_text.toLowerCase().includes(qLower)) ||
          (seg.original_text && seg.original_text.toLowerCase().includes(qLower)));
      row.style.outline = hit ? "1px solid #38bdf8" : "";
    }
  }

  for (const inp of [$("tarFileInput"), $("landingTarInput")]) {
    inp.addEventListener("change", (ev) => {
      const f = ev.target.files[0];
      if (f) handleTarSelection(f);
      ev.target.value = "";
    });
  }

  let dragCounter = 0;
  document.addEventListener("dragenter", (e) => {
    e.preventDefault();
    dragCounter++;
    $("dropOverlay").classList.remove("hidden");
  });
  document.addEventListener("dragleave", (e) => {
    e.preventDefault();
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) $("dropOverlay").classList.add("hidden");
  });
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    dragCounter = 0;
    $("dropOverlay").classList.add("hidden");
    const f = Array.from(e.dataTransfer.files || []).find((file) =>
      file.name.toLowerCase().endsWith(".tar")
    );
    if (f) handleTarSelection(f);
  });

  for (const player of [$("videoPlayer"), $("audioPlayer")]) {
    player.addEventListener("timeupdate", () => onTimeUpdate(player));
    player.addEventListener("play", () => {
      if (player !== getActiveMediaEl()) return;
      $("playPauseBtn").textContent = "⏸ Pause";
      if (isDualSyncLegacyDub() && player === $("videoPlayer")) {
        const dap = $("dubAudioPlayer");
        dap.currentTime = Math.max(0, Number(player.currentTime || 0) - getChapterStartOffset());
        dap.playbackRate = player.playbackRate || 1;
        dap.play().catch(() => {});
      }
    });
    player.addEventListener("pause", () => {
      if (player !== getActiveMediaEl()) return;
      $("playPauseBtn").textContent = "▶ Play";
      if (isDualSyncLegacyDub() && player === $("videoPlayer")) {
        $("dubAudioPlayer").pause();
      }
    });
  }
  $("videoPlayer").addEventListener("seeked", () => {
    if (isDualSyncLegacyDub()) {
      $("dubAudioPlayer").currentTime = Math.max(
        0,
        Number($("videoPlayer").currentTime || 0) - getChapterStartOffset()
      );
    }
  });
  $("videoPlayer").addEventListener("ratechange", () => {
    if (isDualSyncLegacyDub()) {
      $("dubAudioPlayer").playbackRate = $("videoPlayer").playbackRate || 1;
    }
  });
  $("playPauseBtn").addEventListener("click", () => {
    const p = getActiveMediaEl();
    if (!p) return;
    if (p.paused) p.play().catch(() => {}); else p.pause();
  });
  $("playbackSpeed").addEventListener("change", () => {
    const rate = parseFloat($("playbackSpeed").value || "1");
    for (const el of [$("videoPlayer"), $("audioPlayer"), $("dubAudioPlayer")]) {
      el.playbackRate = rate;
    }
  });
  document.querySelectorAll("#audioChannelGroup [data-channel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextChannel = btn.dataset.channel;
      if (nextChannel === state.audioChannel) return;
      state.audioChannel = nextChannel;
      applyAudioChannelUI({ preservePlayback: true });
      renderTranscript();
    });
  });
  $("repeatSentenceBtn").addEventListener("click", () => {
    state.repeatSentence = !state.repeatSentence;
    $("repeatSentenceBtn").classList.toggle("active", state.repeatSentence);
    $("repeatSentenceBtn").textContent = state.repeatSentence ? "🔁 Repeat: On" : "🔁 Repeat: Off";
  });
  $("autoScrollBtn").addEventListener("click", () => {
    state.autoScroll = !state.autoScroll;
    $("autoScrollBtn").classList.toggle("active", state.autoScroll);
  });
  $("collapsePlayerBtn").addEventListener("click", () => {
    const min = $("mediaPanel").classList.toggle("minimized");
    $("collapsePlayerBtn").textContent = min ? "▼" : "▲";
  });
  $("transcriptSearch").addEventListener("input", applySearchHighlight);
  $("textSearch").addEventListener("input", applySearchHighlight);

  document.querySelectorAll("#jaModeToggleGroup [data-jamode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.jaMobileMode = btn.dataset.jamode;
      document.querySelectorAll("#jaModeToggleGroup [data-jamode]").forEach((b) =>
        b.classList.toggle("active", b === btn)
      );
      renderTranscript();
    });
  });

  document.querySelectorAll("#explainPanel [data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchExplainTab(btn.dataset.tab));
  });

  $("collapseChaptersBtn").addEventListener("click", () => {
    $("chapterSidebar").classList.add("collapsed");
    $("expandChaptersBtn").classList.remove("hidden");
  });
  $("expandChaptersBtn").addEventListener("click", () => {
    $("chapterSidebar").classList.remove("collapsed");
    $("expandChaptersBtn").classList.add("hidden");
  });
  $("mobileChaptersBtn").addEventListener("click", () => {
    $("chapterSidebar").classList.add("mobile-open");
    $("mobileBackdrop").classList.remove("hidden");
  });
  $("closeChaptersDrawerBtn").addEventListener("click", closeMobileOverlays);
  $("closeExplainSheetBtn").addEventListener("click", closeMobileOverlays);
  $("mobileBackdrop").addEventListener("click", closeMobileOverlays);

  window.addEventListener("resize", () => {
    if (!$("studyView").classList.contains("hidden")) renderTranscript();
  });
})(typeof window !== "undefined" ? window : globalThis);
