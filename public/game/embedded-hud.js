(() => {
  const query = new URLSearchParams(window.location.search);
  const page = document.documentElement;
  const standalone = window.parent === window;
  const sameOriginWindow = standalone || Boolean(window.frameElement);
  const standalonePagesGame = standalone && page.hasAttribute("data-ls-relay");
  const showScriptTools = sameOriginWindow && page.hasAttribute("data-single-game") &&
    (standalonePagesGame || query.get("showScriptTools") === "1") &&
    query.get("android_no_scripts") !== "1";
  if (showScriptTools) page.setAttribute("data-pc-script-tools", "");
  if (standalone || query.get("showTools") === "1") return;

  const style = document.createElement("style");
  const hidden = showScriptTools ? "#binTool,#binToast" : "#binTool,#binToast,#script-tool-toggle,#script-tool-container,#script-confirm";
  style.textContent = `${hidden}{display:none!important}`;
  document.head.appendChild(style);
})();

(() => {
  const holdDelay = 450;
  const repeatInterval = 120;
  const moveLimit = 8;

  function installLongPressRepeat() {
    const canvas = document.getElementById("GameCanvas");
    if (!canvas || !navigator.maxTouchPoints || document.getElementById("long-press-repeat")) return;

    const toggle = document.createElement("button");
    toggle.id = "long-press-repeat";
    toggle.type = "button";
    toggle.setAttribute("aria-label", "长按连点");
    toggle.setAttribute("aria-pressed", "false");
    toggle.textContent = "长按连点 · 关";
    toggle.style.cssText = `
      position: fixed; right: 8px; bottom: calc(8px + env(safe-area-inset-bottom, 0px));
      z-index: 100; min-height: 44px; padding: 0 10px; border-radius: 6px;
      border: 1px solid #ffffff66; background: #111827e6; color: white;
      font: 12px system-ui, sans-serif;
    `;
    document.body.appendChild(toggle);

    let enabled = false;
    let finger = null;
    let holdTimer;
    let repeatTimer;

    function stop() {
      clearTimeout(holdTimer);
      clearInterval(repeatTimer);
      finger = null;
    }

    function sendTouch(type, touch) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      // The bundled Cocos input handler reads changedTouches, including on WebKit.
      const touches = type === "touchstart" ? [touch] : [];
      Object.defineProperties(event, {
        changedTouches: { value: [touch] },
        touches: { value: touches },
        targetTouches: { value: touches },
      });
      canvas.dispatchEvent(event);
    }

    function tap() {
      if (!finger || document.hidden || !canvas.isConnected) {
        stop();
        return;
      }
      const touch = finger;
      sendTouch("touchstart", touch);
      sendTouch("touchend", touch);
    }

    function movedPastLimit(touch) {
      return Math.hypot(touch.clientX - finger.clientX, touch.clientY - finger.clientY) > moveLimit;
    }

    toggle.addEventListener("click", () => {
      stop();
      enabled = !enabled;
      toggle.setAttribute("aria-pressed", String(enabled));
      toggle.textContent = enabled ? "长按连点 · 开" : "长按连点 · 关";
    });

    const capture = { capture: true, passive: true };
    document.addEventListener("touchstart", (event) => {
      if (!event.isTrusted) return;
      stop();
      if (!enabled || event.target !== canvas || event.touches.length !== 1) return;

      const touch = event.touches[0];
      finger = {
        identifier: touch.identifier,
        target: canvas,
        clientX: touch.clientX,
        clientY: touch.clientY,
        pageX: touch.pageX,
        pageY: touch.pageY,
      };
      holdTimer = setTimeout(() => {
        if (!finger || document.hidden || !canvas.isConnected) {
          stop();
          return;
        }
        // Release the engine's original touch before issuing discrete taps.
        sendTouch("touchcancel", finger);
        repeatTimer = setInterval(tap, repeatInterval);
        tap();
      }, holdDelay);
    }, capture);

    document.addEventListener("touchmove", (event) => {
      if (!event.isTrusted || !finger) return;
      const touch = event.touches[0];
      if (
        event.touches.length !== 1 ||
        touch.identifier !== finger.identifier ||
        movedPastLimit(touch)
      ) stop();
    }, capture);

    // Some mobile browsers deliver pointer movement before crossing their touchmove threshold.
    document.addEventListener("pointermove", (event) => {
      if (event.isTrusted && event.pointerType === "touch" && finger && movedPastLimit(event)) stop();
    }, capture);

    for (const type of ["touchend", "touchcancel"]) {
      document.addEventListener(type, (event) => {
        if (event.isTrusted) stop();
      }, capture);
    }
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stop();
    });
    window.addEventListener("blur", stop);
    window.addEventListener("pagehide", stop);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", installLongPressRepeat, { once: true });
  } else {
    installLongPressRepeat();
  }
})();
