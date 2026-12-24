(() => {
  "use strict";

  const BRIDGE_URL = "http://127.0.0.1:8098";
  const STORAGE_KEY = "itachi_hud_v2";
  const AUDIT_KEY = "itachi_audit_v2";
  const DANGEROUS_ACTIONS = new Set(["shell", "tap", "text", "openurl"]);
  const SUPPORTED_ACTIONS = new Set([
    "open", "openurl", "search", "tap", "swipe", "scroll",
    "text", "key", "home", "back", "recents", "volume",
    "battery", "apps", "screenshot", "readui", "shell"
  ]);

  const DEFAULT_STATE = {
    redMode: false,
    speaking: true,
    listening: false,
    working: true,
    voice: "Kore",
    ttsKey: "",
    apiKey: "",
    baseUrl: "https://api.openai.com/v1",
    bridgeToken: "",
    messages: [],
    memory: { projects: [], tasks: [], preferences: [], decisions: [] }
  };

  let state = loadState();
  let bridgeConnected = false;
  let coreCount = 8;
  let taskCounter = 0;
  let aborted = false;
  let recognition = null;
  let lastRestartAt = 0;
  let audioCtx = null;
  let activeSource = null;
  let ttsQueue = Promise.resolve();
  let micStream = null;
  let analyser = null;
  let waveAnimId = null;

  const $ = (id) => document.getElementById(id);

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return structuredClone(DEFAULT_STATE);
      return { ...structuredClone(DEFAULT_STATE), ...JSON.parse(raw) };
    } catch {
      return structuredClone(DEFAULT_STATE);
    }
  }

  function saveState() {
    try {
      state.messages = state.messages.slice(-40);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {}
  }

  function recordAudit(entry) {
    try {
      const list = JSON.parse(localStorage.getItem(AUDIT_KEY) || "[]");
      list.push({ ...entry, ts: new Date().toISOString() });
      localStorage.setItem(AUDIT_KEY, JSON.stringify(list.slice(-100)));
    } catch {}
  }

  function setModuleState(mod, status) {
    const el = $(`mod-${mod}`);
    if (!el) return;
    el.textContent = status;
    el.className = `mod-state ${status}`;
  }

  function updateAccountsUI() {
    const b = $("acc-bridge");
    b.textContent = bridgeConnected ? "CONNECTED" : "NOT CONNECTED";
    b.className = `acc-badge ${bridgeConnected ? "CONNECTED" : ""}`;

    const m = $("acc-model");
    m.textContent = state.apiKey ? "CONNECTED" : "NOT CONNECTED";
    m.className = `acc-badge ${state.apiKey ? "CONNECTED" : ""}`;

    const t = $("acc-tts");
    t.textContent = state.ttsKey ? "CONNECTED" : "NOT CONNECTED";
    t.className = `acc-badge ${state.ttsKey ? "CONNECTED" : ""}`;
  }

  // =========================================================
  // 1) CLOCK & TIMELINE
  // =========================================================
  function updateClock() {
    const now = new Date();
    let h = now.getHours();
    const m = String(now.getMinutes()).padStart(2, "0");
    const ampm = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    $("clock-time").textContent = `${h}:${m} ${ampm}`;
    try {
      $("clock-date").textContent = new Intl.DateTimeFormat("ar-EG", {
        weekday: "long", day: "numeric", month: "long"
      }).format(now);
    } catch {
      $("clock-date").textContent = now.toDateString();
    }
    const dec = Math.max(13, Math.min(22, now.getHours() + now.getMinutes() / 60));
    const line = $("today-now-line");
    if (line) line.style.top = `${((dec - 13) / 9) * 100}%`;
  }

  // =========================================================
  // 2) TELEMETRY, CORES & STORAGE
  // =========================================================
  function initSegBars() {
    ["bar-cpu", "bar-mem", "bar-gpu", "bar-drive"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.innerHTML = "";
      for (let i = 0; i < 20; i++) {
        const c = document.createElement("span");
        c.className = "seg-cell";
        el.appendChild(c);
      }
    });
  }

  function setSegBar(id, pct) {
    const el = $(id);
    if (!el) return;
    const n = Math.round((Math.max(0, Math.min(100, pct)) / 100) * 20);
    for (let i = 0; i < el.children.length; i++) {
      el.children[i].classList.toggle("filled", i < n);
    }
  }

  function renderCores(count) {
    coreCount = Math.max(1, Math.min(32, count || 8));
    $("cores-count-label").textContent = `${coreCount} threads`;
    const grid = $("iso-cores-grid");
    grid.innerHTML = "";
    for (let i = 0; i < coreCount; i++) {
      const b = document.createElement("div");
      b.className = "iso-bar";
      b.style.height = `${18 + Math.random() * 42}px`;
      grid.appendChild(b);
    }
  }

  function updateCoresAnimation() {
    const bars = $("iso-cores-grid").children;
    for (let i = 0; i < bars.length; i++) {
      const cur = parseFloat(bars[i].style.height) || 28;
      bars[i].style.height = `${Math.max(12, Math.min(60, cur + (Math.random() - 0.5) * 22))}px`;
    }
  }

  function updateSystemMetrics() {
    const cpu = Math.round(16 + Math.random() * 34);
    const mem = Math.round(40 + Math.random() * 20);
    const gpu = Math.round(18 + Math.random() * 30);
    setSegBar("bar-cpu", cpu); $("val-cpu").textContent = `${cpu}%`;
    setSegBar("bar-mem", mem); $("val-mem").textContent = `${mem}%`;
    setSegBar("bar-gpu", gpu); $("val-gpu").textContent = `${gpu}%`;
    $("net-down").textContent = `${Math.round(10 + Math.random() * 350)} KB/s`;
    $("net-up").textContent = `${Math.round(4 + Math.random() * 90)} KB/s`;
  }

  const defaultDrives = [
    { letter: "C", usedPct: 68, free: "42G" },
    { letter: "D", usedPct: 45, free: "120G" },
    { letter: "F", usedPct: 52, free: "88G" },
    { letter: "G", usedPct: 30, free: "210G" },
    { letter: "H", usedPct: 74, free: "31G" },
    { letter: "I", usedPct: 18, free: "410G" }
  ];

  function renderStorage(drives = defaultDrives) {
    const wrap = $("storage-cylinders");
    wrap.innerHTML = "";
    let totalFree = 0;
    drives.forEach((d) => {
      totalFree += parseFloat(String(d.free).replace(/[^\d.]/g, "")) || 0;
      const item = document.createElement("div");
      item.className = "cyl-item";
      item.innerHTML = `
        <div class="cyl-glass"><div class="cyl-fill" style="height:${Math.max(6, Math.min(100, d.usedPct))}%"></div></div>
        <div class="cyl-letter">${d.letter}</div>
        <div class="cyl-free">${d.free}</div>`;
      wrap.appendChild(item);
    });
    $("storage-total-free").textContent = `${Math.round(totalFree)} GB free`;
    if (drives[0]) {
      setSegBar("bar-drive", drives[0].usedPct);
      $("val-drive").innerHTML = `${drives[0].usedPct}% <em class="drive-red" id="val-drive-free">${drives[0].free}</em>`;
    }
  }

  // =========================================================
  // 3) EYE: BLINK & POINTER TRACKING
  // =========================================================
  function scheduleBlink() {
    setTimeout(() => {
      const g = $("eye-iris-group");
      if (g) {
        g.classList.add("blinking");
        setTimeout(() => g.classList.remove("blinking"), 140);
      }
      scheduleBlink();
    }, 4000 + Math.random() * 3000);
  }

  function initEyeTracking() {
    const pupil = $("eye-pupil-group");
    const eye = $("jarvis-eye");
    if (!pupil || !eye) return;
    let tx = 0, ty = 0, cx = 0, cy = 0;

    const move = (x, y) => {
      const r = eye.getBoundingClientRect();
      const dx = x - (r.left + r.width / 2);
      const dy = y - (r.top + r.height / 2);
      const dist = Math.hypot(dx, dy) || 1;
      const s = Math.min(18, dist * 0.08) / dist;
      tx = dx * s;
      ty = dy * s;
    };
    const reset = () => { tx = 0; ty = 0; };

    window.addEventListener("pointerdown", (e) => { getAudioContext(); move(e.clientX, e.clientY); });
    window.addEventListener("pointermove", (e) => { if (e.buttons > 0 || e.pointerType === "mouse") move(e.clientX, e.clientY); });
    window.addEventListener("pointerup", reset);
    window.addEventListener("touchend", reset);

    (function tick() {
      cx += (tx - cx) * 0.16;
      cy += (ty - cy) * 0.16;
      pupil.setAttribute("transform", `translate(${cx.toFixed(2)}, ${cy.toFixed(2)})`);
      requestAnimationFrame(tick);
    })();
  }

  // =========================================================
  // 4) RED MODE & NORMALIZE
  // =========================================================
  function normalize(text) {
    if (!text) return "";
    return text
      .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
      .replace(/[أإآ]/g, "ا")
      .replace(/ى/g, "ي")
      .replace(/ة/g, "ه")
      .toLowerCase()
      .replace(/[^a-z\u0621-\u064A]/g, "");
  }

  const RED_WORDS = ["ايتاتشي", "اتاتشي", "ايتاشي", "itachi", "شيرينجان", "sharingan"];
  const NORM_WORDS = ["اطفاء", "وضععادي", "اقفلالاحمر", "normal"];

  function playBeep() {
    try {
      const ctx = getAudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.setValueAtTime(740, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1180, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.19);
    } catch {}
  }

  function setRedMode(enable, announce = false) {
    const changed = state.redMode !== enable;
    state.redMode = enable;
    document.body.classList.toggle("red-mode", enable);
    const iris = $("eye-iris");
    if (iris) iris.setAttribute("fill", enable ? "url(#iris-grad-red)" : "url(#iris-grad-cyan)");
    saveState();
    if (enable && changed) {
      playBeep();
      if (announce) speakText("شيرينجان");
    }
  }

  function checkWakeWords(raw) {
    const norm = normalize(raw);
    if (!norm) return null;
    for (const w of RED_WORDS) {
      if (norm.includes(w)) {
        if (!state.redMode) setRedMode(true, true);
        return { triggered: "red", standalone: norm === w };
      }
    }
    for (const w of NORM_WORDS) {
      if (norm.includes(w)) {
        if (state.redMode) setRedMode(false, false);
        return { triggered: "normal", standalone: norm === w };
      }
    }
    return null;
  }

  // =========================================================
  // 5) AUDIO CONTEXT, INTERRUPTIBLE TTS
  // =========================================================
  function getAudioContext() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
    }
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function stopCurrentSpeech() {
    if (activeSource) {
      try { activeSource.stop(); } catch {}
      activeSource = null;
    }
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    setModuleState("voice", state.listening ? "ONLINE" : "IDLE");
  }

  function pcmToBuffer(b64, ctx) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const view = new DataView(bytes.buffer);
    const buf = ctx.createBuffer(1, Math.floor(bin.length / 2), 24000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < ch.length; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
    return buf;
  }

  function speakText(text) {
    if (!state.speaking || !text) return;
    ttsQueue = ttsQueue.then(async () => {
      stopCurrentSpeech();
      setModuleState("voice", "ONLINE");

      if (state.ttsKey) {
        try {
          const url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent";
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": state.ttsKey },
            body: JSON.stringify({
              contents: [{ parts: [{ text: `اقرأ الكلام ده بصوت مصري طبيعي: ${text}` }] }],
              generationConfig: {
                responseModalities: ["AUDIO"],
                speechConfig: {
                  languageCode: "ar-EG",
                  voiceConfig: { prebuiltVoiceConfig: { voiceName: state.voice || "Kore" } }
                }
              }
            })
          });
          if (res.ok) {
            const data = await res.json();
            const b64 = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
            if (b64) {
              const ctx = getAudioContext();
              const buf = pcmToBuffer(b64, ctx);
              await new Promise((resolve) => {
                const src = ctx.createBufferSource();
                src.buffer = buf;
                src.connect(ctx.destination);
                activeSource = src;
                src.onended = () => { activeSource = null; setModuleState("voice", "IDLE"); resolve(); };
                src.start();
              });
              return;
            }
          }
        } catch {}
      }

      appendLog("task", "Voice: Device");
      if (!window.speechSynthesis) return;
      await new Promise((resolve) => {
        const u = new SpeechSynthesisUtterance(text);
        const ar = window.speechSynthesis.getVoices().find((v) => v.lang && v.lang.startsWith("ar"));
        if (ar) u.voice = ar;
        u.lang = "ar-EG";
        u.onend = () => { setModuleState("voice", "IDLE"); resolve(); };
        u.onerror = () => { setModuleState("voice", "ERROR"); resolve(); };
        window.speechSynthesis.speak(u);
      });
    });
  }

  // =========================================================
  // 6) SPEECH RECOGNITION & WAVEFORM
  // =========================================================
  async function startMicWaveform() {
    if (micStream) return;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = getAudioContext();
      analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      ctx.createMediaStreamSource(micStream).connect(analyser);
      const canvas = $("voice-wave");
      const c2d = canvas.getContext("2d");
      const data = new Uint8Array(analyser.frequencyBinCount);
      (function draw() {
        if (!analyser) return;
        analyser.getByteFrequencyData(data);
        c2d.clearRect(0, 0, canvas.width, canvas.height);
        c2d.fillStyle = state.redMode ? "#ff2b2b" : "#4fd2ff";
        const bw = canvas.width / data.length;
        for (let i = 0; i < data.length; i++) {
          const h = Math.max(2, (data[i] / 255) * canvas.height);
          c2d.fillRect(i * bw, (canvas.height - h) / 2, Math.max(1, bw - 1), h);
        }
        waveAnimId = requestAnimationFrame(draw);
      })();
    } catch {}
  }

  function stopMicWaveform() {
    if (waveAnimId) cancelAnimationFrame(waveAnimId);
    waveAnimId = null;
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
    analyser = null;
  }

  function updateMicUI() {
    const open = state.listening;
    $("mic-pill-text").textContent = open ? "Microphone open" : "Microphone closed";
    $("voice-orb-btn").classList.toggle("listening", open);
    $("cfg-listening").checked = open;
    $("voice-status").textContent = open ? "Listening" : (bridgeConnected ? "Ready" : "Core not running");
    setModuleState("voice", open ? "ONLINE" : "IDLE");
  }

  function startListening() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { appendLog("error", "المتصفح لا يدعم التعرف على الصوت."); return; }
    state.listening = true;
    saveState();
    updateMicUI();
    startMicWaveform();

    if (!recognition) {
      recognition = new SR();
      recognition.lang = "ar-EG";
      recognition.continuous = true;
      recognition.interimResults = true;

      recognition.onresult = (e) => {
        // Interrupt TTS if user starts speaking
        if (activeSource || (window.speechSynthesis && window.speechSynthesis.speaking)) {
          stopCurrentSpeech();
        }
        let interim = "", finalStr = "";
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const t = e.results[i][0].transcript;
          if (e.results[i].isFinal) finalStr += t;
          else interim += t;
        }
        if (interim) { showInterimLog(interim); checkWakeWords(interim); }
        if (finalStr) { clearInterimLog(); handleUserInput(finalStr.trim()); }
      };

      recognition.onerror = (e) => {
        if (e.error === "not-allowed") {
          stopListening();
          appendLog("error", "لازم تسمح بالمايك.");
        }
      };

      recognition.onend = () => {
        if (state.listening) {
          const wait = Math.max(300, 1000 - (Date.now() - lastRestartAt));
          setTimeout(() => {
            if (!state.listening) return;
            lastRestartAt = Date.now();
            try { recognition.start(); } catch {}
          }, wait);
        }
      };
    }
    lastRestartAt = Date.now();
    try { recognition.start(); } catch {}
  }

  function stopListening() {
    state.listening = false;
    saveState();
    updateMicUI();
    stopMicWaveform();
    if (recognition) try { recognition.stop(); } catch {}
  }

  // =========================================================
  // 7) TERMINAL LOG
  // =========================================================
  function openChatLog() { $("chat-log-panel").classList.remove("hidden"); }

  function appendLog(type, text) {
    openChatLog();
    const box = $("chat-log-entries");
    const div = document.createElement("div");
    div.className = `log-line ${type}`;
    div.textContent = text;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  function showInterimLog(text) {
    openChatLog();
    const box = $("chat-log-entries");
    let el = box.querySelector(".log-line.interim");
    if (!el) { el = document.createElement("div"); el.className = "log-line interim"; box.appendChild(el); }
    el.textContent = text;
    box.scrollTop = box.scrollHeight;
  }

  function clearInterimLog() {
    const el = $("chat-log-entries").querySelector(".log-line.interim");
    if (el) el.remove();
  }

  // =========================================================
  // 8) TASK LIFECYCLE, GUARDIAN & BRIDGE
  // =========================================================
  async function runTask(cmd) {
    const id = `#${++taskCounter}`;
    const action = SUPPORTED_ACTIONS.has(cmd.action) ? cmd.action : "shell";
    const payload = action === cmd.action ? cmd : { action: "shell", command: String(cmd.action || "") };

    appendLog("task", `[${id}] QUEUED -> ${action}`);

    if (aborted) {
      appendLog("warn", `[${id}] BLOCKED (STOPPED)`);
      return { ok: false, blocked: true };
    }

    if (!state.working && DANGEROUS_ACTIONS.has(action)) {
      setModuleState("guardian", "BLOCKED");
      appendLog("warn", `[${id}] BLOCKED (Working مقفول)`);
      recordAudit({ id, action, status: "BLOCKED", rc: -1 });
      return { ok: false, blocked: true };
    }

    if (!bridgeConnected) {
      setModuleState("control", "ERROR");
      appendLog("error", `[${id}] FAILED: BRIDGE OFFLINE`);
      recordAudit({ id, action, status: "FAILED", rc: -1 });
      return { ok: false, offline: true };
    }

    appendLog("task", `[${id}] RUNNING`);
    setModuleState("control", "ONLINE");
    try {
      const headers = { "Content-Type": "application/json" };
      if (state.bridgeToken) headers["X-JKey"] = state.bridgeToken;
      const res = await fetch(`${BRIDGE_URL}/cmd`, { method: "POST", headers, body: JSON.stringify(payload) });
      appendLog("task", `[${id}] VERIFYING`);
      const data = await res.json();
      if (data.ok === true) {
        appendLog("task", `[${id}] SUCCEEDED (rc=${data.rc ?? 0})`);
        recordAudit({ id, action, status: "SUCCEEDED", rc: data.rc ?? 0 });
        setModuleState("control", "IDLE");
        return data;
      }
      appendLog("error", `[${id}] FAILED: ${data.out || data.error || "ok=false"}`);
      recordAudit({ id, action, status: "FAILED", rc: data.rc ?? 1 });
      setModuleState("control", "ERROR");
      return data;
    } catch {
      appendLog("error", `[${id}] FAILED: خطأ في الاتصال بالجسر`);
      recordAudit({ id, action, status: "FAILED", rc: -1 });
      setModuleState("control", "ERROR");
      return { ok: false };
    }
  }

  async function pingBridge() {
    try {
      const headers = { "Content-Type": "application/json" };
      if (state.bridgeToken) headers["X-JKey"] = state.bridgeToken;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 2500);
      const res = await fetch(`${BRIDGE_URL}/cmd`, {
        method: "POST", headers, signal: ctrl.signal, body: JSON.stringify({ action: "battery" })
      });
      clearTimeout(t);
      if (res.ok) {
        bridgeConnected = true;
        $("core-pill-text").textContent = "Core connected";
        updateAccountsUI();
        updateMicUI();
        const bat = await res.json();
        const pct = parseInt(String(bat.out || "").replace(/[^\d]/g, ""), 10);
        if (!Number.isNaN(pct) && pct < 20) appendLog("warn", `تحذير: البطارية منخفضة (${pct}%)`);
        return;
      }
    } catch {}
    bridgeConnected = false;
    $("core-pill-text").textContent = "Core not running";
    updateAccountsUI();
    updateMicUI();
  }

  async function runAudit() {
    appendLog("assistant", "ITACHI: جاري تنفيذ التدقيق...");
    setModuleState("vision", "ONLINE");
    const ui = await runTask({ action: "readui" });
    const ss = await runTask({ action: "screenshot" });
    const apps = await runTask({ action: "apps" });
    const bat = await runTask({ action: "battery" });
    setModuleState("vision", "IDLE");

    const report = [
      `التطبيق: ${ui.out ? ui.out.slice(0, 50) : "غير متاح"}`,
      `الشاشة: ${ss.ok ? "تم" : "فشل"}`,
      `التطبيقات: ${apps.out ? apps.out.split("\n").length : 0}`,
      `البطارية: ${bat.out || "غير متاح"}`
    ].join(" | ");
    const el = $("audit-report");
    el.textContent = report;
    el.classList.remove("hidden");
    $("panel-system").classList.remove("hidden");
  }

  // =========================================================
  // 9) MODEL CONTRACT
  // =========================================================
  const SYSTEM_PROMPT = `أنت ITACHI، مساعد شخصي مصري ذكي، مختصر وواثق وصادق.
الحلقة: OBSERVE -> UNDERSTAND -> PREDICT -> PLAN -> AUTHORIZE -> ACT -> VERIFY -> LEARN.
رد دائماً بـ JSON واحد فقط:
{"say":"الرد النصي","do":[{"action":"open","pkg":"com.google.android.youtube"}],"eye":"red"}
الأوامر: open (pkg), openurl (url), search (query), tap (x,y), swipe (x1,y1,x2,y2,ms), scroll (dir), text (text), key (key), home, back, recents, volume (dir), battery, apps, screenshot, readui, shell (command).
أمثلة:
- "افتح يوتيوب" -> {"say":"حاضر، بفتح يوتيوب.","do":[{"action":"open","pkg":"com.google.android.youtube"}]}
- "دوّر على أخبار" -> {"say":"بدورلك.","do":[{"action":"search","query":"أخبار"}]}
- "قلب في تيك توك" -> {"say":"يلا.","do":[{"action":"open","pkg":"com.zhiliaoapp.musically"},{"action":"scroll","dir":"down"}]}`;

  function parseModelJson(raw) {
    try { return JSON.parse(raw); } catch {
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) try { return JSON.parse(m[0]); } catch {}
      return { say: raw.trim(), do: [] };
    }
  }

  async function handleUserInput(text) {
    if (!text) return;
    aborted = false;
    appendLog("user", `أنت: ${text}`);
    state.messages.push({ role: "user", content: text });
    saveState();

    const wake = checkWakeWords(text);
    if (wake && wake.standalone) {
      const r = wake.triggered === "red" ? "الوضع الأحمر شغال." : "رجعنا للوضع العادي.";
      appendLog("assistant", `ITACHI: ${r}`);
      speakText(r);
      return;
    }

    if (normalize(text).includes("تدقيق")) { await runAudit(); return; }

    document.body.classList.add("thinking");
    setModuleState("cortex", "ONLINE");
    try {
      if (!state.apiKey) {
        const msg = "محتاج مفتاح Model API في لوحة Accounts عشان أرد عليك.";
        appendLog("assistant", `ITACHI: ${msg}`);
        speakText(msg);
        return;
      }
      const base = (state.baseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${state.apiKey}` },
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          messages: [{ role: "system", content: SYSTEM_PROMPT }, ...state.messages.slice(-10)],
          temperature: 0.4
        })
      });
      const data = await res.json();
      const parsed = parseModelJson(data?.choices?.[0]?.message?.content || "");
      if (parsed.say) {
        appendLog("assistant", `ITACHI: ${parsed.say}`);
        state.messages.push({ role: "assistant", content: parsed.say });
        saveState();
        speakText(parsed.say);
      }
      if (parsed.eye === "red") setRedMode(true, false);
      else if (parsed.eye === "normal") setRedMode(false, false);
      if (Array.isArray(parsed.do)) {
        for (const cmd of parsed.do.slice(0, 5)) {
          if (aborted) break;
          await runTask(cmd);
        }
      }
      setModuleState("cortex", "IDLE");
    } catch {
      setModuleState("cortex", "ERROR");
      appendLog("error", "حصلت مشكلة في الاتصال بالموديل.");
    } finally {
      document.body.classList.remove("thinking");
    }
  }

  // =========================================================
  // 10) UI EVENTS & INIT
  // =========================================================
  function initUIEvents() {
    document.querySelectorAll("[data-close]").forEach((b) => {
      b.addEventListener("click", () => $(`panel-${b.getAttribute("data-close")}`)?.classList.add("hidden"));
    });
    $("chat-log-close").addEventListener("click", () => $("chat-log-panel").classList.add("hidden"));

    document.querySelectorAll("[data-dock]").forEach((b) => {
      b.addEventListener("click", () => {
        const a = b.getAttribute("data-dock");
        if (a === "talk") state.listening ? stopListening() : startListening();
        else if (a === "type") { openChatLog(); $("chat-input").focus(); }
        else if (a === "deep-focus") setRedMode(!state.redMode, true);
        else if (a === "controls") { $("panel-cores").classList.toggle("hidden"); $("panel-voice").classList.toggle("hidden"); }
        else if (a === "close") document.querySelectorAll(".hud-panel").forEach((p) => p.classList.add("hidden"));
        else if (a === "stop") {
          aborted = true;
          stopCurrentSpeech();
          stopListening();
          appendLog("warn", "STOP: تم إيقاف كل العمليات الجارية.");
        } else $(`panel-${a}`)?.classList.toggle("hidden");
      });
    });

    $("mic-pill").addEventListener("click", () => (state.listening ? stopListening() : startListening()));
    $("voice-orb-btn").addEventListener("click", () => (state.listening ? stopListening() : startListening()));
    $("chat-input-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const v = $("chat-input").value.trim();
      if (!v) return;
      $("chat-input").value = "";
      handleUserInput(v);
    });

    $("cfg-tts-key").value = state.ttsKey || "";
    $("cfg-voice").value = state.voice || "Kore";
    $("cfg-api-key").value = state.apiKey || "";
    $("cfg-base-url").value = state.baseUrl || "https://api.openai.com/v1";
    $("cfg-speaking").checked = state.speaking;
    $("cfg-listening").checked = state.listening;
    $("cfg-working").checked = state.working;

    $("cfg-tts-key").addEventListener("input", (e) => { state.ttsKey = e.target.value.trim(); saveState(); updateAccountsUI(); });
    $("cfg-voice").addEventListener("change", (e) => { state.voice = e.target.value; saveState(); });
    $("cfg-api-key").addEventListener("input", (e) => { state.apiKey = e.target.value.trim(); saveState(); updateAccountsUI(); });
    $("cfg-base-url").addEventListener("input", (e) => { state.baseUrl = e.target.value.trim(); saveState(); });
    $("cfg-speaking").addEventListener("change", (e) => { state.speaking = e.target.checked; saveState(); });
    $("cfg-listening").addEventListener("change", (e) => (e.target.checked ? startListening() : stopListening()));
    $("cfg-working").addEventListener("change", (e) => {
      state.working = e.target.checked;
      saveState();
      setModuleState("guardian", state.working ? "ONLINE" : "BLOCKED");
    });

    $("btn-test-voice").addEventListener("click", () => {
      getAudioContext();
      playBeep();
      speakText("أهلاً، أنا إيتاتشي وجاهز لأوامرك.");
    });

    $("btn-clear-memory").addEventListener("click", () => {
      state.messages = [];
      state.memory = { projects: [], tasks: [], preferences: [], decisions: [] };
      saveState();
      localStorage.removeItem(AUDIT_KEY);
      appendLog("task", "MEMORY: تم مسح الذاكرة وسجل التدقيق.");
    });

    window.addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.altKey && e.code === "KeyV") { e.preventDefault(); state.listening ? stopListening() : startListening(); }
      else if (e.ctrlKey && e.altKey && e.code === "Space") { e.preventDefault(); openChatLog(); $("chat-input").focus(); }
    });
  }

  function init() {
    initSegBars();
    renderCores(coreCount);
    renderStorage(defaultDrives);
    updateClock();
    setInterval(updateClock, 1000);
    setInterval(updateSystemMetrics, 1000);
    setInterval(updateCoresAnimation, 400);
    updateSystemMetrics();
    if (state.redMode) setRedMode(true, false);
    updateAccountsUI();
    updateMicUI();
    initUIEvents();
    initEyeTracking();
    scheduleBlink();
    pingBridge();
    setInterval(pingBridge, 10000);
  }

  document.addEventListener("DOMContentLoaded", init);
})();
