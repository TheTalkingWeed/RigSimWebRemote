/* RigSim Remote
 * Talks to RigSim's built-in server over a WebSocket (same host and port that served this page).
 * Protocol: see README.md. No libraries, no build step - this file is served as-is by RigSim.exe. */
(() => {
  "use strict";

  // ===================================================================================== helpers
  const $ = (sel, root = document) => root.querySelector(sel);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const now = () => performance.now();

  /** h("div.class#id", {attrs / on* handlers / style}, ...children) */
  function h(spec, attrs, ...kids) {
    const [, tag = "div", rest = ""] = spec.match(/^([a-z0-9]*)(.*)$/i);
    const el = document.createElement(tag || "div");
    for (const part of rest.match(/[.#][^.#]+/g) || [])
      part[0] === "." ? el.classList.add(part.slice(1)) : (el.id = part.slice(1));
    if (attrs && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "style" && typeof v === "object") for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, sv);
      else if (k === "html") el.innerHTML = v;
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return el;
  }

  const store = {
    get: (k, d) => { try { const v = localStorage.getItem("rigsim." + k); return v == null ? d : v; } catch { return d; } },
    set: (k, v) => { try { localStorage.setItem("rigsim." + k, v); } catch { /* private mode */ } },
  };

  // ===================================================================================== connection
  const query = new URLSearchParams(location.search);
  let code = (query.get("k") || store.get("k", "")).trim().toUpperCase();
  if (query.get("k")) store.set("k", code);
  const host = query.get("host") || location.host;   // ?host=192.168.1.20:8765 when developing from a file

  let ws = null, connected = false, denied = false, retry = 0, retryTimer = 0, everConnected = false;

  function connect() {
    clearTimeout(retryTimer);
    if (!code) { showOverlay("pair"); return; }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    denied = false;
    try {
      ws = new WebSocket(`ws://${host}/ws?k=${encodeURIComponent(code)}`);
    } catch {
      scheduleReconnect();
      return;
    }
    ws.onopen = () => { retry = 0; };
    ws.onmessage = (e) => { try { handle(JSON.parse(e.data)); } catch (err) { console.error(err); } };
    ws.onclose = () => {
      connected = false;
      setConnected(false);
      if (denied) { showOverlay("denied"); return; }
      scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    showOverlay("connecting");
    retry = Math.min(retry + 1, 5);
    retryTimer = setTimeout(connect, retry * 1000);
  }

  function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !connected && !denied) { retry = 0; connect(); }
  });

  // ---- overlay (connecting / pairing) ----
  const overlay = $("#overlay"), pairForm = $("#pairForm"), pairCode = $("#pairCode");
  let overlayTimer = 0;
  function showOverlay(mode) {
    clearTimeout(overlayTimer);
    const apply = () => {
      overlay.hidden = false;
      const title = $("#overlayTitle"), text = $("#overlayText");
      text.classList.toggle("err", mode === "denied");
      pairForm.hidden = mode === "connecting";
      $("#spinner").hidden = mode !== "connecting";
      if (mode === "connecting") {
        title.textContent = everConnected ? "Reconnecting…" : "Connecting to RigSim…";
        text.innerHTML = "Make sure RigSim is running on your PC with <b>Settings &rsaquo; Web remote</b> switched on, "
                       + "and that this device is on the same Wi-Fi.";
      } else {
        title.textContent = "Pair with RigSim";
        text.innerHTML = mode === "denied"
          ? "That pairing code didn't work (it may have been changed). Enter the code shown in RigSim under <b>Settings &rsaquo; Web remote</b>."
          : "Enter the code shown in RigSim under <b>Settings &rsaquo; Web remote</b>, or scan its QR code.";
        pairCode.value = mode === "denied" ? "" : code;
        setTimeout(() => pairCode.focus(), 50);
      }
    };
    // Brief reconnects (e.g. waking the tablet) shouldn't flash the overlay
    if (mode === "connecting" && everConnected && overlay.hidden) overlayTimer = setTimeout(apply, 1500);
    else apply();
  }
  function hideOverlay() { clearTimeout(overlayTimer); overlay.hidden = true; }

  pairForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const c = pairCode.value.replace(/\s+/g, "").toUpperCase();
    if (c.length < 4) return;
    code = c;
    store.set("k", code);
    retry = 0;
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    showOverlay("connecting");
    connect();
  });

  function setConnected(on) {
    $("#connDot").classList.toggle("ok", on);
    $("#connDot").title = on ? "Connected to RigSim" : "Not connected";
    document.body.classList.toggle("offline", !on);
  }

  // ===================================================================================== parameters
  // id -> { meta, n (0..1), text, subs: Set<fn>, holdUntil }
  const params = new Map();
  const lastSend = new Map(), sendTimers = new Map();

  function param(id) { return params.get(id); }
  function notify(p) { for (const fn of p.subs) fn(p); }
  function watch(id, fn) {
    const p = param(id);
    if (!p) return;
    p.subs.add(fn);
    fn(p);
  }

  /** User changed a parameter: show it immediately, send it (at most every 35 ms per parameter). */
  function setParam(id, n, holdMs = 450) {
    const p = param(id);
    if (!p) return;
    n = clamp(n, 0, 1);
    if (p.meta.kind === "choice") n = choiceToN(p, Math.round(n * (p.meta.choices.length - 1)));
    if (p.meta.kind === "bool") n = n > 0.5 ? 1 : 0;
    p.n = n;
    p.holdUntil = now() + holdMs;   // ignore older echoes from RigSim meanwhile
    notify(p);

    const flush = () => { sendTimers.delete(id); lastSend.set(id, now()); send({ t: "set", id, n: param(id).n }); };
    const wait = 35 - (now() - (lastSend.get(id) || 0));
    if (wait <= 0) flush();
    else if (!sendTimers.has(id)) sendTimers.set(id, setTimeout(flush, wait));
  }
  function setReal(id, v) { send({ t: "setv", id, v }); }
  function toggle(id) { const p = param(id); if (p) setParam(id, p.n > 0.5 ? 0 : 1); }
  function isOn(id) { const p = param(id); return !!p && p.n > 0.5; }
  function choiceIndex(p) { return Math.round(p.n * Math.max(1, p.meta.choices.length - 1)); }
  function choiceToN(p, i) { return p.meta.choices.length > 1 ? i / (p.meta.choices.length - 1) : 0; }

  function serverParams(values) {
    for (const [id, [n, text]] of Object.entries(values)) {
      const p = param(id);
      if (!p) continue;
      p.text = text;
      if (now() > p.holdUntil) p.n = n;
      notify(p);
    }
  }

  // ===================================================================================== controls
  const ARC = 135;   // knob travel: -135 .. +135 degrees
  function arcPath(r, a0, a1) {
    const pt = (a) => [50 + r * Math.sin(a * Math.PI / 180), 50 - r * Math.cos(a * Math.PI / 180)];
    const [x0, y0] = pt(a0), [x1, y1] = pt(a1);
    return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  }

  /** Rotary knob: drag up / right to turn it up, double-tap for the default value. */
  function knob(id, caption, colour = "var(--accent)") {
    const p = param(id);
    if (!p) return h("div");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 100 100");
    svg.innerHTML = `<path d="${arcPath(40, -ARC, ARC)}" stroke="rgba(0,0,0,.35)" stroke-width="9" fill="none" stroke-linecap="round"/>
      <path class="v" stroke="${colour}" stroke-width="9" fill="none" stroke-linecap="round"/>
      <circle cx="50" cy="50" r="29" fill="#14161b" stroke="rgba(255,255,255,.18)"/>
      <line class="ptr" x1="50" y1="50" x2="50" y2="26" stroke="#fff" stroke-width="5" stroke-linecap="round"/>`;
    const val = h("span.val"), el = h("div.knob", svg, h("span.cap", caption), val);
    const vPath = svg.querySelector(".v"), ptr = svg.querySelector(".ptr");

    watch(id, (q) => {
      const a = -ARC + q.n * 2 * ARC;
      vPath.setAttribute("d", q.n > 0.004 ? arcPath(40, -ARC, a) : "");
      ptr.setAttribute("transform", `rotate(${a} 50 50)`);
      val.textContent = q.text || "";
    });

    let start = null, lastTap = 0, moved = false;
    el.addEventListener("pointerdown", (e) => {
      el.setPointerCapture(e.pointerId);
      start = { x: e.clientX, y: e.clientY, n: param(id).n };
      moved = false;
      el.classList.add("active");
    });
    el.addEventListener("pointermove", (e) => {
      if (!start) return;
      const d = (start.y - e.clientY) + (e.clientX - start.x);
      if (Math.abs(d) > 3) moved = true;
      if (moved) setParam(id, start.n + d / 220);
    });
    const end = () => {
      if (!start) return;
      start = null;
      el.classList.remove("active");
      if (!moved) {
        if (now() - lastTap < 350) setParam(id, param(id).meta.def);
        lastTap = now();
      }
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    return el;
  }

  /** Horizontal slider: touch anywhere on it. */
  function slider(id, colour) {
    const fill = h("div.fill"), thumb = h("div.thumb"), el = h("div.slider", h("div.rail"), fill, thumb);
    if (colour) fill.style.background = colour;
    watch(id, (q) => { fill.style.width = q.n * 100 + "%"; thumb.style.left = q.n * 100 + "%"; });
    let active = false;
    const at = (e) => { const r = el.getBoundingClientRect(); setParam(id, (e.clientX - r.left) / r.width); };
    el.addEventListener("pointerdown", (e) => { active = true; el.setPointerCapture(e.pointerId); at(e); });
    el.addEventListener("pointermove", (e) => { if (active) at(e); });
    el.addEventListener("pointerup", () => { active = false; });
    el.addEventListener("pointercancel", () => { active = false; });
    return el;
  }

  /** "NAME [slider] value" row */
  function sliderRow(id, name, colour) {
    const text = h("span.text");
    watch(id, (q) => { text.textContent = q.text || ""; });
    return h("div.labelled", h("span.name", name), slider(id, colour), text);
  }

  /** On / off switch for a bool parameter */
  function switchFor(id, label) {
    const el = h("button.switch", { onclick: () => toggle(id) }, h("i"), label);
    watch(id, (q) => el.classList.toggle("on", q.n > 0.5));
    return el;
  }

  /** One chip per choice */
  function chipsFor(id, { colours, labels, cls = "chips" } = {}) {
    const p = param(id);
    if (!p) return h("div");
    const chips = p.meta.choices.map((c, i) => {
      const b = h("button.chip", { onclick: () => setParam(id, choiceToN(p, i)) }, labels ? labels(c, i) : c);
      if (colours) b.style.setProperty("--chip", colours[i % colours.length]);
      return b;
    });
    watch(id, (q) => { const sel = choiceIndex(q); chips.forEach((b, i) => b.classList.toggle("on", i === sel)); });
    return h("div." + cls, chips);
  }

  function selectFor(id) {
    const p = param(id);
    if (!p) return h("div");
    const s = h("select.select", { onchange: () => setParam(id, choiceToN(p, s.selectedIndex)) },
                p.meta.choices.map((c) => h("option", c)));
    watch(id, (q) => { s.selectedIndex = choiceIndex(q); });
    return s;
  }

  /** Button that repeats while held (BPM +/-) */
  function repeatButton(label, action, cls = "btn round") {
    let timer = 0, interval = 0;
    const stop = () => { clearTimeout(timer); clearInterval(interval); };
    const b = h("button", { class: cls });
    b.textContent = label;
    b.addEventListener("pointerdown", () => { action(); timer = setTimeout(() => { interval = setInterval(action, 90); }, 400); });
    b.addEventListener("pointerup", stop);
    b.addEventListener("pointerleave", stop);
    b.addEventListener("pointercancel", stop);
    return b;
  }

  // ===================================================================================== state
  let hello = null;
  let status = null;
  let presetList = { list: [], favs: [] };
  const statusSubs = new Set();
  const onStatus = (fn) => { statusSubs.add(fn); if (status) fn(status); };

  function handle(msg) {
    switch (msg.t) {
      case "hello":
        hello = msg;
        connected = true;
        everConnected = true;
        setConnected(true);
        hideOverlay();
        build(msg);
        break;
      case "p": serverParams(msg.v); break;
      case "s":
        status = msg;
        for (const fn of statusSubs) fn(msg);
        break;
      case "presets":
        presetList = msg;
        renderPresets();
        break;
      case "denied":
        denied = true;
        store.set("k", "");
        break;
    }
  }

  // ===================================================================================== header
  let favStep = store.get("favStep", "0") === "1";
  $("#prevPreset").onclick = () => send({ t: "step", d: -1, fav: favStep });
  $("#nextPreset").onclick = () => send({ t: "step", d: 1, fav: favStep });
  $("#favButton").onclick = () => send({ t: "fav" });
  $("#presetName").onclick = () => showTab("presets");
  $("#muteButton").onclick = () => send({ t: "mute", v: !(status && status.mu) });

  function updateHeader(s) {
    $("#presetValue").textContent = s.pn || "No preset";
    const fav = $("#favButton");
    fav.classList.toggle("on", !!s.fav);
    fav.innerHTML = s.fav ? "&#9733;" : "&#9734;";
    fav.disabled = s.pr < 0;
    const mute = $("#muteButton");
    mute.classList.toggle("on", !!s.mu);
    mute.title = s.mu ? "Output muted - tap to unmute" : "Tap to mute the output";
    const lvl = (db) => clamp((db + 60) / 60, 0, 1);
    $("#meterIn").style.setProperty("--lvl", lvl(s.m[0]));
    $("#meterOut").style.setProperty("--lvl", lvl(s.m[1]));

    const lp = s.lp, recording = lp.tr.some((t) => t[0] === 1 || t[0] === 3) || lp.ci >= 0;
    $("#looperDot").className = "dot" + (recording ? " rec" : lp.r ? " play" : "");
    $("#drumsDot").className = "dot" + (s.dr[0] >= 0 ? " play" : "");
    $("#toolsDot").className = "dot" + (s.rf[0] ? " rec" : isOn("metroOn") ? " play" : "");
  }

  // ===================================================================================== tabs
  const tabs = [...document.querySelectorAll("#tabs button")];
  function showTab(name) {
    tabs.forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    document.querySelectorAll("main > section").forEach((s) => s.classList.toggle("active", s.dataset.page === name));
    store.set("tab", name);
  }
  tabs.forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  showTab(tabs.some((b) => b.dataset.tab === query.get("tab")) ? query.get("tab") : store.get("tab", "pedals"));

  const page = (name) => $(`main > section[data-page="${name}"]`);

  // ===================================================================================== build
  function build(msg) {
    // Fresh parameter store (a reconnect may follow a RigSim update)
    params.clear();
    statusSubs.clear();
    for (const m of msg.params) params.set(m.id, { meta: m, n: m.v[0], text: m.v[1], subs: new Set(), holdUntil: 0 });
    presetList = msg.presets;

    buildPresets();
    buildPedals(msg.pedals);
    buildAmp();
    buildLooper(msg.loopTracks || 4);
    buildDrums(msg.drums);
    buildTools();
    onStatus(updateHeader);
    if (status) for (const fn of statusSubs) fn(status);
  }

  // ---------------------------------------------------------------------------------- presets
  let presetFilter = "";
  function buildPresets() {
    const root = page("presets");
    root.replaceChildren();
    const search = h("input", { type: "search", placeholder: "Search presets…", value: presetFilter,
                                oninput: (e) => { presetFilter = e.target.value; renderPresets(); } });
    const favOnly = h("button.switch" + (favStep ? ".on" : ""), {
      onclick: () => { favStep = !favStep; store.set("favStep", favStep ? "1" : "0"); favOnly.classList.toggle("on", favStep); },
      title: "The ◀ ▶ buttons step through your favourites only" }, h("i"), "◀ ▶ favourites only");
    root.append(h("div.preset-tools", search, favOnly), h("div#presetGroups"));
    renderPresets();
    onStatus((s) => {
      if (s.pr !== renderedCurrent) renderPresets();
    });
  }

  let renderedCurrent = -2;
  function renderPresets() {
    const holder = $("#presetGroups");
    if (!holder) return;
    const current = status ? status.pr : -1;
    renderedCurrent = current;
    const favs = new Set(presetList.favs);
    const f = presetFilter.trim().toLowerCase();
    const matches = (e) => !f || e.n.toLowerCase().includes(f) || (e.g || "").toLowerCase().includes(f);

    const item = (e, i, sub) => h("button.preset" + (i === current ? ".current" : ""), { onclick: () => send({ t: "preset", i }) },
      favs.has(i) ? h("span.fav", "★") : null,
      h("span", e.n, sub ? h("span.sub", sub) : null));

    const groups = [];
    const favItems = presetList.favs.filter((i) => presetList.list[i] && matches(presetList.list[i]))
                                    .map((i) => item(presetList.list[i], i, presetList.list[i].c));
    if (favItems.length) groups.push(["★ Favourites", favItems]);

    const byGroup = new Map();
    presetList.list.forEach((e, i) => {
      if (!matches(e)) return;
      const key = e.c + (e.g ? " › " + e.g : "");
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key).push(item(e, i));
    });
    for (const [k, v] of byGroup) groups.push([k, v]);

    holder.replaceChildren(...(groups.length
      ? groups.map(([title, items]) => h("div.preset-group", h("h3", title), h("div.preset-list", items)))
      : [h("p.muted", "No presets match.")]));
  }

  // ---------------------------------------------------------------------------------- pedals
  function buildPedals(pedals) {
    const root = page("pedals");
    root.replaceChildren();
    const pedal = (s) => {
      const el = h("div.pedal", { style: { "--pbody": s.body, "--ptext": s.text, "--pled": s.led } });
      const controls = s.faders
        ? h("div.faders", s.knobs.map(([id, cap]) => fader(id, cap)))
        : h("div.knobs", s.knobs.map(([id, cap]) => knob(id, cap, s.led)));
      el.append(
        h("header", h("div", h("h2", s.name), h("small", s.sub)), h("i.led")),
        controls,
        h("button.footswitch", { onclick: () => toggle(s.on) }, "ON / OFF"));
      watch(s.on, (q) => { el.classList.toggle("on", q.n > 0.5); el.classList.toggle("off", q.n <= 0.5); });
      return el;
    };
    root.append(
      h("p.kicker", "Pre-amp"),
      h("div.board", pedals.filter((s) => !s.loop).map(pedal)),
      h("p.kicker.cyan", "FX loop"),
      h("div.board", pedals.filter((s) => s.loop).map(pedal)));
  }

  /** Vertical EQ fader (relative drag, double-tap = 0 dB) */
  function fader(id, caption) {
    const cap = h("div.cap"), slot = h("div.slot", cap), el = h("div.fader", slot, h("span", caption));
    watch(id, (q) => { cap.style.top = (1 - q.n) * 100 + "%"; el.title = q.text; });
    let start = null, lastTap = 0, moved = false;
    el.addEventListener("pointerdown", (e) => { el.setPointerCapture(e.pointerId); start = { y: e.clientY, n: param(id).n }; moved = false; });
    el.addEventListener("pointermove", (e) => {
      if (!start) return;
      const d = start.y - e.clientY;
      if (Math.abs(d) > 3) moved = true;
      if (moved) setParam(id, start.n + d / slot.clientHeight);
    });
    el.addEventListener("pointerup", () => {
      if (start && !moved) { if (now() - lastTap < 350) setParam(id, param(id).meta.def); lastTap = now(); }
      start = null;
    });
    return el;
  }

  // ---------------------------------------------------------------------------------- amp & cab
  const AMP_COLOURS = ["#29d3ff", "#ffc740", "#ff7a1a", "#ffc740", "#ff4d4d", "#29d3ff"];
  function buildAmp() {
    const root = page("amp");
    root.replaceChildren();
    const title = h("h2");
    watch("ampModel", (q) => { title.textContent = q.meta.choices[choiceIndex(q)] || ""; });
    const face = h("div.amp-face", title, h("div.knobs",
      [["ampGain", "Gain"], ["ampBass", "Bass"], ["ampMid", "Middle"], ["ampTreble", "Treble"],
       ["ampPresence", "Presence"], ["ampMaster", "Master"]].map(([id, c]) => knob(id, c, "#1d1a12"))));

    root.append(
      h("p.kicker", "Amp head"),
      chipsFor("ampModel", { colours: AMP_COLOURS }),
      h("div", { style: { height: "14px" } }),
      face,
      h("p.kicker.cyan", { style: { "margin-top": "22px" } }, "Cabinet"),
      h("div.panel.stack",
        switchFor("cabOn", "Cabinet simulation"),
        chipsFor("cabModel", { colours: ["#29d3ff"] }),
        h("div.muted", { style: { "font-size": "12px", "letter-spacing": ".14em" } }, "MICROPHONE"),
        chipsFor("micModel", { colours: ["#29d3ff"] }),
        sliderRow("micPos", "Mic pos", "var(--cyan)")),
      h("p.kicker", { style: { "margin-top": "22px" } }, "Levels"),
      h("div.panel.row", { style: { "justify-content": "space-around" } },
        knob("inputGain", "Input"), knob("outputLevel", "Output")));
  }

  // ---------------------------------------------------------------------------------- looper
  const TRACK_COLOURS = ["#ff7a1a", "#29d3ff", "#b47cff", "#35e08a"];
  function buildLooper(numTracks) {
    const root = page("looper");
    root.replaceChildren();

    const play = h("button.btn.primary", { onclick: () => send({ t: "loop", a: "transport" }) }, "▶ Play");
    const clearAll = h("button.btn", { onclick: () => { if (confirm("Clear all loops?")) send({ t: "loop", a: "clearAll" }); } }, "Clear all");
    const length = h("b", "0:00.0");
    root.append(h("div.transport", play, clearAll, switchFor("loopCountIn", "Count-in"),
                  h("div.readout", length, h("span", "loop length"))));

    const rows = [];
    for (let t = 0; t < numTracks; t++) {
      const c = TRACK_COLOURS[t % TRACK_COLOURS.length];
      const stateBtn = h("button.state-btn", { onclick: () => send({ t: "loop", a: "press", k: t }) }, h("b", "REC"), h("small", ""));
      const fillbar = h("div.fillbar"), head = h("div.head"), len = h("span.len");
      const mute = h("button.btn.small", { onclick: () => toggle("loopMute" + (t + 1)), title: "Mute this loop" }, "M");
      const reamp = h("button.btn.small", { onclick: () => send({ t: "loop", a: "reamp", k: t }),
                                            title: "Play this loop through the current sound" }, "Re-amp");
      const clear = h("button.btn.small", { onclick: () => send({ t: "loop", a: "clear", k: t }), title: "Clear this loop" }, "✕");
      watch("loopMute" + (t + 1), (q) => { mute.classList.toggle("primary", q.n > 0.5); });

      const row = h("div.panel.track", { style: { "--tc": c } },
        h("span.num", t + 1), stateBtn,
        h("div.body", h("div.progress", fillbar, head, len),
          h("div.controls", slider("loopVol" + (t + 1), c), mute, reamp, clear)));
      root.append(row);
      rows.push({ stateBtn, fillbar, head, len, reamp, clear });
    }

    root.append(h("p.muted", { style: { "font-size": "13px", "line-height": "1.5" } },
      "Each loop keeps the sound it was recorded with. Change the rig, then record the next loop with the new sound - "
      + "or tap Re-amp to play a loop through the current sound."));

    onStatus((s) => {
      const lp = s.lp;
      play.textContent = lp.r ? "■ Stop" : "▶ Play";
      const secs = lp.n > 0 ? lp.n : lp.rec;
      length.textContent = fmtTime(secs);
      const hasLoop = lp.n > 0;
      lp.tr.forEach(([st, pos, tl], t) => {
        const r = rows[t];
        if (!r) return;
        let title = "REC", hint = hasLoop ? "add a layer" : "start a loop", cls = "";
        if (st === 1) { cls = "rec"; hint = "press to play"; }
        else if (st === 2) { title = "PLAY"; cls = "play"; hint = "press to overdub"; }
        else if (st === 3) { title = "DUB"; cls = "dub"; hint = "press to play"; }
        if (lp.ci === t) { title = "COUNT"; cls = "count"; hint = Math.round(lp.cp * 100) + "%  · press to cancel"; }
        r.stateBtn.className = "state-btn " + cls;
        r.stateBtn.firstChild.textContent = title;
        r.stateBtn.lastChild.textContent = hint;
        r.fillbar.style.width = st === 0 ? "0" : "100%";
        r.head.style.display = st === 0 || !lp.r ? "none" : "block";
        r.head.style.left = pos * 100 + "%";
        r.len.textContent = st === 0 ? "" : fmtTime(tl);
        r.reamp.disabled = st !== 2;
        r.reamp.style.opacity = st === 2 ? 1 : 0.4;
        r.clear.disabled = st === 0;
      });
    });
  }

  function fmtTime(s) {
    s = Math.max(0, s || 0);
    const m = Math.floor(s / 60);
    return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
  }

  // ---------------------------------------------------------------------------------- drums
  const LANE_COLOURS = [["crash", "#b47cff"], ["ride", "#35e08a"], ["open", "#8ae8ff"], ["hat", "#29d3ff"],
                        ["tom", "#ffc740"], ["clap", "#ffc740"], ["rim", "#ffc740"], ["snare", "#ff7a1a"], ["kick", "#ff3d6e"]];
  const laneColour = (name) => (LANE_COLOURS.find(([k]) => name.toLowerCase().includes(k)) || [0, "#8b93a5"])[1];

  function buildDrums(drums) {
    const root = page("drums");
    root.replaceChildren();

    const playBtn = h("button.play-btn", { onclick: () => toggle("drumOn"), "aria-label": "Start / stop the drums" }, "▶");
    watch("drumOn", (q) => { playBtn.classList.toggle("on", q.n > 0.5); playBtn.textContent = q.n > 0.5 ? "■" : "▶"; });

    const phrase = h("div.phrase", [1, 2, 3, 4].map((n) => h("i", n === 4 ? "FILL" : n)));
    const head = h("div.drum-head", playBtn, bpmControl(), switchFor("drumFills", "Fills"),
      h("div.labelled", { style: { flex: "1", "min-width": "240px" } }, h("span.name", "Volume"), slider("drumVolume", "var(--pink)")),
      phrase);

    const genreChips = chipsFor("drumGenre", { cls: "genres" });
    const variations = h("div.variations");
    const pattern = h("div.panel.pattern");
    root.append(head, h("p.kicker", "Genre"), genreChips, h("p.kicker", "Variation"), variations, pattern);

    let shownPattern = -1, cells = [];
    const renderVariations = () => {
      const g = choiceIndex(param("drumGenre")), v = choiceIndex(param("drumVariation"));
      const vars = (drums[g] || { v: [] }).v;
      variations.replaceChildren(...vars.map((pv, i) =>
        h("button.chip" + (i === v ? ".on" : ""), { onclick: () => setParam("drumVariation", i / 2) }, pv.n, h("small", pv.d))));
    };
    const renderPattern = (index) => {
      if (index === shownPattern) return;
      shownPattern = index;
      const g = drums[Math.floor(index / 3)], pv = g && g.v[index % 3];
      if (!pv) { pattern.replaceChildren(); cells = []; return; }
      const steps = pv.lanes.length ? pv.lanes[0][1].length : 0;
      cells = [];
      pattern.replaceChildren(h("div.muted", { style: { "font-size": "12px", "margin-bottom": "8px" } },
        `${g.n} · ${pv.n}  —  ${steps / (pv.spb * 4)} bar${steps > pv.spb * 4 ? "s" : ""}, ${pv.spb === 3 ? "triplet" : "16th"} grid`),
        ...pv.lanes.map(([name, str]) => {
          const row = h("div.steps", { style: { "grid-template-columns": `repeat(${steps}, 1fr)`, "--lc": laneColour(name) } },
            [...str].map((ch, i) => {
              const v = +ch;
              const cell = h("i" + (v ? ".hit" : i % pv.spb === 0 ? ".beat" : ""), v ? { style: { "--v": v / 9 } } : null);
              (cells[i] = cells[i] || []).push(cell);
              return cell;
            }));
          return h("div.lane", h("span", name), row);
        }));
    };

    watch("drumGenre", () => { genreChips.querySelectorAll(".chip").forEach((b) => b.classList.remove("playing")); renderVariations(); });
    watch("drumVariation", renderVariations);
    let lastStep = -1;
    onStatus((s) => {
      const [step, pat, bar, fill] = s.dr;
      const running = step >= 0;
      const selected = choiceIndex(param("drumGenre")) * 3 + choiceIndex(param("drumVariation"));
      renderPattern(running ? pat : selected);
      genreChips.querySelectorAll(".chip").forEach((b, i) => b.classList.toggle("playing", running && Math.floor(pat / 3) === i));
      pattern.classList.toggle("fill", running && fill);
      if (cells[lastStep]) cells[lastStep].forEach((c) => c.classList.remove("now"));
      lastStep = running && !fill ? step : -1;
      if (cells[lastStep]) cells[lastStep].forEach((c) => c.classList.add("now"));
      [...phrase.children].forEach((el, i) => {
        el.classList.toggle("on", running && bar === i && !(fill && i === 3));
        el.classList.toggle("fill", running && fill && i === 3);
      });
    });
  }

  /** BPM readout with -/+ (hold to repeat), shared by the metronome and the drums */
  function bpmControl() {
    const value = h("b", "120");
    watch("metroBpm", (q) => { value.textContent = parseInt(q.text, 10) || q.text; });
    const nudge = (d) => {
      const p = param("metroBpm");
      const cur = parseFloat(p.text) || 120;
      const next = clamp(Math.round(cur) + d, p.meta.min, p.meta.max);
      p.text = String(next);
      p.holdUntil = now() + 450;
      notify(p);
      setReal("metroBpm", next);
    };
    return h("div.bpm", repeatButton("−", () => nudge(-1)), h("div", { style: { "text-align": "center" } }, value, h("br"), h("small", "BPM")),
             repeatButton("+", () => nudge(1)));
  }

  // ---------------------------------------------------------------------------------- tools
  const SHIFTS = [["Std", 0], ["Eb", -1], ["D", -2], ["C#", -3], ["C", -4], ["B", -5], ["-Oct", -12], ["+Oct", 12]];
  function buildTools() {
    const root = page("tools");
    root.replaceChildren();

    // Metronome
    const lights = h("div.beat-lights");
    const renderLights = () => {
      const n = choiceIndex(param("metroBeats")) + 1;
      if (lights.children.length !== n) lights.replaceChildren(...Array.from({ length: n }, (_, i) => h("i" + (i === 0 ? ".first" : ""))));
    };
    watch("metroBeats", renderLights);
    onStatus((s) => {
      const beat = isOn("metroOn") || s.dr[0] >= 0 ? s.mb[0] : -1;
      [...lights.children].forEach((el, i) => el.classList.toggle("on", i === beat));
    });
    const metro = h("div.panel.stack",
      h("div.row", switchFor("metroOn", "Metronome"), h("div", { style: { "margin-left": "auto" } }, lights)),
      h("div.row", bpmControl(), h("div.row", { style: { gap: "8px", "margin-left": "auto" } },
        selectFor("metroBeats"), h("span.muted", "/"), selectFor("metroNote"))),
      chipsFor("metroSound"),
      sliderRow("metroVolume", "Volume"),
      switchFor("metroAccent", "Accent the downbeat"));

    // Riff recorder
    const recBtn = h("button.rec-btn", { onclick: () => send({ t: "riff" }) }, h("i"), h("span", "REC"));
    const recTime = h("div", { style: { "font-size": "28px", "text-align": "center", color: "var(--cyan)" } }, "0:00.0");
    onStatus((s) => {
      const [rec, secs] = s.rf;
      recBtn.classList.toggle("on", rec);
      recBtn.lastChild.textContent = rec ? "STOP" : "REC";
      recTime.textContent = fmtTime(rec ? secs : 0);
      recTime.style.color = rec ? "var(--bad)" : "var(--cyan)";
    });
    const riffs = h("div.panel.stack", recBtn, recTime,
      h("p.muted", { style: { margin: "0", "font-size": "13px", "line-height": "1.5" } },
        "Records exactly what you hear - amp, pedals, effects and playing loops, without the metronome or drums - "
        + "into RigSim's RIFFS list on the PC."));

    // Pitch shifter
    const semis = h("b", { style: { "font-size": "30px", "min-width": "90px", "text-align": "center" } }, "0 st");
    watch("pitchSemis", (q) => { semis.textContent = q.text; });
    const shiftBy = (d) => {
      const cur = parseFloat(param("pitchSemis").text) || 0;
      setReal("pitchSemis", clamp(Math.round(cur) + d, -12, 12));
    };
    const quick = h("div.chips", SHIFTS.map(([label, st]) => h("button.chip", {
      onclick: () => { setReal("pitchSemis", st); setReal("pitchCents", 0); if (st !== 0) setParam("pitchOn", 1); } }, label)));
    const pitch = h("div.panel.stack",
      switchFor("pitchOn", "Pitch shifter / virtual tuning"),
      h("div.row", repeatButton("−", () => shiftBy(-1)), semis, repeatButton("+", () => shiftBy(1))),
      quick,
      sliderRow("pitchCents", "Fine", "var(--pink)"),
      sliderRow("pitchMix", "Mix", "var(--pink)"));

    root.append(h("div.grid2",
      h("div", h("p.kicker", "Metronome"), metro),
      h("div", h("p.kicker", "Riff recorder"), riffs),
      h("div", h("p.kicker", "Pitch shifter"), pitch)));
  }

  // ===================================================================================== hosted launcher
  // RigSim serves this page over plain http on the local network. A copy hosted over https (GitHub Pages)
  // can't open a ws:// connection to the PC (browsers block mixed content), so there it becomes a
  // launcher: it asks for RigSim's address and pairing code and opens the remote that RigSim serves.
  const hosted = (location.protocol === "https:" && !query.get("host")) || query.has("launcher");   // ?launcher to test

  function parseAddress(text) {
    let t = text.trim();
    if (!t) return null;
    if (!/^[a-z]+:\/\//i.test(t)) t = "http://" + t;
    try {
      const u = new URL(t);
      if (!u.hostname) return null;
      return { host: u.hostname + ":" + (u.port || "8765"), k: (u.searchParams.get("k") || "").toUpperCase() };
    } catch { return null; }
  }

  function showLauncher() {
    overlay.hidden = false;
    $("#overlayTitle").textContent = "Open RigSim Remote";
    $("#overlayText").innerHTML = "Enter the address and pairing code shown in RigSim under <b>Settings &rsaquo; Web remote</b>. "
                                + "Easiest: scan the QR code there with this device's camera.";
    pairForm.hidden = true;
    $("#spinner").hidden = true;
    const form = $("#launchForm"), addr = $("#launchAddr"), lc = $("#launchCode"), err = $("#launchErr");
    form.hidden = false;
    addr.value = store.get("addr", "");
    lc.value = code;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const a = parseAddress(addr.value);
      const c = (lc.value.replace(/\s+/g, "") || (a && a.k) || "").toUpperCase();
      err.hidden = !!(a && c.length >= 4);
      if (!a) { err.textContent = "Enter the address shown in RigSim, e.g. 192.168.0.6:8765"; addr.focus(); return; }
      if (c.length < 4) { err.textContent = "Enter the pairing code shown in RigSim."; lc.focus(); return; }
      store.set("addr", a.host);
      store.set("k", c);
      location.href = `http://${a.host}/?k=${encodeURIComponent(c)}`;
    });
  }

  // ===================================================================================== go
  if (hosted) showLauncher();
  else connect();
})();
