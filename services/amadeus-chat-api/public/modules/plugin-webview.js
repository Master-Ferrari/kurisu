// The host owns the web content. Access to CDP/DevTools requires explicit
// `webview.devtools` permission approved by the user.
const embedded = new Set();
const cdpDispatchers = new Map();
let cdpEventHooked = false;
let covered = false;

export function coverPluginViews(value) {
  if (covered === value) return;
  covered = value;
  for (const sync of embedded) sync().catch(console.error);
}

function ensureCdpEventHook() {
  if (cdpEventHooked) return;
  const on = globalThis.window?.runtime?.EventsOn;
  if (typeof on !== 'function') return;
  cdpEventHooked = true;
  on('amadeus:webview-cdp', (token, eventName, paramsJSON) => {
    const dispatch = cdpDispatchers.get(token);
    if (dispatch) dispatch(eventName, paramsJSON);
  });
}

function address(raw) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || /[\\\x00-\x1f]/.test(raw)) {
    throw new Error('нужен адрес HTTP или HTTPS');
  }
  const url = new URL(raw);
  if (url.username || url.password || url.href.length > 16384) throw new Error('неверный адрес');
  return url.href;
}

const pending = new Map();
let seq = 0;
function androidCall(bridge, request) {
  return new Promise((resolve, reject) => {
    const n = ++seq;
    function done(error) {
      pending.delete(n);
      clearTimeout(timer);
      if (error) reject(new Error(error));
      else resolve();
    }
    const timer = setTimeout(() => done('окно не отвечает'), 15000);
    pending.set(n, done);
    bridge.onmessage = event => {
      const reply = JSON.parse(event.data);
      pending.get(reply.seq)?.(reply.error);
    };
    try { bridge.postMessage(JSON.stringify({ ...request, seq: n })); }
    catch (err) { done(err.message); }
  });
}

function transport(win) {
  const desktop = win?.go?.main?.App;
  if (desktop?.WebviewCreate && desktop?.WebviewCommand) {
    return async (id, mode, url) => {
      const token = await desktop.WebviewCreate(id, mode, url);
      const send = (op, value = '', x = 0, y = 0, width = 0, height = 0) =>
        desktop.WebviewCommand(token, op, value, x, y, width, height);
      send.token = token;
      if (mode === 'embedded' && desktop.WebviewSetInteractive) {
        send.setInteractive = enabled => desktop.WebviewSetInteractive(token, enabled);
      }
      if (desktop.WebviewSetZoom && desktop.WebviewGetZoom) {
        send.setZoom = factor => desktop.WebviewSetZoom(token, factor);
        send.getZoom = () => desktop.WebviewGetZoom(token);
      }
      if (desktop.WebviewCDP && desktop.WebviewCDPSubscribe) {
        send.cdp = (method, paramsJSON) => desktop.WebviewCDP(token, method, paramsJSON);
        send.cdpSubscribe = eventName => desktop.WebviewCDPSubscribe(token, eventName);
      }
      return send;
    };
  }
  const ios = win?.webkit?.messageHandlers?.amadeusViews;
  const android = win?.AmadeusViews;
  if (!ios?.postMessage && !android?.postMessage) return null;
  return async (id, mode, url) => {
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), n => n.toString(16).padStart(2, '0')).join('');
    const send = (op, url, x, y, width, height) => {
      const request = { token, op, url, x, y, width, height };
      if (ios) return ios.postMessage(JSON.parse(JSON.stringify(request)));
      return androidCall(android, request);
    };
    await send(mode, url);
    return send;
  };
}

export function createWebviewApi(id, cleanups, check, options = {}) {
  const checkDevtools = typeof options.checkDevtools === 'function' ? options.checkDevtools : check;
  const hasDevtools = options.hasDevtools !== false;
  const open = transport(globalThis.window);
  return Object.freeze({
    available: Boolean(open),
    async create({ url, mode = 'embedded', bounds } = {}) {
      check();
      if (!open) throw new Error('для WebView нужен совместимый клиент Amadeus');
      if (mode !== 'embedded' && mode !== 'window') throw new Error('неверный режим окна');
      if (mode === 'window' && bounds) throw new Error('размер задаётся для встроенной области');
      const send = await open(id, mode, address(url));
      let destroyed = false;
      let rect = null;
      let hidden = false;
      let visible = mode === 'window';
      let tail = Promise.resolve();
      const cdpSubs = new Map();
      const cdpSubscribed = new Set();
      if (send.token && send.cdpSubscribe) {
        cdpDispatchers.set(send.token, (eventName, paramsJSON) => {
          if (destroyed) return;
          const set = cdpSubs.get(eventName);
          if (!set || !set.size) return;
          let parsed = {};
          try { parsed = paramsJSON ? JSON.parse(paramsJSON) : {}; } catch {}
          for (const fn of [...set]) {
            try { fn(parsed, eventName); } catch (err) { console.error(err); }
          }
        });
      }
      function enqueue(fn) {
        const p = tail.then(() => {
          if (destroyed) throw new Error('окно закрыто');
          check();
          return fn();
        });
        tail = p.catch(() => {});
        return p;
      }
      async function visibility() {
        const show = !hidden && (mode === 'window' || (Boolean(rect) && !covered));
        if (show === visible) return;
        await send(show ? 'show' : 'hide');
        visible = show;
      }
      const sync = () => enqueue(visibility);
      const dispose = () => { void destroy().catch(console.error); };
      async function destroy() {
        if (destroyed) return;
        destroyed = true;
        embedded.delete(sync);
        cleanups.delete(dispose);
        cdpSubs.clear();
        cdpSubscribed.clear();
        if (send.token) cdpDispatchers.delete(send.token);
        await tail;
        await send('destroy');
      }
      function setBounds(x, y, width, height) {
        return enqueue(async () => {
          if (mode !== 'embedded') throw new Error('размер задаётся для встроенной области');
          const values = [x, y, width, height];
          if (values.some(n => !Number.isFinite(n) || n < 0) || width < 1 || height < 1 ||
              x + width > 65536 || y + height > 65536) throw new Error('неверные размеры окна');
          const next = values.map(Math.round);
          if (!rect || next.some((v, i) => v !== rect[i])) {
            await send('bounds', '', ...next);
            rect = next;
          }
          await visibility();
        });
      }
      async function cdp(method, params = {}) {
        if (destroyed) throw new Error('окно закрыто');
        checkDevtools();
        if (!send.cdp) throw new Error('CDP недоступен в этом клиенте Amadeus');
        if (typeof method !== 'string' || !method || method.length > 128) {
          throw new Error('неверное имя метода CDP');
        }
        const json = typeof params === 'string' ? params : JSON.stringify(params ?? {});
        const raw = await send.cdp(method, json);
        if (!raw) return {};
        try { return JSON.parse(raw); } catch { return { raw }; }
      }
      async function onCdp(eventName, listener) {
        if (destroyed) throw new Error('окно закрыто');
        checkDevtools();
        if (!send.cdpSubscribe) throw new Error('CDP недоступен в этом клиенте Amadeus');
        if (typeof eventName !== 'string' || !eventName || eventName.length > 128) {
          throw new Error('неверное имя события CDP');
        }
        if (typeof listener !== 'function') throw new Error('нужен обработчик события CDP');
        ensureCdpEventHook();
        let set = cdpSubs.get(eventName);
        if (!set) {
          set = new Set();
          cdpSubs.set(eventName, set);
        }
        set.add(listener);
        if (!cdpSubscribed.has(eventName)) {
          cdpSubscribed.add(eventName);
          try {
            await send.cdpSubscribe(eventName);
          } catch (err) {
            cdpSubscribed.delete(eventName);
            set.delete(listener);
            throw err;
          }
        }
        return () => { set.delete(listener); };
      }
      async function screenshot({ format = 'jpeg', quality = 85, fullPage = false, clip } = {}) {
        const fmt = format === 'png' ? 'png' : 'jpeg';
        const q = Math.max(10, Math.min(100, Math.round(Number(quality) || 85)));
        const params = { format: fmt, fromSurface: true };
        if (fmt === 'jpeg') params.quality = q;
        if (fullPage) params.captureBeyondViewport = true;
        if (clip && typeof clip === 'object') params.clip = clip;
        const res = await cdp('Page.captureScreenshot', params);
        if (typeof res?.data !== 'string' || !res.data) {
          throw new Error('не удалось получить снимок страницы');
        }
        return { data: res.data, mimeType: fmt === 'png' ? 'image/png' : 'image/jpeg' };
      }
      try {
        check();
        cleanups.add(dispose);
        if (mode === 'embedded') embedded.add(sync);
        if (bounds) await setBounds(bounds.x, bounds.y, bounds.width, bounds.height);
        check();
      } catch (err) {
        await destroy();
        throw err;
      }
      return Object.freeze({
        mode,
        zoomAvailable: Boolean(send.setZoom && send.getZoom),
        devtoolsAvailable: Boolean(hasDevtools && send.cdp && send.cdpSubscribe),
        setBounds,
        destroy,
        ...(send.setInteractive && {
          setInteractive: enabled => enqueue(() => {
            if (typeof enabled !== 'boolean') throw new Error('нужен логический флаг ввода');
            return send.setInteractive(enabled);
          }),
        }),
        ...(send.setZoom && {
          setZoom: factor => enqueue(() => {
            if (typeof factor !== 'number' || !Number.isFinite(factor) || factor < 0.25 || factor > 5.0) {
              throw new Error('масштаб должен быть от 0.25 до 5.0');
            }
            return send.setZoom(factor);
          }),
        }),
        ...(send.getZoom && {
          getZoom: () => enqueue(() => send.getZoom()),
        }),
        ...(send.cdp && { cdp, screenshot }),
        ...(send.cdpSubscribe && { onCdp }),
        navigate: url => enqueue(() => send('navigate', address(url))),
        back: () => enqueue(() => send('back')),
        forward: () => enqueue(() => send('forward')),
        reload: () => enqueue(() => send('reload')),
        hide: () => enqueue(() => { hidden = true; return visibility(); }),
        show: () => enqueue(() => { hidden = false; return visibility(); }),
      });
    },
  });
}