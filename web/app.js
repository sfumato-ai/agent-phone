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
  return [...state.phones.values()].filter((phone) => phone.state === "device");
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
  if (phone?.state !== "device") {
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
  const response = await fetch(`/api/phones/${encodeURIComponent(serial)}/lease`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task: "live watch" }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    showToast(body.error || "Cannot take control");
    return false;
  }
  sendWs({ type: "refresh" });
  return true;
}

async function releaseLease(serial) {
  const response = await fetch(`/api/phones/${encodeURIComponent(serial)}/lease`, {
    method: "DELETE",
  });
  if (!response.ok && response.status !== 204) {
    const body = await response.json().catch(() => ({}));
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
  let decoder = state.decoders.get(serial);
  if (!decoder) {
    decoder = new PhoneDecoder(serial, (_serial, info) => {
      if (
        state.view.mode === "focus" &&
        state.view.serial === serial &&
        info.width > 0 &&
        info.height > 0
      ) {
        dom.bezelScreen.style.aspectRatio = `${info.width} / ${info.height}`;
      }
      if (info.hasFrame) {
        const previous = state.videoStates.get(serial) ?? {};
        state.videoStates.set(serial, {
          ...previous,
          phase: "streaming",
          width: info.width,
          height: info.height,
        });
        renderOverlays(serial);
      }
    });
    state.decoders.set(serial, decoder);
  }
  return decoder;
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
  const videoState = state.videoStates.get(serial) ?? { phase: "connecting" };
  const offline = Boolean(phone && phone.state !== "device");
  const title = offline
    ? phone.state
    : videoState.phase === "error"
      ? "Stream error"
      : "Connecting";
  const detail = offline ? "" : (videoState.message ?? "");
  const hidden = !offline && videoState.phase === "streaming";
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
  const present = new Set(list.map((phone) => phone.serial));
  for (const [serial, card] of [...state.cards.entries()]) {
    if (!present.has(serial)) {
      card.element.remove();
      state.cards.delete(serial);
    }
  }
  for (const phone of list) {
    let card = state.cards.get(phone.serial);
    if (!card) {
      const cardElement = document.createElement("article");
      cardElement.className = "phone-card";
      cardElement.innerHTML = `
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
      cardElement.addEventListener("click", () => {
        location.hash = `#phone/${encodeURIComponent(phone.serial)}`;
      });
      dom.wallGrid.appendChild(cardElement);
      card = {
        element: cardElement,
        name: cardElement.querySelector(".card-name"),
        sub: cardElement.querySelector(".card-sub"),
        canvas: cardElement.querySelector(".phone-canvas"),
        overlay: cardElement.querySelector(".stream-overlay"),
        overlayTitle: cardElement.querySelector(".overlay-badge"),
        overlayDetail: cardElement.querySelector(".overlay-detail"),
        lease: cardElement.querySelector(".card-lease"),
      };
      state.cards.set(phone.serial, card);
    }
    const status = getPhoneStatus(phone);
    card.element.dataset.state = status.kind;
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
  for (const tabPhone of tabs) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "switch-tab";
    button.setAttribute("aria-selected", String(tabPhone.serial === serial));
    button.textContent = phoneTitle(tabPhone);
    button.addEventListener("click", () => {
      location.hash = `#phone/${encodeURIComponent(tabPhone.serial)}`;
    });
    dom.switcher.appendChild(button);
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
  for (const button of dom.hwBar.querySelectorAll(".hw-btn")) {
    button.disabled = !status.canDrive || (isIos && ANDROID_ONLY_HW_KEYS.has(button.dataset.hwKey));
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
    const response = await fetch(`/api/phones/${encodeURIComponent(state.view.serial)}/history`);
    if (!response.ok) return;
    const data = await response.json();
    const events = Array.isArray(data.events) ? data.events.slice(0, 30) : [];
    dom.historyCount.textContent = String(events.length);
    const rows = events.map((event) => {
      const row = document.createElement("div");
      row.className = "history-row mono";
      const top = document.createElement("div");
      top.className = "history-top";
      const actionSpan = document.createElement("span");
      actionSpan.textContent = `${event.action ?? ""} (${event.status ?? ""})`;
      const timeSpan = document.createElement("span");
      timeSpan.textContent = event.at ? new Date(event.at * 1000).toLocaleTimeString() : "";
      top.append(actionSpan, timeSpan);
      const whyDiv = document.createElement("div");
      whyDiv.className = "history-why";
      whyDiv.textContent = `${event.owner ?? ""}${event.why ? ` · ${event.why}` : ""}`;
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
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${location.host}/ws`);
  socket.binaryType = "arraybuffer";
  state.ws = socket;
  dom.wsPill.dataset.state = "connecting";
  dom.wsLabel.textContent = "connecting";

  socket.addEventListener("open", () => {
    state.wsConnected = true;
    dom.wsPill.dataset.state = "ready";
    dom.wsLabel.textContent = "live";
    syncWatches();
  });

  socket.addEventListener("message", (event) => {
    if (event.data instanceof ArrayBuffer) {
      const frame = parseBinaryVideoFrame(event.data);
      if (!frame) return;
      ensureDecoder(frame.serial).handlePacket(frame);
      const videoState = state.videoStates.get(frame.serial);
      if (videoState?.phase !== "streaming") {
        state.videoStates.set(frame.serial, { ...(videoState ?? {}), phase: "streaming" });
        renderOverlays(frame.serial);
      }
      return;
    }
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === "ready") {
      state.owner = message.owner || "";
      dom.ownerLabel.textContent = state.owner || "—";
      if (message.initialSerial && !location.hash) {
        location.hash = `#phone/${encodeURIComponent(message.initialSerial)}`;
      }
    } else if (message.type === "phones") {
      state.phones.clear();
      for (const phone of message.phones ?? []) state.phones.set(phone.serial, phone);
      const counts = message.counts ?? { active: 0, busy: 0 };
      dom.summaryCounts.textContent = `${counts.active} ready · ${counts.busy} busy`;
      if (state.view.mode === "wall") renderWall();
      else renderFocus();
      syncWatches();
    } else if (message.type === "video.meta") {
      const decoder = ensureDecoder(message.serial);
      decoder.setCodec(message.codec || "h264");
      decoder.setMetaDimensions(message.width, message.height);
      state.videoStates.set(message.serial, {
        phase: "streaming",
        width: message.width,
        height: message.height,
      });
      if (
        state.view.mode === "focus" &&
        state.view.serial === message.serial &&
        message.width &&
        message.height
      ) {
        dom.bezelScreen.style.aspectRatio = `${message.width} / ${message.height}`;
      }
      renderOverlays(message.serial);
    } else if (message.type === "video.error") {
      state.watched.delete(message.serial);
      state.videoStates.set(message.serial, {
        phase: "error",
        message: message.message || message.error,
      });
      renderOverlays(message.serial);
    } else if (message.type === "control.error") {
      showToast(message.error || "Control refused");
    }
  });

  socket.addEventListener("close", () => {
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
for (const button of dom.hwBar.querySelectorAll(".hw-btn")) {
  button.addEventListener("click", () => {
    const code = HARDWARE_KEYCODES[button.dataset.hwKey];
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
