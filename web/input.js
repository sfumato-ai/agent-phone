const WHEEL_LINE_PX = 40;
const WHEEL_SCROLL_DIVISOR = 120;
const WHEEL_Y_MIN_PX = 1.5;
const WHEEL_SCROLL_MAX = 16;
const WHEEL_X_TRIGGER_PX = 14;
const WHEEL_X_SPIKE_MIN_PX = 20;
const WHEEL_X_IDLE_UNLOCK_MS = 220;
const SWIPE_ANIM_STEPS = 7;
const SWIPE_ANIM_INTERVAL_MS = 16;
const MAX_PASTE_CHARS = 5000;

const META_SHIFT_ON = 1;
const META_ALT_ON = 2;
const META_CTRL_ON = 4096;

export const HARDWARE_KEYCODES = {
  BACK: 4,
  HOME: 3,
  APP_SWITCH: 187,
  WAKEUP: 224,
  SLEEP: 223,
  VOLUME_DOWN: 25,
  VOLUME_UP: 24,
};

const BASE_KEYS = {};
const SHIFTED_SYMBOLS = {};
for (let i = 0; i < 10; i++) {
  BASE_KEYS[String(i)] = 7 + i;
  SHIFTED_SYMBOLS[")!@#$%^&*("[i]] = 7 + i;
}
for (let i = 0; i < 26; i++) BASE_KEYS[String.fromCharCode(97 + i)] = 29 + i;
for (const [base, shifted, code] of [
  [",", "<", 55],
  [".", ">", 56],
  ["`", "~", 68],
  ["-", "_", 69],
  ["=", "+", 70],
  ["[", "{", 71],
  ["]", "}", 72],
  ["\\", "|", 73],
  [";", ":", 74],
  ["'", '"', 75],
  ["/", "?", 76],
]) {
  BASE_KEYS[base] = code;
  SHIFTED_SYMBOLS[shifted] = code;
}

const SPECIAL_KEYS = {
  " ": 62,
  Enter: 66,
  Backspace: 67,
  Tab: 61,
  Escape: 4,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Delete: 112,
  Home: 122,
  End: 123,
};

const KEYCODE_LABELS = {
  3: "Home",
  4: "Back",
  19: "Up",
  20: "Down",
  21: "Left",
  22: "Right",
  24: "Vol+",
  25: "Vol-",
  61: "Tab",
  62: "Space",
  66: "Enter",
  67: "Backspace",
  112: "Delete",
  122: "MoveHome",
  123: "MoveEnd",
  187: "Recents",
  223: "Sleep",
  224: "Wake",
};
for (const [ch, code] of Object.entries(BASE_KEYS)) {
  if (!Object.hasOwn(KEYCODE_LABELS, code)) {
    KEYCODE_LABELS[code] = ch.length === 1 ? ch.toUpperCase() : ch;
  }
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function isEditableElement(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

export function mapKeyboardEvent(event) {
  const { key, shiftKey, altKey, ctrlKey } = event;
  const extraMeta = (altKey ? META_ALT_ON : 0) | (ctrlKey ? META_CTRL_ON : 0);

  if (Object.hasOwn(SPECIAL_KEYS, key)) {
    return { keycode: SPECIAL_KEYS[key], meta: extraMeta | (shiftKey ? META_SHIFT_ON : 0) };
  }
  if (Object.hasOwn(SHIFTED_SYMBOLS, key)) {
    return { keycode: SHIFTED_SYMBOLS[key], meta: META_SHIFT_ON | extraMeta };
  }
  if (key.length === 1) {
    const lower = key.toLowerCase();
    if (Object.hasOwn(BASE_KEYS, lower)) {
      const isUpper = key >= "A" && key <= "Z";
      return {
        keycode: BASE_KEYS[lower],
        meta: extraMeta | (isUpper || shiftKey ? META_SHIFT_ON : 0),
      };
    }
  }
  return null;
}

export function formatKeyLabel(keycode, meta = 0) {
  const mods = [];
  if (meta & META_CTRL_ON) mods.push("Ctrl");
  if (meta & META_ALT_ON) mods.push("Alt");
  if (meta & META_SHIFT_ON) mods.push("Shift");
  const label = KEYCODE_LABELS[keycode] ?? `#${keycode}`;
  return mods.length > 0 ? `${mods.join("+")}+${label}` : label;
}

export function createInputController(deps) {
  const { state, getPhoneStatus, sendWs, takeLease, onFocusChange, showToast } = deps;
  const bezelScreen = document.getElementById("bezel-screen");
  const focusCanvas = document.getElementById("focus-canvas");
  const rippleLayer = document.getElementById("focus-ripple-layer");

  let pointerGesture = null;
  let swipeAnim = null;
  const wheelY = { rafId: 0, serial: null, x: 0, y: 0, width: 0, height: 0, accumDeltaY: 0 };
  const wheelX = { locked: false, lastDir: 0, lastAbs: 0, unlockTimer: null };
  const pressedKeys = new Map();

  const canDrive = (serial) => Boolean(serial && getPhoneStatus(state.phones.get(serial)).canDrive);
  const sendTouch = (serial, action, x, y, width, height) =>
    sendWs({ type: "touch", serial, action, x, y, width, height });
  const sendKey = (serial, action, keycode, meta) =>
    sendWs({ type: "key", serial, action, keycode, meta });

  const placeEl = (el, x, y) => {
    if (!el) return;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  };

  function addMarker(className, x, y, autoRemoveMs = 0) {
    const node = document.createElement("span");
    node.className = className;
    placeEl(node, x, y);
    rippleLayer.appendChild(node);
    if (autoRemoveMs) setTimeout(() => node.remove(), autoRemoveMs);
    return node;
  }

  function releaseDot(dot) {
    if (!dot) return;
    dot.classList.add("is-releasing");
    setTimeout(() => dot.remove(), 180);
  }

  function mapClientToVideo(clientX, clientY, serial) {
    const decoder = state.decoders.get(serial);
    const stream = state.videoStates.get(serial);
    const dims =
      decoder?.videoWidth > 0 && decoder.videoHeight > 0
        ? { width: decoder.videoWidth, height: decoder.videoHeight }
        : stream?.phase === "streaming" && stream.width > 0 && stream.height > 0
          ? { width: stream.width, height: stream.height }
          : null;
    if (!dims) return null;

    const rect = focusCanvas.getBoundingClientRect();
    const width = Math.round(dims.width);
    const height = Math.round(dims.height);
    if (rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) return null;

    const relX = clamp((clientX - rect.left) / rect.width, 0, 1);
    const relY = clamp((clientY - rect.top) / rect.height, 0, 1);
    return {
      x: clamp(Math.round(relX * (width - 1)), 0, width - 1),
      y: clamp(Math.round(relY * (height - 1)), 0, height - 1),
      width,
      height,
      localX: relX * rect.width,
      localY: relY * rect.height,
    };
  }

  function finishPointer(action = "up", sendEnd = true, finalMapped = null) {
    const gesture = pointerGesture;
    if (!gesture) return;
    pointerGesture = null;

    if (gesture.rafId) cancelAnimationFrame(gesture.rafId);
    try {
      if (bezelScreen.hasPointerCapture?.(gesture.pointerId)) {
        bezelScreen.releasePointerCapture(gesture.pointerId);
      }
    } catch {}

    const end = finalMapped ?? gesture.last;
    if (sendEnd) sendTouch(gesture.serial, action, end.x, end.y, end.width, end.height);
    if (finalMapped) placeEl(gesture.dot, finalMapped.localX, finalMapped.localY);
    releaseDot(gesture.dot);
  }

  function finishSwipe(action = "up", sendEnd = true) {
    const anim = swipeAnim;
    if (!anim) return;
    swipeAnim = null;
    clearInterval(anim.timerId);
    if (sendEnd) sendTouch(anim.serial, action, anim.lastX, anim.y, anim.width, anim.height);
    releaseDot(anim.dot);
  }

  function cancelWheelY() {
    if (wheelY.rafId) cancelAnimationFrame(wheelY.rafId);
    wheelY.rafId = 0;
    wheelY.accumDeltaY = 0;
    wheelY.serial = null;
  }

  function resetWheelX() {
    clearTimeout(wheelX.unlockTimer);
    wheelX.unlockTimer = null;
    wheelX.locked = false;
    wheelX.lastDir = 0;
    wheelX.lastAbs = 0;
  }

  function releaseKeys(sendEnd = true, onlySerial = null) {
    for (const [code, entry] of [...pressedKeys.entries()]) {
      if (onlySerial && entry.serial !== onlySerial) continue;
      pressedKeys.delete(code);
      if (sendEnd) sendKey(entry.serial, "up", entry.keycode, entry.meta);
    }
  }

  function flush(onlySerial = null, sendEnd = true) {
    if (!onlySerial || pointerGesture?.serial === onlySerial) finishPointer("up", sendEnd);
    if (!onlySerial || swipeAnim?.serial === onlySerial) finishSwipe("up", sendEnd);
    if (!onlySerial || wheelY.serial === onlySerial) cancelWheelY();
    if (!onlySerial) resetWheelX();
    releaseKeys(sendEnd, onlySerial);
  }

  function reconcile() {
    if (pointerGesture && !canDrive(pointerGesture.serial)) finishPointer("up", false);
    if (swipeAnim && !canDrive(swipeAnim.serial)) finishSwipe("up", false);
    if (wheelY.serial && !canDrive(wheelY.serial)) cancelWheelY();
    for (const [code, entry] of [...pressedKeys.entries()]) {
      if (!canDrive(entry.serial)) pressedKeys.delete(code);
    }
  }

  function flushTouchMove() {
    const gesture = pointerGesture;
    if (!gesture) return;
    gesture.rafId = 0;
    const move = gesture.pendingMove;
    gesture.pendingMove = null;
    if (!move) return;
    if (!canDrive(gesture.serial)) {
      finishPointer("up", false);
      return;
    }
    const { last } = gesture;
    if (
      move.x !== last.x ||
      move.y !== last.y ||
      move.width !== last.width ||
      move.height !== last.height
    ) {
      gesture.last = move;
      sendTouch(gesture.serial, "move", move.x, move.y, move.width, move.height);
    }
  }

  function flushWheelY() {
    wheelY.rafId = 0;
    const accumY = wheelY.accumDeltaY;
    wheelY.accumDeltaY = 0;
    if (!wheelY.serial || Math.abs(accumY) < WHEEL_Y_MIN_PX) return;
    if (state.view.mode !== "focus" || state.view.serial !== wheelY.serial) return;
    if (!canDrive(wheelY.serial)) return;

    sendWs({
      type: "scroll",
      serial: wheelY.serial,
      x: wheelY.x,
      y: wheelY.y,
      width: wheelY.width,
      height: wheelY.height,
      hScroll: 0,
      vScroll: clamp(-accumY / WHEEL_SCROLL_DIVISOR, -WHEEL_SCROLL_MAX, WHEEL_SCROLL_MAX),
    });
  }

  function startHorizontalSwipe(serial, y, width, height, slideNext) {
    const clampedY = clamp(
      Math.round(y),
      Math.round((height - 1) * 0.2),
      Math.round((height - 1) * 0.8),
    );
    const startX = clamp(Math.round((width - 1) * (slideNext ? 0.82 : 0.18)), 0, width - 1);
    const endX = clamp(Math.round((width - 1) * (slideNext ? 0.18 : 0.82)), 0, width - 1);

    const rect = focusCanvas.getBoundingClientRect();
    const toLocalX = (vx) => (width > 1 ? (vx / (width - 1)) * rect.width : 0);
    const localY = height > 1 ? (clampedY / (height - 1)) * rect.height : 0;
    const dot =
      rect.width > 0 && rect.height > 0
        ? addMarker("touch-cursor-dot", toLocalX(startX), localY)
        : null;

    sendTouch(serial, "down", startX, clampedY, width, height);

    let step = 0;
    const anim = { serial, y: clampedY, width, height, lastX: startX, dot, timerId: 0 };
    swipeAnim = anim;

    anim.timerId = setInterval(() => {
      if (swipeAnim !== anim) return clearInterval(anim.timerId);
      if (state.view.serial !== serial || !canDrive(serial)) return finishSwipe("up", false);

      step += 1;
      const t = step / SWIPE_ANIM_STEPS;
      const nextX =
        step >= SWIPE_ANIM_STEPS
          ? endX
          : clamp(Math.round(startX + (endX - startX) * t * (1.6 - 0.6 * t)), 0, width - 1);

      anim.lastX = nextX;
      placeEl(anim.dot, toLocalX(nextX), localY);
      sendTouch(serial, "move", nextX, clampedY, width, height);
      if (step >= SWIPE_ANIM_STEPS) finishSwipe("up", true);
    }, SWIPE_ANIM_INTERVAL_MS);
  }

  function bind() {
    bezelScreen.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || state.view.mode !== "focus" || !state.view.serial) return;
      const serial = state.view.serial;
      const status = getPhoneStatus(state.phones.get(serial));

      bezelScreen.focus({ preventScroll: true });
      onFocusChange();

      if (status.canTake) {
        const rect = focusCanvas.getBoundingClientRect();
        addMarker(
          "touch-ripple tone-take",
          event.clientX - rect.left,
          event.clientY - rect.top,
          460,
        );
        void takeLease(serial);
        return;
      }
      if (!status.canDrive) return;

      if (swipeAnim) finishSwipe("up", true);
      if (pointerGesture) finishPointer("cancel", true);

      const mapped = mapClientToVideo(event.clientX, event.clientY, serial);
      if (!mapped) return;

      bezelScreen.setPointerCapture(event.pointerId);
      const dot = addMarker("touch-cursor-dot", mapped.localX, mapped.localY);
      sendTouch(serial, "down", mapped.x, mapped.y, mapped.width, mapped.height);
      pointerGesture = {
        serial,
        pointerId: event.pointerId,
        last: mapped,
        pendingMove: null,
        rafId: 0,
        dot,
      };
    });

    bezelScreen.addEventListener("pointermove", (event) => {
      if (!pointerGesture || pointerGesture.pointerId !== event.pointerId) return;
      const mapped = mapClientToVideo(event.clientX, event.clientY, pointerGesture.serial);
      if (!mapped) return;
      placeEl(pointerGesture.dot, mapped.localX, mapped.localY);
      pointerGesture.pendingMove = mapped;
      if (!pointerGesture.rafId) pointerGesture.rafId = requestAnimationFrame(flushTouchMove);
    });

    const onPointerEnd = (action) => (event) => {
      if (!pointerGesture || pointerGesture.pointerId !== event.pointerId) return;
      finishPointer(
        action,
        true,
        mapClientToVideo(event.clientX, event.clientY, pointerGesture.serial),
      );
    };
    bezelScreen.addEventListener("pointerup", onPointerEnd("up"));
    bezelScreen.addEventListener("pointercancel", onPointerEnd("cancel"));

    bezelScreen.addEventListener(
      "wheel",
      (event) => {
        if (state.view.mode !== "focus" || !canDrive(state.view.serial)) return;
        const serial = state.view.serial;
        event.preventDefault();
        const mapped = mapClientToVideo(event.clientX, event.clientY, serial);
        if (!mapped) return;

        const deltaX = event.deltaMode === 1 ? event.deltaX * WHEEL_LINE_PX : event.deltaX;
        const deltaY = event.deltaMode === 1 ? event.deltaY * WHEEL_LINE_PX : event.deltaY;
        const absX = Math.abs(deltaX);

        if (absX > Math.abs(deltaY)) {
          if (pointerGesture) return;
          // Lock out macOS inertial momentum tail after a page slide until idle, reversal, or a fresh spike.
          const dir = Math.sign(deltaX);
          if (wheelX.locked) {
            clearTimeout(wheelX.unlockTimer);
            wheelX.unlockTimer = setTimeout(resetWheelX, WHEEL_X_IDLE_UNLOCK_MS);
            const flipped = dir !== 0 && dir !== wheelX.lastDir && absX >= WHEEL_X_TRIGGER_PX;
            const spiked = absX > wheelX.lastAbs * 2 && absX >= WHEEL_X_SPIKE_MIN_PX;
            if ((!flipped && !spiked) || swipeAnim) {
              wheelX.lastAbs = absX;
              return;
            }
            wheelX.locked = false;
          }
          if (swipeAnim || absX < WHEEL_X_TRIGGER_PX) return;
          wheelX.locked = true;
          wheelX.lastDir = dir;
          wheelX.lastAbs = absX;
          clearTimeout(wheelX.unlockTimer);
          wheelX.unlockTimer = setTimeout(resetWheelX, WHEEL_X_IDLE_UNLOCK_MS);
          startHorizontalSwipe(serial, mapped.y, mapped.width, mapped.height, deltaX > 0);
          return;
        }

        if (deltaY === 0) return;
        if (wheelY.serial && wheelY.serial !== serial) wheelY.accumDeltaY = 0;
        Object.assign(wheelY, {
          serial,
          x: mapped.x,
          y: mapped.y,
          width: mapped.width,
          height: mapped.height,
        });
        wheelY.accumDeltaY += deltaY;
        if (!wheelY.rafId) wheelY.rafId = requestAnimationFrame(flushWheelY);
      },
      { passive: false },
    );

    window.addEventListener("keydown", (event) => {
      if (state.view.mode !== "focus" || !canDrive(state.view.serial)) return;
      if (isEditableElement(document.activeElement)) return;
      if (event.metaKey || (event.ctrlKey && event.key.toLowerCase() === "v")) return;
      const mapped = mapKeyboardEvent(event);
      if (!mapped) return;
      event.preventDefault();
      pressedKeys.set(event.code, { serial: state.view.serial, ...mapped });
      sendKey(state.view.serial, "down", mapped.keycode, mapped.meta);
    });

    window.addEventListener("keyup", (event) => {
      const entry = pressedKeys.get(event.code);
      if (!entry) return;
      pressedKeys.delete(event.code);
      event.preventDefault();
      if (canDrive(entry.serial)) sendKey(entry.serial, "up", entry.keycode, entry.meta);
    });

    window.addEventListener("blur", () => flush());

    window.addEventListener("paste", (event) => {
      if (state.view.mode !== "focus" || !canDrive(state.view.serial)) return;
      if (isEditableElement(document.activeElement)) return;
      const text = event.clipboardData?.getData("text");
      if (!text) return;
      event.preventDefault();
      sendWs({ type: "paste", serial: state.view.serial, text: text.slice(0, MAX_PASTE_CHARS) });
      showToast("Pasted text to device field", "ok");
    });

    document.addEventListener("focusin", () => {
      if (isEditableElement(document.activeElement)) releaseKeys(true);
      if (state.view.mode === "focus") onFocusChange();
    });

    document.addEventListener("focusout", () => {
      if (state.view.mode === "focus") {
        setTimeout(() => state.view.mode === "focus" && onFocusChange(), 0);
      }
    });
  }

  return { bind, flush, reconcile };
}
