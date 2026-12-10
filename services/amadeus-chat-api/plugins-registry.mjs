import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  MAX_PLUGIN_CODE_BYTES,
  PLUGIN_ID_RE,
  PLUGIN_RULES_VERSION,
  comparePluginSemver,
  validatePluginSource,
} from "./public/modules/plugin-rules.js";
import { isValidOwner } from "./user-scope.mjs";

const BUILTIN_EXAMPLE_PLUGINS = [
  {
    authorName: "Amadeus",
    code: `export const manifest = {
  id: 'focus-timer',
  name: 'таймер фокуса',
  version: '1.0.0',
  description: 'минималистичный помодоро-таймер на сетке framemono со статистикой сессий',
  tags: ['утилиты', 'таймер'],
  renderMode: 'framemono',
  surfaces: {
    pane: true,
    sidebar: false,
  },
};

export default function createFocusTimer(sdk) {
  let durationSec = Number(sdk.storage.get('durationSec', 25 * 60)) || 25 * 60;
  let remainingSec = durationSec;
  let running = false;
  let completedToday = Number(sdk.storage.get('completedCount', 0)) || 0;
  let taskText = String(sdk.storage.get('taskText', '')) || '';

  sdk.setInterval(() => {
    if (!running) return;
    if (remainingSec > 1) {
      remainingSec -= 1;
      sdk.redraw();
      return;
    }
    remainingSec = 0;
    running = false;
    completedToday += 1;
    sdk.storage.set('completedCount', completedToday);
    sdk.beep({ freq: 880, durationMs: 180 });
    sdk.notify('сессия фокуса завершена');
    sdk.redraw();
  }, 1000);

  function selectPreset(minutes) {
    running = false;
    durationSec = minutes * 60;
    remainingSec = durationSec;
    sdk.storage.set('durationSec', durationSec);
    sdk.redraw();
  }

  function formatClock(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const mm = String(Math.floor(s / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return mm + ':' + ss;
  }

  return {
    renderPane(ctx) {
      const { width, PALETTE } = ctx;
      const { textWidth, fitText } = sdk.ui;
      const innerW = Math.max(14, width - 2);
      const frac = durationSec > 0 ? Math.max(0, Math.min(1, 1 - remainingSec / durationSec)) : 0;
      const barW = Math.max(10, Math.min(36, innerW - 2));
      const filled = Math.round(barW * frac);
      const bar = '█'.repeat(filled) + '░'.repeat(Math.max(0, barW - filled));

      const clockStr = formatClock(remainingSec);
      const statusStr = running ? 'идёт фокус' : remainingSec === 0 ? 'готово' : 'пауза';
      const items = [
        {
          id: 'clock',
          type: 'rich',
          x: 1,
          y: 0,
          width: innerW,
          runs: [
            { text: clockStr, color: PALETTE.positive },
            { text: ' · ' + statusStr + ' · завершено: ' + completedToday, color: PALETTE.muted },
          ],
        },
        {
          id: 'bar',
          type: 'text',
          x: 1,
          y: 1,
          width: innerW,
          text: fitText(bar, innerW, false),
          color: running ? PALETTE.positive : PALETTE.dim,
        },
      ];

      let bx = 1;
      const mainBtnTxt = running ? '[пауза]' : '[пуск]';
      items.push({
        id: 'toggle',
        type: 'button',
        x: bx,
        y: 3,
        text: mainBtnTxt,
        intent: 'positive',
        onActivate: () => {
          if (remainingSec <= 0) remainingSec = durationSec;
          running = !running;
          if (running) sdk.beep({ freq: 580, durationMs: 70 });
          sdk.redraw();
        },
      });
      bx += textWidth(mainBtnTxt) + 2;

      const resetTxt = '[сброс]';
      items.push({
        id: 'reset',
        type: 'button',
        x: bx,
        y: 3,
        text: resetTxt,
        onActivate: () => {
          running = false;
          remainingSec = durationSec;
          sdk.redraw();
        },
      });

      let px = 1;
      for (const mins of [25, 50, 5]) {
        const activePreset = durationSec === mins * 60;
        const pTxt = activePreset ? \`[● \${mins} мин]\` : \`[\${mins} мин]\`;
        if (px + textWidth(pTxt) > innerW) break;
        items.push({
          id: \`preset-\${mins}\`,
          type: 'button',
          x: px,
          y: 5,
          text: pTxt,
          onActivate: () => selectPreset(mins),
        });
        px += textWidth(pTxt) + 1;
      }

      items.push(
        {
          id: 'lbl-task',
          type: 'text',
          x: 1,
          y: 7,
          width: innerW,
          text: 'текущая цель:',
          color: PALETTE.muted,
        },
        {
          id: 'inp-task',
          type: 'input',
          x: 1,
          y: 8,
          width: Math.min(48, innerW),
          value: taskText,
          placeholder: 'над чем сейчас вайбкодим…',
          onInput: (v) => {
            taskText = v;
            sdk.storage.set('taskText', v);
          },
        }
      );

      return {
        headerActions: [
          {
            id: 'export-self',
            text: '[в самочат]',
            onActivate: () => {
              const summary = \`фокус · завершено сессий: \${completedToday}\${taskText ? ' · цель: ' + taskText : ''}\`;
              sdk.chat.sendToSelfChat(summary);
            },
          },
        ],
        items,
      };
    },
  };
}
`,
  },
  {
    authorName: "Amadeus",
    code: `export const manifest = {
  id: 'wave-lab',
  name: 'генератор волн',
  version: '1.0.0',
  description: 'интерактивный осциллограф на холсте canvas с управлением на сетке framemono',
  tags: ['визуал', 'холст'],
  renderMode: 'hybrid',
  surfaces: {
    pane: true,
    sidebar: false,
  },
};

export default function createWaveLab(sdk) {
  const MODES = ['синус', 'гармоники', 'импульс'];
  let modeIdx = Number(sdk.storage.get('modeIdx', 0)) || 0;
  let running = true;
  let phase = 0;
  let freq = 2.4;
  let amp = 0.68;

  sdk.setInterval(() => {
    if (!running) return;
    phase += 0.08;
    sdk.redraw();
  }, 40);

  function sampleWave(t, mode) {
    if (mode === 1) {
      return 0.6 * Math.sin(t) + 0.28 * Math.sin(t * 2.7 + phase * 0.4) + 0.14 * Math.cos(t * 5.1);
    }
    if (mode === 2) {
      const s = Math.sin(t);
      return (s >= 0 ? 0.75 : -0.75) * (0.65 + 0.35 * Math.sin(t * 0.5));
    }
    return Math.sin(t);
  }

  return {
    renderPane(ctx) {
      const { width, height, PALETTE } = ctx;
      const { textWidth, fitText } = sdk.ui;
      const innerW = Math.max(12, width - 2);
      const runTxt = running ? '[пауза]' : '[пуск]';
      const modeName = MODES[modeIdx % MODES.length];
      const modeTxt = \`[форма:\${modeName}]\`;
      const infoTxt = \`частота: \${freq.toFixed(1)} · амплитуда: \${Math.round(amp * 100)}%\`;

      const items = [
        {
          id: 'run',
          type: 'button',
          x: 1,
          y: 0,
          text: runTxt,
          intent: 'positive',
          onActivate: () => {
            running = !running;
            sdk.redraw();
          },
        },
        {
          id: 'mode',
          type: 'button',
          x: 1 + textWidth(runTxt) + 1,
          y: 0,
          text: modeTxt,
          onActivate: () => {
            modeIdx = (modeIdx + 1) % MODES.length;
            sdk.storage.set('modeIdx', modeIdx);
            sdk.redraw();
          },
        },
      ];

      const infoX = 1 + textWidth(runTxt) + 1 + textWidth(modeTxt) + 2;
      if (innerW - infoX >= 12) {
        items.push({
          id: 'meta',
          type: 'text',
          x: infoX,
          y: 0,
          width: innerW - infoX,
          text: fitText(infoTxt, innerW - infoX, true),
          color: PALETTE.muted,
        });
      }

      if (height >= 5) {
        items.push({
          id: 'osc',
          type: 'pluginCanvas',
          x: 0,
          y: 2,
          width,
          height: Math.max(3, height - 2),
          onPointer: (ev) => {
            if (!ev.pressed && ev.type !== 'down') return;
            freq = Math.max(0.8, Math.min(8.0, 0.8 + ev.normX * 7.2));
            amp = Math.max(0.15, Math.min(0.92, 1 - ev.normY * 0.85));
            sdk.redraw();
          },
          onPaint: (canvas, info) => {
            const g = canvas.getContext('2d');
            if (!g) return;
            const w = info.widthPx;
            const h = info.heightPx;
            const midY = h * 0.5;
            g.save();
            g.scale(info.dpr, info.dpr);
            g.fillStyle = PALETTE.background;
            g.fillRect(0, 0, w, h);

            // Subtle grid aligned to cell metrics
            g.strokeStyle = PALETTE.line;
            g.globalAlpha = 0.38;
            g.lineWidth = 1;
            g.beginPath();
            const stepX = Math.max(16, info.cellWidth * 6);
            const stepY = Math.max(16, info.cellHeight * 3);
            for (let gx = stepX; gx < w; gx += stepX) {
              g.moveTo(gx, 0);
              g.lineTo(gx, h);
            }
            for (let gy = stepY; gy < h; gy += stepY) {
              g.moveTo(0, gy);
              g.lineTo(w, gy);
            }
            g.moveTo(0, midY);
            g.lineTo(w, midY);
            g.stroke();

            // Secondary shadow wave
            g.globalAlpha = 0.45;
            g.strokeStyle = PALETTE.muted;
            g.lineWidth = 1.4;
            g.beginPath();
            const steps = Math.max(48, Math.min(360, Math.floor(w / 2)));
            for (let i = 0; i <= steps; i++) {
              const nx = i / steps;
              const yVal = sampleWave(nx * Math.PI * 2 * freq - phase * 0.65, modeIdx % MODES.length);
              const px = nx * w;
              const py = midY - yVal * (h * 0.36 * amp);
              if (i === 0) g.moveTo(px, py);
              else g.lineTo(px, py);
            }
            g.stroke();

            // Primary positive signal wave
            g.globalAlpha = 1;
            g.strokeStyle = PALETTE.positive;
            g.lineWidth = 2;
            g.beginPath();
            for (let i = 0; i <= steps; i++) {
              const nx = i / steps;
              const yVal = sampleWave(nx * Math.PI * 2 * freq + phase, modeIdx % MODES.length);
              const px = nx * w;
              const py = midY - yVal * (h * 0.42 * amp);
              if (i === 0) g.moveTo(px, py);
              else g.lineTo(px, py);
            }
            g.stroke();
            g.restore();
          },
        });
      }

      return { items };
    },
  };
}
`,
  },
];

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

export function createPluginsRegistry({
  pluginsDir = null,
  clock = Date.now,
  seedExamples = true,
} = {}) {
  /** @type {Map<string, object>} */
  const records = new Map();
  /** @type {Map<string, string>} */
  const memoryCode = new Map();
  const deletedBuiltins = new Set();

  const indexFile = pluginsDir ? path.join(pluginsDir, "registry.json") : null;
  const modulesDir = pluginsDir ? path.join(pluginsDir, "modules") : null;

  function persistIndex() {
    if (!indexFile) return;
    const payload = {
      version: 1,
      deletedBuiltins: [...deletedBuiltins],
      plugins: [...records.values()].map((rec) => ({
        id: rec.id,
        manifest: rec.manifest,
        version: rec.version,
        authorOwner: rec.authorOwner,
        authorName: rec.authorName,
        isBuiltin: Boolean(rec.isBuiltin),
        sizeBytes: rec.sizeBytes,
        sha256: rec.sha256,
        installedOwners: [...rec.installedOwners],
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      })),
    };
    atomicWriteFile(indexFile, JSON.stringify(payload, null, 2) + "\n");
  }

  function writeCode(id, code) {
    if (modulesDir) {
      atomicWriteFile(path.join(modulesDir, `${id}.mjs`), code);
    } else {
      memoryCode.set(id, code);
    }
  }

  function readCode(id) {
    if (modulesDir) {
      const file = path.join(modulesDir, `${id}.mjs`);
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return null;
      }
    }
    return memoryCode.get(id) ?? null;
  }

  function deleteCode(id) {
    if (modulesDir) {
      try {
        fs.unlinkSync(path.join(modulesDir, `${id}.mjs`));
      } catch {}
    } else {
      memoryCode.delete(id);
    }
  }

  function loadFromDisk() {
    if (!indexFile || !fs.existsSync(indexFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      if (Array.isArray(raw?.deletedBuiltins)) {
        for (const id of raw.deletedBuiltins) {
          if (typeof id === "string") deletedBuiltins.add(id);
        }
      }
      if (Array.isArray(raw?.plugins)) {
        for (const item of raw.plugins) {
          if (!item?.id || !PLUGIN_ID_RE.test(item.id) || !item.manifest) continue;
          if (modulesDir && !fs.existsSync(path.join(modulesDir, `${item.id}.mjs`))) continue;
          records.set(item.id, {
            id: item.id,
            manifest: item.manifest,
            version: String(item.version || item.manifest.version || "1.0.0"),
            authorOwner: String(item.authorOwner || ""),
            authorName: String(item.authorName || "Amadeus"),
            isBuiltin: Boolean(item.isBuiltin),
            sizeBytes: Number(item.sizeBytes || 0),
            sha256: String(item.sha256 || ""),
            installedOwners: new Set(
              Array.isArray(item.installedOwners) ? item.installedOwners.filter(isValidOwner) : []
            ),
            createdAt: Number(item.createdAt || clock()),
            updatedAt: Number(item.updatedAt || clock()),
          });
        }
      }
    } catch {}
  }

  function seedBuiltinExamples() {
    if (!seedExamples) return;
    let changed = false;
    const now = clock();
    for (let i = 0; i < BUILTIN_EXAMPLE_PLUGINS.length; i++) {
      const ex = BUILTIN_EXAMPLE_PLUGINS[i];
      const check = validatePluginSource(ex.code);
      if (!check.ok || !check.manifest) continue;
      const id = check.manifest.id;
      if (records.has(id) || deletedBuiltins.has(id)) continue;
      records.set(id, {
        id,
        manifest: check.manifest,
        version: check.manifest.version,
        authorOwner: "",
        authorName: ex.authorName,
        isBuiltin: true,
        sizeBytes: check.sizeBytes,
        sha256: sha256Hex(ex.code),
        installedOwners: new Set(),
        createdAt: now - (BUILTIN_EXAMPLE_PLUGINS.length - i) * 1000,
        updatedAt: now - (BUILTIN_EXAMPLE_PLUGINS.length - i) * 1000,
      });
      writeCode(id, ex.code);
      changed = true;
    }
    if (changed) persistIndex();
  }

  loadFromDisk();
  seedBuiltinExamples();

  function serializeMeta(rec, { viewerOwner = "", isAdmin = false } = {}) {
    const isAuthor = Boolean(viewerOwner && rec.authorOwner && rec.authorOwner === String(viewerOwner));
    const canManage = Boolean(isAuthor || isAdmin);
    return {
      id: rec.id,
      manifest: rec.manifest,
      name: rec.manifest.name,
      version: rec.version,
      description: rec.manifest.description,
      tags: rec.manifest.tags || [],
      renderMode: rec.manifest.renderMode || "framemono",
      surfaces: rec.manifest.surfaces,
      authorOwner: rec.authorOwner,
      authorName: rec.authorName,
      isBuiltin: Boolean(rec.isBuiltin),
      sizeBytes: rec.sizeBytes,
      sha256: rec.sha256,
      downloads: rec.installedOwners.size,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      isAuthor,
      canManage,
    };
  }

  function list({ viewerOwner = "", isAdmin = false } = {}) {
    const items = [...records.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .map((rec) => serializeMeta(rec, { viewerOwner, isAdmin }));
    return {
      rulesVersion: PLUGIN_RULES_VERSION,
      maxCodeBytes: MAX_PLUGIN_CODE_BYTES,
      plugins: items,
    };
  }

  function validateDraft(code, { viewerOwner = "", isAdmin = false } = {}) {
    const base = validatePluginSource(code);
    const id = base.manifest?.id || "";
    const existing = id ? records.get(id) : null;
    if (!existing) {
      return {
        ...base,
        isUpdate: false,
        currentVersion: null,
        canPublish: base.ok,
      };
    }

    const canManage = Boolean(
      (viewerOwner && existing.authorOwner && existing.authorOwner === String(viewerOwner)) || isAdmin
    );
    const errors = [...base.errors];
    if (!canManage) {
      errors.push(`плагин с id «${id}» уже опубликован автором ${existing.authorName} — выбери другой manifest.id`);
    } else if (base.manifest?.version && comparePluginSemver(base.manifest.version, existing.version) <= 0) {
      errors.push(
        `для обновления «${id}» укажи manifest.version выше текущей опубликованной версии (${existing.version})`
      );
    }

    return {
      ...base,
      ok: errors.length === 0,
      errors,
      isUpdate: true,
      currentVersion: existing.version,
      canPublish: errors.length === 0,
    };
  }

  function publish({ code, owner, authorName, isAdmin = false }) {
    if (!isValidOwner(String(owner || ""))) {
      throw Object.assign(new Error("некорректный автор публикации"), { status: 401 });
    }
    const check = validateDraft(code, { viewerOwner: owner, isAdmin });
    if (!check.ok || !check.manifest) {
      const err = new Error(check.errors[0] || "код плагина не прошёл проверку правил");
      err.status = 400;
      err.validation = check;
      throw err;
    }

    const manifest = check.manifest;
    const id = manifest.id;
    const existing = records.get(id);
    const now = clock();
    const normalizedCode = String(code).replace(/\r\n/g, "\n");
    const hash = sha256Hex(normalizedCode);
    const sizeBytes = Buffer.byteLength(normalizedCode, "utf8");

    const cleanAuthor = String(authorName || owner).trim() || String(owner);
    const nextRec = existing
      ? {
          ...existing,
          manifest,
          version: manifest.version,
          // Keep original author if admin publishes a hotfix to a friend's plugin; assign owner if it was builtin
          authorOwner: existing.authorOwner || String(owner),
          authorName: existing.isBuiltin ? cleanAuthor : existing.authorName || cleanAuthor,
          isBuiltin: false,
          sizeBytes,
          sha256: hash,
          updatedAt: now,
        }
      : {
          id,
          manifest,
          version: manifest.version,
          authorOwner: String(owner),
          authorName: cleanAuthor,
          isBuiltin: false,
          sizeBytes,
          sha256: hash,
          installedOwners: new Set([String(owner)]),
          createdAt: now,
          updatedAt: now,
        };

    deletedBuiltins.delete(id);
    writeCode(id, normalizedCode);
    records.set(id, nextRec);
    persistIndex();

    return {
      isUpdate: Boolean(existing),
      plugin: serializeMeta(nextRec, { viewerOwner: owner, isAdmin }),
    };
  }

  function getBundle(id, { viewerOwner = "", isAdmin = false, recordInstall = false } = {}) {
    const cleanId = String(id || "").trim();
    const rec = records.get(cleanId);
    if (!rec) {
      throw Object.assign(new Error("плагин не найден на площадке"), { status: 404 });
    }
    const code = readCode(cleanId);
    if (typeof code !== "string") {
      throw Object.assign(new Error("файл модуля не найден на сервере"), { status: 404 });
    }
    if (recordInstall && isValidOwner(String(viewerOwner || "")) && !rec.installedOwners.has(String(viewerOwner))) {
      rec.installedOwners.add(String(viewerOwner));
      persistIndex();
    }
    return {
      ...serializeMeta(rec, { viewerOwner, isAdmin }),
      code,
    };
  }

  function remove(id, { owner, isAdmin = false }) {
    const cleanId = String(id || "").trim();
    const rec = records.get(cleanId);
    if (!rec) {
      throw Object.assign(new Error("плагин не найден"), { status: 404 });
    }
    const isAuthor = Boolean(owner && rec.authorOwner && rec.authorOwner === String(owner));
    if (!isAuthor && !isAdmin) {
      throw Object.assign(new Error("удалить плагин с площадки может только его автор или админ"), {
        status: 403,
      });
    }
    if (rec.isBuiltin) {
      deletedBuiltins.add(cleanId);
    }
    records.delete(cleanId);
    deleteCode(cleanId);
    persistIndex();
    return { deletedId: cleanId };
  }

  return {
    list,
    validateDraft,
    publish,
    getBundle,
    remove,
  };
}
