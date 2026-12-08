import { PhoneDecoder, parseBinaryVideoFrame } from "./decoder.js";
import { createInputController, HARDWARE_KEYCODES } from "./input.js";

const state = {
  owner: "",
  view: { mode: "wall", serial: null },
  phones: new Map(),
  decoders: new Map(),
  videoStates: new Map(),
  watched: new Set(),
  ws: null,
  wsConnected: false,
  reconnectTimer: null,
  historyTimer: null,
  cards: new Map(),
  attachedFocusSerial: null,
};

const dom = {
  brandHome: document.getElementById("brand-home"),
  wsPill: document.getElementById("ws-pill"),
  wsLabel: document.getElementById("ws-label"),
  summaryCounts: document.getElementById("summary-counts"),
  ownerLabel: document.getElementById("owner-label"),
  wallView: document.getElementById("wall-view"),
  wallEmpty: document.getElementById("wall-empty"),
  wallGrid: document.getElementById("wall-grid"),
  focusView: document.getElementById("focus-view"),
  backBtn: document.getElementById("back-btn"),
  switcher: document.getElementById("switcher"),
  focusName: document.getElementById("focus-name"),
  focusSub: document.getElementById("focus-sub"),
  focusBanner: document.getElementById("focus-banner"),
  phoneBezel: document.getElementById("phone-bezel"),
  bezelScreen: document.getElementById("bezel-screen"),
  focusCanvas: document.getElementById("focus-canvas"),
  focusOverlay: document.getElementById("focus-overlay"),
  focusOverlayTitle: document.getElementById("focus-overlay-title"),
  focusOverlayDetail: document.getElementById("focus-overlay-detail"),
  hwBar: document.getElementById("hw-bar"),
  leaseBadge: document.getElementById("lease-badge"),
  leaseDetail: document.getElementById("lease-detail"),
  takeBtn: document.getElementById("take-btn"),
  releaseBtn: document.getElementById("release-btn"),
  historyCount: document.getElementById("history-count"),
  historyList: document.getElementById("history-list"),
  toast: document.getElementById("toast"),
};

let toastTimer = null;
function showToast(text) {
  dom.toast.textContent = text;
  dom.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.hidden = true;
  }, 2600);
}

const ANDROID_ONLY_HW_KEYS = new Set(["APP_SWITCH"]);

function activePhones() {
  return [...state.phones.values()].filter((p) => p.state === "device");
}

function phoneTitle(phone) {
  return phone?.name || phone?.model || phone?.serial || "—";
}

function phoneMeta(phone) {
  const parts = [];
  if (phone.model) parts.push(phone.model);
  if (phone.platform === "ios") {
    parts.push(phone.osVersion ? `iOS ${phone.osVersion}` : "iOS");
    if (phone.kind === "simulator") parts.push("sim");
  } else if (phone.android) {
    parts.push(`Android ${phone.android}`);
  }
  if (typeof phone.battery === "number") parts.push(`${phone.battery}%`);
  if (typeof phone.tempC === "number") parts.push(`${Math.round(phone.tempC)}°C`);
  return parts.join(" · ") || phone.serial;
}

function getPhoneStatus(phone) {
  if (!phone || phone.state !== "device") {
    return { kind: "offline", canDrive: false, canTake: false, label: phone?.state ?? "offline" };
  }
  if (!phone.lease) {
    return { kind: "free", canDrive: false, canTake: true, label: "free" };
  }
  if (phone.lease.owner === state.owner) {
    return { kind: "controlling", canDrive: true, canTake: false, label: "you · controlling" };
  }
  return {
    kind: "held",
    canDrive: false,
    canTake: false,
    label: `${phone.lease.owner} · ${phone.lease.task}`,
  };
}

function sendWs(payload) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
  state.ws.send(JSON.stringify(payload));
  return true;
}

async function takeLease(serial) {
  const res = await fetch(`/api/phones/${encodeURIComponent(serial)}/lease`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: "live watch" }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    showToast(body.error || "Cannot take control");
    return false;
  }
  sendWs({ type: "refresh" });
  return true;
}

async function releaseLease(serial) {
  const res = await fetch(`/api/phones/${encodeURIComponent(serial)}/lease`, { method: "DELETE" });
  if (!res.ok && res.status !== 204) {
    const body = await res.json().catch(() => ({}));
    showToast(body.error || "Cannot release");
    return;
  }
  sendWs({ type: "refresh" });
}

const input = createInputController({
  state,
  getPhoneStatus,
  sendWs,
  takeLease,
  onFocusChange: () => {},
  showToast,
});

function ensureDecoder(serial) {
  let dec = state.decoders.get(serial);
  if (!dec) {
    dec = new PhoneDecoder(serial, (_serial, info) => {
      if (
        state.view.mode === "focus" &&
        state.view.serial === serial &&
        info.width > 0 &&
        info.height > 0
      ) {
        dom.bezelScreen.style.aspectRatio = `${info.width} / ${info.height}`;
      }
      if (info.hasFrame) {
        const prev = state.videoStates.get(serial) ?? {};
        state.videoStates.set(serial, {
          ...prev,
          phase: "streaming",
          width: info.width,
          height: info.height,
        });
        renderOverlays(serial);
      }
    });
    state.decoders.set(serial, dec);
  }
  return dec;
}

function syncWatches() {
  if (!state.wsConnected) return;
  const desired = new Set();
  if (state.view.mode === "focus" && state.view.serial) {
    const phone = state.phones.get(state.view.serial);
    if (phone?.state === "device") desired.add(phone.serial);
  } else {
    for (const phone of state.phones.values()) {
      if (phone.state === "device") desired.add(phone.serial);
    }
  }
  for (const serial of [...state.watched]) {
    if (!desired.has(serial)) {
      sendWs({ type: "unwatch", serial });
      state.watched.delete(serial);
      state.decoders.get(serial)?.dispose();
      state.decoders.delete(serial);
    }
  }
  for (const serial of desired) {
    if (!state.watched.has(serial)) {
      state.watched.add(serial);
      state.videoStates.set(serial, { phase: "connecting" });
      sendWs({ type: "watch", serial });
    }
  }
}

function renderOverlays(serial) {
  const phone = state.phones.get(serial);
  const vs = state.videoStates.get(serial) ?? { phase: "connecting" };
  const offline = Boolean(phone && phone.state !== "device");
  const title = offline ? phone.state : vs.phase === "error" ? "Stream error" : "Connecting";
  const detail = offline ? "" : (vs.message ?? "");
  const hidden = !offline && vs.phase === "streaming";
  const card = state.cards.get(serial);
  if (card) {
    card.overlay.hidden = hidden;
    card.overlayTitle.textContent = title;
    card.overlayDetail.textContent = detail;
  }
  if (state.view.mode === "focus" && state.view.serial === serial) {
    dom.focusOverlay.hidden = hidden;
    dom.focusOverlayTitle.textContent = title;
    dom.focusOverlayDetail.textContent = detail;
  }
}

function renderWall() {
  const list = activePhones();
  dom.wallEmpty.hidden = list.length > 0;
  const present = new Set(list.map((p) => p.serial));
  for (const [serial, card] of [...state.cards.entries()]) {
    if (!present.has(serial)) {
      card.el.remove();
      state.cards.delete(serial);
    }
  }
  for (const phone of list) {
    let card = state.cards.get(phone.serial);
    if (!card) {
      const el = document.createElement("article");
      el.className = "phone-card";
      el.innerHTML = `
        <div class="card-head">
          <h3 class="card-name mono"></h3>
          <div class="card-sub mono"></div>
        </div>
        <div class="card-screen">
          <canvas class="phone-canvas"></canvas>
          <div class="stream-overlay">
            <span class="overlay-badge mono">Connecting</span>
            <p class="overlay-detail"></p>
          </div>
        </div>
        <div class="card-foot">
          <div class="card-lease mono"></div>
        </div>
      `;
      el.addEventListener("click", () => {
        location.hash = `#phone/${encodeURIComponent(phone.serial)}`;
      });
      dom.wallGrid.appendChild(el);
      card = {
        el,
        name: el.querySelector(".card-name"),
        sub: el.querySelector(".card-sub"),
        canvas: el.querySelector(".phone-canvas"),
        overlay: el.querySelector(".stream-overlay"),
        overlayTitle: el.querySelector(".overlay-badge"),
        overlayDetail: el.querySelector(".overlay-detail"),
        lease: el.querySelector(".card-lease"),
      };
      state.cards.set(phone.serial, card);
    }
    const status = getPhoneStatus(phone);
    card.el.dataset.state = status.kind;
    card.name.textContent = phoneTitle(phone);
    card.sub.textContent = phoneMeta(phone);
    card.lease.textContent = status.label;
    ensureDecoder(phone.serial).attachCanvas(card.canvas);
    renderOverlays(phone.serial);
  }
}

function renderFocus() {
  const serial = state.view.serial;
  const phone = serial ? state.phones.get(serial) : null;
  const tabs = activePhones();
  if (phone && phone.state !== "device") tabs.push(phone);
  dom.switcher.replaceChildren();
  for (const p of tabs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "switch-tab";
    btn.setAttribute("aria-selected", String(p.serial === serial));
    btn.textContent = phoneTitle(p);
    btn.addEventListener("click", () => {
      location.hash = `#phone/${encodeURIComponent(p.serial)}`;
    });
    dom.switcher.appendChild(btn);
  }

  if (!phone) {
    dom.focusName.textContent = serial || "—";
    dom.focusSub.textContent = "Disconnected";
    dom.focusBanner.textContent = "offline";
    return;
  }

  const status = getPhoneStatus(phone);
  dom.focusName.textContent = phoneTitle(phone);
  dom.focusSub.textContent = phoneMeta(phone);
  dom.phoneBezel.dataset.state = status.kind;
  dom.focusBanner.textContent =
    status.kind === "controlling"
      ? "live control · click, drag, scroll, type, or paste"
      : status.kind === "free"
        ? "read-only · click screen or Take control to drive"
        : `read-only · ${status.label}`;
  dom.leaseBadge.textContent = status.kind;
  dom.leaseDetail.textContent = phone.lease
    ? `${phone.lease.owner} · ${phone.lease.task}`
    : "No active lease on this device.";
  dom.takeBtn.hidden = status.kind === "controlling";
  dom.takeBtn.disabled = !status.canTake;
  dom.releaseBtn.hidden = status.kind !== "controlling";
  const isIos = phone.platform === "ios";
  for (const btn of dom.hwBar.querySelectorAll(".hw-btn")) {
    btn.disabled = !status.canDrive || (isIos && ANDROID_ONLY_HW_KEYS.has(btn.dataset.hwKey));
  }

  if (state.attachedFocusSerial !== serial) {
    if (state.attachedFocusSerial) {
      state.decoders.get(state.attachedFocusSerial)?.detachCanvas(dom.focusCanvas);
    }
    state.attachedFocusSerial = serial;
  }
  ensureDecoder(serial).attachCanvas(dom.focusCanvas);
  renderOverlays(serial);
  input.reconcile();
}

async function refreshHistory() {
  if (state.view.mode !== "focus" || !state.view.serial) return;
  try {
    const res = await fetch(`/api/phones/${encodeURIComponent(state.view.serial)}/history`);
    if (!res.ok) return;
    const data = await res.json();
    const events = Array.isArray(data.events) ? data.events.slice(0, 30) : [];
    dom.historyCount.textContent = String(events.length);
    const rows = events.map((ev) => {
      const row = document.createElement("div");
      row.className = "history-row mono";
      const top = document.createElement("div");
      top.className = "history-top";
      const actionSpan = document.createElement("span");
      actionSpan.textContent = `${ev.action ?? ""} (${ev.status ?? ""})`;
      const timeSpan = document.createElement("span");
      timeSpan.textContent = ev.at ? new Date(ev.at * 1000).toLocaleTimeString() : "";
      top.append(actionSpan, timeSpan);
      const whyDiv = document.createElement("div");
      whyDiv.className = "history-why";
      whyDiv.textContent = `${ev.owner ?? ""}${ev.why ? ` · ${ev.why}` : ""}`;
      row.append(top, whyDiv);
      return row;
    });
    dom.historyList.replaceChildren(...rows);
  } catch {}
}

function renderRoute() {
  const match = /^#phone\/(.+)$/.exec(location.hash);
  if (match) {
    state.view = { mode: "focus", serial: decodeURIComponent(match[1]) };
  } else {
    state.view = { mode: "wall", serial: null };
    input.flush();
  }
  dom.wallView.hidden = state.view.mode !== "wall";
  dom.focusView.hidden = state.view.mode !== "focus";
  if (state.view.mode === "wall") renderWall();
  else {
    renderFocus();
    void refreshHistory();
  }
  syncWatches();
}

function connectWs() {
  clearTimeout(state.reconnectTimer);
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;
  dom.wsPill.dataset.state = "connecting";
  dom.wsLabel.textContent = "connecting";

  ws.addEventListener("open", () => {
    state.wsConnected = true;
    dom.wsPill.dataset.state = "ready";
    dom.wsLabel.textContent = "live";
    syncWatches();
  });

  ws.addEventListener("message", (event) => {
    if (event.data instanceof ArrayBuffer) {
      const frame = parseBinaryVideoFrame(event.data);
      if (!frame) return;
      ensureDecoder(frame.serial).handlePacket(frame);
      const vs = state.videoStates.get(frame.serial);
      if (vs?.phase !== "streaming") {
        state.videoStates.set(frame.serial, { ...(vs ?? {}), phase: "streaming" });
        renderOverlays(frame.serial);
      }
      return;
    }
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type === "ready") {
      state.owner = msg.owner || "";
      dom.ownerLabel.textContent = state.owner || "—";
      if (msg.initialSerial && !location.hash) {
        location.hash = `#phone/${encodeURIComponent(msg.initialSerial)}`;
      }
    } else if (msg.type === "phones") {
      state.phones.clear();
      for (const p of msg.phones ?? []) state.phones.set(p.serial, p);
      const c = msg.counts ?? { active: 0, busy: 0 };
      dom.summaryCounts.textContent = `${c.active} ready · ${c.busy} busy`;
      if (state.view.mode === "wall") renderWall();
      else renderFocus();
      syncWatches();
    } else if (msg.type === "video.meta") {
      const dec = ensureDecoder(msg.serial);
      dec.setCodec(msg.codec || "h264");
      dec.setMetaDimensions(msg.width, msg.height);
      state.videoStates.set(msg.serial, {
        phase: "streaming",
        width: msg.width,
        height: msg.height,
      });
      if (
        state.view.mode === "focus" &&
        state.view.serial === msg.serial &&
        msg.width &&
        msg.height
      ) {
        dom.bezelScreen.style.aspectRatio = `${msg.width} / ${msg.height}`;
      }
      renderOverlays(msg.serial);
    } else if (msg.type === "video.error") {
      state.watched.delete(msg.serial);
      state.videoStates.set(msg.serial, { phase: "error", message: msg.message || msg.error });
      renderOverlays(msg.serial);
    } else if (msg.type === "control.error") {
      showToast(msg.error || "Control refused");
    }
  });

  ws.addEventListener("close", () => {
    state.wsConnected = false;
    state.watched.clear();
    dom.wsPill.dataset.state = "connecting";
    dom.wsLabel.textContent = "reconnecting";
    input.flush();
    state.reconnectTimer = setTimeout(connectWs, 1500);
  });
}

dom.brandHome.addEventListener("click", () => {
  location.hash = "";
});
dom.backBtn.addEventListener("click", () => {
  location.hash = "";
});
dom.takeBtn.addEventListener("click", () => {
  if (state.view.serial) void takeLease(state.view.serial);
});
dom.releaseBtn.addEventListener("click", () => {
  if (state.view.serial) void releaseLease(state.view.serial);
});
for (const btn of dom.hwBar.querySelectorAll(".hw-btn")) {
  btn.addEventListener("click", () => {
    const code = HARDWARE_KEYCODES[btn.dataset.hwKey];
    if (!state.view.serial || code === undefined) return;
    sendWs({ type: "key", serial: state.view.serial, action: "down", keycode: code, meta: 0 });
    sendWs({ type: "key", serial: state.view.serial, action: "up", keycode: code, meta: 0 });
  });
}

window.addEventListener("hashchange", renderRoute);
input.bind();
renderRoute();
connectWs();
state.historyTimer = setInterval(refreshHistory, 2500);
