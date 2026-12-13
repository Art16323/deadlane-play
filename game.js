(() => {
  "use strict";

  const canvas = document.getElementById("unity-canvas");
  const welcome = document.getElementById("welcome");
  const loading = document.getElementById("loading");
  const errorScreen = document.getElementById("error");
  const playButton = document.getElementById("play-button");
  const retryButton = document.getElementById("retry-button");
  const status = document.getElementById("loading-status");
  const progressBar = document.getElementById("progress");
  const progressFill = document.getElementById("progress-fill");
  const progressNumber = document.getElementById("progress-number");
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  // Match the CSS rule that covers the canvas with #orientation-hint.
  const landscape = isMobile && window.matchMedia?.("(orientation: landscape)");
  // Keep the UI sharp independently of the adaptive 3D render scale.
  const isPhone = /iPhone|iPod/i.test(navigator.userAgent);
  const weakDevice = (navigator.deviceMemory > 0 && navigator.deviceMemory <= 4) ||
    (navigator.hardwareConcurrency > 0 && navigator.hardwareConcurrency <= 4);
  const nativeDpr = Math.max(1, Number(window.devicePixelRatio) || 1);
  const devicePixelRatio = Math.min(nativeDpr, isPhone && nativeDpr >= 3 && !weakDevice ? 2 : 1.5);
  const standalone = window.matchMedia?.("(display-mode: standalone)");
  // The installed iOS web view may be shorter than the physical screen.
  // All interactive pixels and the safe-area probe must fit the actual visible rectangle.
  function syncViewport() {
    const vv = window.visualViewport;
    if (vv && Math.abs((vv.scale || 1) - 1) > .02) return; // Do not resize/stretch during pinch zoom.
    const finite = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
    const width = finite(vv?.width) || finite(window.innerWidth);
    const height = finite(vv?.height) || finite(window.innerHeight);
    if (!width || !height) return;
    const x = Math.max(0, Number(vv?.offsetLeft) || 0), y = Math.max(0, Number(vv?.offsetTop) || 0);
    const style = document.documentElement.style;
    for (const [key, value] of Object.entries({"--view-w":width,"--view-h":height,"--view-x":x,"--view-y":y})) {
      const px = `${Math.round(value * 100) / 100}px`;
      if (style.getPropertyValue(key) !== px) style.setProperty(key, px);
    }
  }
  const safeProbe = document.getElementById("safe-probe");
  function effectiveBottom(box, top, bottom) {
    // On affected Home Screen launches the missing strip is already below the
    // visible area. Only absorb it when the screen, viewport and inset agree.
    if (!isPhone || !(navigator.standalone || standalone?.matches) || !top || !bottom ||
        box.width >= box.height || Math.abs(box.top) > 1 ||
        Math.abs(box.width-window.screen?.width) > 1 ||
        Math.abs(box.height-window.innerHeight) > 1) return bottom;
    const gap = Number(window.screen?.height) - box.height;
    if (gap >= bottom && Math.abs(gap-top) <= 4) return 0;
    return bottom;
  }
  let needsInsets = false;
  let pendingFrame = 0;
  let lastInsets;
  function reportInsets() {
    pendingFrame = 0;
    syncViewport();
    if (!unityInstance || failed || !needsInsets) return;
    const box = canvas.getBoundingClientRect();
    if (!(box.width > 0) || !(box.height > 0)) return;
    const css = getComputedStyle(safeProbe);
    const px = key => Math.max(0, parseFloat(css[key]) || 0);
    // Intersect the device's safe rectangle with the canvas, then use fractions.
    // CSS, canvas pixels, device DPR and a partial-width desktop player may differ.
    const safe = safeProbe.getBoundingClientRect();
    const insets = [
      (safe.left + px("paddingLeft") - box.left) / box.width,
      (box.bottom - safe.bottom + effectiveBottom(box, px("paddingTop"), px("paddingBottom"))) / box.height,
      (box.right - safe.right + px("paddingRight")) / box.width,
      (safe.top + px("paddingTop") - box.top) / box.height
    ].map(n => Math.round(Math.max(0, Math.min(0.35, n)) * 100000));
    const payload = insets.join(",");
    if (payload === lastInsets) return;
    if (sendToGame("SetSafeInsets", payload)) lastInsets = payload;
  }
  function queueInsets() {
    if (!pendingFrame) pendingFrame = requestAnimationFrame(reportInsets);
  }
  function observeInsets() {
    if (!needsInsets) return;
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(queueInsets);
      observer.observe(canvas);
      observer.observe(safeProbe);
    }
    reportInsets();
  }
  let unityInstance = null;
  let started = false;
  let failed = false;
  let reportedProgress = 0;
  let loadWatchdog = null;

  document.documentElement.classList.toggle("is-mobile", isMobile);
  syncViewport();
  window.addEventListener("resize", queueInsets);
  window.addEventListener("orientationchange", queueInsets);
  window.addEventListener("pageshow", queueInsets);
  window.visualViewport?.addEventListener("resize", queueInsets);
  window.visualViewport?.addEventListener("scroll", queueInsets);
  if (standalone?.addEventListener) standalone.addEventListener("change", queueInsets);
  else standalone?.addListener?.(queueInsets);

  function setProgress(value) {
    reportedProgress = Math.max(reportedProgress, Math.min(1, Math.max(0, value)));
    const percent = Math.round(reportedProgress * 100);
    progressFill.style.width = `${percent}%`;
    progressNumber.textContent = String(percent);
    progressBar.setAttribute("aria-valuenow", String(percent));
    status.textContent = percent >= 90 ? "Запускаем игру…" : "Загружаем мир и бойцов…";
  }

  function clearWatchdog() {
    window.clearTimeout(loadWatchdog);
    loadWatchdog = null;
  }

  function armWatchdog() {
    clearWatchdog();
    loadWatchdog = window.setTimeout(() => {
      if (!unityInstance && !failed) {
        status.textContent = navigator.onLine
          ? "Загрузка продолжается. На мобильной сети это может занять больше времени."
          : "Нет подключения. Загрузка продолжится, когда появится сеть.";
      }
    }, 45000);
  }

  let cancelBattleWarmup = null;
  function waitForBattleWarmup() {
    if (failed || window.deadlaneBattleReady === true) return Promise.resolve();
    return new Promise(resolve => {
      let poll, timeout;
      const finish = () => {
        window.clearTimeout(poll); window.clearTimeout(timeout);
        cancelBattleWarmup = null; resolve();
      };
      const check = () => {
        if (failed || window.deadlaneBattleReady === true) finish();
        else poll = window.setTimeout(check, 100);
      };
      cancelBattleWarmup = finish;
      timeout = window.setTimeout(() => {
        console.warn("DEADLANE battle warmup timed out; continuing with the running player.");
        finish();
      }, 8000);
      check();
    });
  }

  function showError(error, description) {
    if (failed) return;
    failed = true;
    cancelBattleWarmup?.();
    clearWatchdog();
    welcome.hidden = true;
    loading.hidden = true;
    errorScreen.hidden = false;
    document.getElementById("error-description").textContent = description ||
      "Проверь подключение и попробуй ещё раз. Если вкладка закрывалась сама, закрой другие вкладки перед запуском.";
    document.getElementById("error-message").textContent = String(error && (error.message || error) || "Неизвестная ошибка").slice(0, 1500);
    retryButton.focus({ preventScroll: true });
  }

  function sendToGame(method, value) {
    if (!unityInstance || failed) return false;
    try {
      unityInstance.SendMessage("WebRuntimeBridge", method, value);
      return true;
    } catch (error) {
      console.warn("DEADLANE browser bridge:", error);
      return false;
    }
  }

  let pageAway = false;
  let playerHidden = false;
  function syncVisibility(reason) {
    const pageHidden = pageAway || document.hidden;
    const hidden = pageHidden || !!landscape?.matches;
    // Keep real lifecycle notifications (including pagehide saves). A visible
    // tab in landscape is still covered. OnPageShown restores only menu motion.
    if (hidden === playerHidden && (reason === "orientation" || (hidden && !pageHidden))) return;
    if (sendToGame(hidden ? "OnPageHidden" : "OnPageShown", reason)) playerHidden = hidden;
  }

  async function readConfig() {
    const response = await fetch("./build-config.json", { cache: "no-cache", credentials: "same-origin" });
    if (!response.ok) throw new Error(`Конфигурация игры недоступна (HTTP ${response.status}).`);
    const config = await response.json();
    for (const key of ["loaderUrl", "dataUrl", "frameworkUrl", "codeUrl"]) {
      if (typeof config[key] !== "string" || !config[key].trim()) {
        throw new Error(`В конфигурации игры отсутствует ${key}.`);
      }
      const url = new URL(config[key], document.baseURI);
      if (!/^https?:$/.test(url.protocol)) throw new Error(`Некорректный адрес ${key}.`);
    }
    return config;
  }

  function loadLoader(url) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = url;
      script.async = true;
      script.onload = resolve;
      script.onerror = () => reject(new Error("Не удалось загрузить модуль запуска игры. Проверь подключение."));
      document.head.appendChild(script);
    });
  }

  async function startGame() {
    if (started) return;
    started = true;
    playButton.disabled = true;
    welcome.hidden = true;
    loading.hidden = false;
    armWatchdog();
    try {
      if (typeof WebAssembly !== "object") {
        throw new Error("В этом браузере недоступен WebAssembly. Попробуй актуальную версию Safari или Chrome.");
      }
      const build = await readConfig();
      const needsBattleWarmup = build.battleWarmupVersion === 1;
      delete build.battleWarmupVersion;
      needsInsets = build.safeAreaVersion === 1;
      document.documentElement.classList.toggle("legacy-player", !needsInsets);
      delete build.safeAreaVersion;
      if (failed) return;
      await loadLoader(build.loaderUrl);
      if (failed) return;
      if (typeof window.createUnityInstance !== "function") throw new Error("Загрузчик Unity не запустился.");
      const { loaderUrl, ...buildConfig } = build;
      const config = {
        ...buildConfig,
        streamingAssetsUrl: build.streamingAssetsUrl || "StreamingAssets",
        companyName: build.companyName || "DEADLANE",
        productName: build.productName || "DEADLANE",
        productVersion: build.productVersion || "demo",
        devicePixelRatio,
        matchWebGLToCanvasSize: true,
        autoSyncPersistentDataPath: true,
        showBanner(message, type) {
          if (type === "error") showError(message);
          else console.info("Unity:", message);
        }
      };
      if (needsBattleWarmup) window.deadlaneBattleReady = false;
      unityInstance = await window.createUnityInstance(canvas, config, (progress) => {
        if (failed) return;
        setProgress(needsBattleWarmup ? Math.min(progress, .95) : progress);
        armWatchdog();
      });
      if (failed) return;
      clearWatchdog();
      if (!needsBattleWarmup) setProgress(1);
      sendToGame("ConfigureMobile", isMobile ? "1" : "0");
      observeInsets();
      syncVisibility(document.hidden || pageAway ? "visibilitychange" : "orientation");
      if (needsBattleWarmup) {
        setProgress(.95);
        status.textContent = "Готовим улицу и бойцов…";
        await waitForBattleWarmup();
        if (failed) return;
        setProgress(1);
      }
      loading.hidden = true;
      canvas.focus({ preventScroll: true });
    } catch (error) {
      showError(error);
    }
  }

  playButton.addEventListener("click", startGame);
  retryButton.addEventListener("click", () => window.location.reload());
  if (landscape) {
    const onRotation = () => { queueInsets(); syncVisibility("orientation"); };
    if (landscape.addEventListener) landscape.addEventListener("change", onRotation);
    else landscape.addListener(onRotation);
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) { pageAway = false; queueInsets(); }
    syncVisibility("visibilitychange");
  });
  window.addEventListener("pagehide", () => {
    pageAway = true;
    syncVisibility("pagehide");
  });
  window.addEventListener("pageshow", (event) => {
    pageAway = false;
    if (event.persisted && started && !unityInstance) window.location.reload();
    else if (!document.hidden) syncVisibility("pageshow");
  });
  canvas.addEventListener("webglcontextlost", () => {
    showError("WebGL context lost", "Браузер освободил память игры. Закрой лишние вкладки и запусти игру снова.");
  });
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  // Block only Safari's page-zoom gesture over the canvas. Raw multi-touch events
  // still reach Unity so its two-finger camera control remains available.
  canvas.addEventListener("gesturestart", (event) => event.preventDefault(), { passive: false });
  canvas.addEventListener("gesturechange", (event) => event.preventDefault(), { passive: false });
})();
