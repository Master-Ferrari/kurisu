import { FrameMono, textWidth, fitText, wrapWords } from '/app/framemono/index.js';

// COMPLETE, UNCUT original ASCII logo from native/amadeus.hpp (all 37 non-blank lines; band 0/1/2 tinted by active theme)
const AMADEUS_LOGO_UNCUT = [
  { text: '                                                         /@|', band: 0 },
  { text: '                                                       /%@#|', band: 0 },
  { text: '                                                     /%@|@#|', band: 0 },
  { text: '                                                   /%@@/|@@|', band: 0 },
  { text: '                                                 /%@@/  |@@|', band: 0 },
  { text: '                                               /%@@/    |@@|', band: 0 },
  { text: '                                             /%@@/      |@@|', band: 0 },
  { text: '                                           /%@@/  /%#|  |@@|', band: 0 },
  { text: '                                         /%@@/  /%@@#|  |@@|', band: 0 },
  { text: '                                       /%@@/  /%@@@@#|  |@@|', band: 0 },
  { text: '                                     /%@@/  /%@@@@@@#|  |@@|', band: 0 },
  { text: '                                   /%@@/  /%@@@@@@@@#|  |@@|', band: 0 },
  { text: '                                 /%@@/  /%@@tuturu@@#|  |@@|', band: 0 },
  { text: '                               /%@@/  /%@@@@@@@@@@@@#|  |@@|', band: 0 },
  { text: '                             /%@@/  /%@@@@@@@@@@@@@@#|  |@@|', band: 0 },
  { text: '                           /%@@/                        |@@|', band: 0 },
  { text: '                         /%@@/     /@@@@@@@@@@@@@@@/    |@@|____________________', band: 0 },
  { text: '                       /%@@/     /@@@@tuturu@@@@@/   /| |@@@@@@@@@@@@@@@@@@@@@@/', band: 0 },
  { text: '                     /%@@@tuturu@@@@@@@@@/          /@|--------------------|@@|', band: 0 },
  { text: '                   /%@@@@@@@@@@@@@@@@@@/           |@@|                    |@@|', band: 0 },
  { text: '                 /%@@@/                            |@@|                    |@@|', band: 0 },
  { text: '               /%@@/__________    ________    _____|@@|   ________    __   |@@|   ____________', band: 1 },
  { text: '             /%@@/ |@@@@@@@@@@\\  |@@@@@@@@\\  |@@@@@@@@|  /@@@@@@@@\\  |@@|  |@@|  /@@@@@@@@@@@/', band: 1 },
  { text: '           /%@@/   |@@| |@| |@|  +-----|@@|  |@@|  |@@|  |@@|  |@@|  |@@|  |@@|  |@@|-----+', band: 1 },
  { text: '         /%@@/     |@@| |@| |@|   _____|@@|  |@@|  |@@|  |@@|__|@@|  |@@|  |@@|  |@@|______', band: 1 },
  { text: '       /%@@/       |@@| |@| |@|  |@@@@@@@@|  |@@|  |@@|  |@@@@@@@@|  |@@|  |@@|  |@@@@@@@@@\\', band: 1 },
  { text: '     /%@@/_________|@@| |@| |@|  |@@|  |@@|  |@@|  |@@|  |@@|-----+  |@@|  |@@|  +------|@@|', band: 1 },
  { text: '   /%@@/___________|@@| |@| |@|  |@@|__|@@|  |@@|__|@@|  |@@|______  |@@|__|@@|   ______|@@|', band: 1 },
  { text: ' /%@@@@@@@@@@@@@@@@@@@| |@| |@|  \\@@@@/@@@|  \\@@@@@@@@|  \\@@@@@@@@/  \\@@@@@@@@/ /@@@@@@@@@@/', band: 1 },
  { text: '+---------------------+ +-+ |@|  +--------+  +--------+  +--------+  +--------+  +---------+', band: 1 },
  { text: '                            |@|____________________________', band: 2 },
  { text: '                            |@@@@@@@@@@@@@@@@@@@tuturu@@@/   ___       |  |      __                   |  /  |  |  |--\\  -|-  /---  |  |', band: 2 },
  { text: '                            +-----------------|@@@@@@@@/    /     __   |  |     |    __   _   _ _     | /   |  |  |  /   |   \\__   |  |', band: 2 },
  { text: '           MIDI by @estoulsmidistudio         |@@@@@@/      |     __|  |  |     |-- |/   / \\ | | |    |<    |  |  |-\\    |      \\  |  |', band: 2 },
  { text: '           SHADER by @Acerola_t               |@@@@/        \\___ <__|  |_ |_    |   |    \\_/ | | |    |  \\  \\__/  |  \\  _|_  ___/  \\__/', band: 2 },
  { text: '                                              |@@/', band: 2 },
  { text: '                                              |/', band: 2 },
];
const LOGO_CORE_WIDTH = 94;
const CALL_FROM_KURISU_END = 136;

const CELL_W = 8;
const CELL_H = 14;
const FONT_SIZE = 12; // Base reference size for 8x14 cell geometry
const DEFAULT_FONT_SIZE = 14;
const MIDI_PREF_KEY = 'amadeus.midiEnabled';
const SFX_PREF_KEY = 'amadeus.sfxEnabled';
const FONT_SIZE_PREF_KEY = 'amadeus.fontSize';
const FONT_FAMILY_PREF_KEY = 'amadeus.fontFamily';
const THEME_PREF_KEY = 'amadeus.theme';
const SIDEBAR_PREF_KEY = 'amadeus.sidebarCols';
const SIDEBAR_COLLAPSED_KEY = 'amadeus.sidebarCollapsed';
const FONT_SIZES = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 26, 28];
const MONO_FONTS = [
  { id: 'roboto-mono', label: 'Roboto Mono', family: 'Roboto Mono' },
  { id: 'pt-mono', label: 'PT Mono', family: 'PT Mono' },
  { id: 'jetbrains-mono', label: 'JetBrains', family: 'JetBrains Mono' },
  { id: 'source-code-pro', label: 'Source Code', family: 'Source Code Pro' },
  { id: 'ubuntu-mono', label: 'Ubuntu Mono', family: 'Ubuntu Mono' },
  { id: 'terminus', label: 'Terminus', family: 'Terminus' },
  { id: 'ibm-plex-mono', label: 'IBM Plex', family: 'IBM Plex Mono' },
  { id: 'fira-code', label: 'Fira Code', family: 'Fira Code' },
  { id: 'cascadia-mono', label: 'Cascadia', family: 'Cascadia Mono' },
  { id: 'anonymous-pro', label: 'Anon Pro', family: 'Anonymous Pro' },
];

// 10 color schemes: 6 dark + 4 light; 5 adapted from Garrett Gunnell's AcerolaFX shader presets
const THEMES = [
  // 1. Dark #1 — AcerolaFX / Amadeus Original
  {
    id: 'amadeus',
    label: 'амадеус',
    scheme: 'dark',
    acerola: true,
    logo: ['#fbdee9', '#ffb4d1', '#f682b3'],
    kas1: {
      rampStops: ['#653970', '#9b4990', '#dc589e', '#ff83aa', '#ffbcba', '#fff1e7'],
      cloudHex: '#a85c9a',
      divHex: '#d288b8',
      light: false,
    },
    palette: {
      background: '#130e20',
      foreground: '#eee2ee',
      line: '#452e5c',
      positive: '#ffb4d1',
      negative: '#ff6b98',
      muted: '#9b83ad',
      dim: '#6e5882',
      userAccent: '#ffd2e4',
      botAccent: '#c796e8',
      green: '#8ee0a8',
      amber: '#ffd18c',
      amberDim: '#8a6f42',
      codeBg: '#1b132e',
      codeInk: '#f3d8f0',
      cardBg: '#171126',
      overlayBg: '#19122b',
      activeBg: '#271a40',
      titleBg: '#100b1b',
      placeholder: '#866e98',
      selectionBg: '#9f4b8688',
      scrim: 'rgba(12,8,22,0.72)',
      scheme: 'dark',
    },
  },
  // 2. Dark #2 — AcerolaFX_Crimewave.ini (_BackgroundColor #110301, _ASCIIColor #ff975f)
  {
    id: 'crimewave',
    label: 'crimewave',
    scheme: 'dark',
    acerola: true,
    logo: ['#ffe6d4', '#ff975f', '#d95826'],
    kas1: {
      rampStops: ['#471309', '#8c290f', '#d4511d', '#ff975f', '#ffc79e', '#fff0e0'],
      cloudHex: '#b84922',
      divHex: '#ff975f',
      light: false,
    },
    palette: {
      background: '#110301',
      foreground: '#f7e5da',
      line: '#592317',
      positive: '#ff975f',
      negative: '#ff5c5c',
      muted: '#b5846e',
      dim: '#7a4f3d',
      userAccent: '#ffc39c',
      botAccent: '#ff975f',
      green: '#95db8f',
      amber: '#ffd07a',
      amberDim: '#8a622e',
      codeBg: '#1c0905',
      codeInk: '#ffe4cf',
      cardBg: '#180704',
      overlayBg: '#1a0805',
      activeBg: '#2e110a',
      titleBg: '#0c0201',
      placeholder: '#8f5e4a',
      selectionBg: '#c44d2188',
      scrim: 'rgba(12,2,1,0.76)',
      scheme: 'dark',
    },
  },
  // 3. Dark #3 — AcerolaFX_BlueHoney.ini (_Color1 #1d1111, _Color2 #2f252b, _Color3 #3a3950, _Color4 #8d6949)
  {
    id: 'blue-honey',
    label: 'blue honey',
    scheme: 'dark',
    acerola: true,
    logo: ['#f5dfc4', '#dda871', '#8e8bb8'],
    kas1: {
      rampStops: ['#2f252b', '#3a3950', '#63556b', '#8d6949', '#cc9863', '#f5dfc4'],
      cloudHex: '#6a6894',
      divHex: '#cfa16d',
      light: false,
    },
    palette: {
      background: '#171012',
      foreground: '#efe3d6',
      line: '#3a3950',
      positive: '#e0ad74',
      negative: '#e07272',
      muted: '#9d95ab',
      dim: '#6e6880',
      userAccent: '#f2caa0',
      botAccent: '#a2a0cc',
      green: '#95d4a0',
      amber: '#e8b976',
      amberDim: '#7d623b',
      codeBg: '#22191e',
      codeInk: '#f2e2cf',
      cardBg: '#1e161a',
      overlayBg: '#21181d',
      activeBg: '#302c42',
      titleBg: '#120c0e',
      placeholder: '#7e778f',
      selectionBg: '#8d694988',
      scrim: 'rgba(14,9,11,0.76)',
      scheme: 'dark',
    },
  },
  // 4. Dark #4 — AcerolaFX_NeonGod.ini (_FogColor #692727, _Color1..8 dusty crimson -> blush)
  {
    id: 'neon-god',
    label: 'neon god',
    scheme: 'dark',
    acerola: true,
    logo: ['#f7dede', '#e5b5b5', '#b26868'],
    kas1: {
      rampStops: ['#3d1c22', '#692727', '#8d4c4c', '#b27777', '#d59595', '#efc9c9'],
      cloudHex: '#9c4c52',
      divHex: '#d59595',
      light: false,
    },
    palette: {
      background: '#160d0f',
      foreground: '#f3e1e1',
      line: '#572d32',
      positive: '#e5a4a4',
      negative: '#ff6e7a',
      muted: '#ad8689',
      dim: '#7a565a',
      userAccent: '#f5c6c6',
      botAccent: '#d59595',
      green: '#96d9a6',
      amber: '#e8be8c',
      amberDim: '#806444',
      codeBg: '#211316',
      codeInk: '#f4d9d9',
      cardBg: '#1c1013',
      overlayBg: '#1f1215',
      activeBg: '#331c20',
      titleBg: '#11090b',
      placeholder: '#8a6266',
      selectionBg: '#a64d5688',
      scrim: 'rgba(14,7,9,0.76)',
      scheme: 'dark',
    },
  },
  // 5. Dark #5 — Classic CRT Green Phosphor
  {
    id: 'phosphor',
    label: 'фосфор',
    scheme: 'dark',
    acerola: false,
    logo: ['#dcfce7', '#66f29b', '#2eb86b'],
    kas1: {
      rampStops: ['#123822', '#1d6138', '#2f9658', '#54d484', '#8ef5b3', '#e2ffec'],
      cloudHex: '#2f8a52',
      divHex: '#66e095',
      light: false,
    },
    palette: {
      background: '#08140d',
      foreground: '#d9f2e1',
      line: '#1e4a30',
      positive: '#66f29b',
      negative: '#ff7085',
      muted: '#73ab88',
      dim: '#447054',
      userAccent: '#a2f7c1',
      botAccent: '#66f29b',
      green: '#66f29b',
      amber: '#e8d47c',
      amberDim: '#786c36',
      codeBg: '#0e2015',
      codeInk: '#d2f7df',
      cardBg: '#0b1a11',
      overlayBg: '#0d1d13',
      activeBg: '#163321',
      titleBg: '#050d08',
      placeholder: '#4d7d5e',
      selectionBg: '#2e8f5388',
      scrim: 'rgba(4,12,7,0.76)',
      scheme: 'dark',
    },
  },
  // 6. Dark #6 — Deep Cyber Ocean / Ice Cobalt
  {
    id: 'abyss',
    label: 'океан',
    scheme: 'dark',
    acerola: false,
    logo: ['#e0f4ff', '#76d4ff', '#3a94d6'],
    kas1: {
      rampStops: ['#163254', '#1f5385', '#2f7ec2', '#5cb8f2', '#9cdbff', '#e8f7ff'],
      cloudHex: '#3574ad',
      divHex: '#76c7f5',
      light: false,
    },
    palette: {
      background: '#0b1220',
      foreground: '#dfeeff',
      line: '#274166',
      positive: '#76d4ff',
      negative: '#ff758f',
      muted: '#7ea2c9',
      dim: '#4d6a8c',
      userAccent: '#b0e4ff',
      botAccent: '#76d4ff',
      green: '#7ee0b0',
      amber: '#ffd085',
      amberDim: '#85693c',
      codeBg: '#111d30',
      codeInk: '#d6ecff',
      cardBg: '#0e1829',
      overlayBg: '#101a2c',
      activeBg: '#1a2d4a',
      titleBg: '#070d17',
      placeholder: '#57789e',
      selectionBg: '#2d75b888',
      scrim: 'rgba(6,10,18,0.76)',
      scheme: 'dark',
    },
  },
  // 7. Dark #7 — Graphite Monochrome (AcerolaFX_Narc style dark gray)
  {
    id: 'graphite',
    label: 'графит',
    scheme: 'dark',
    acerola: true,
    logo: ['#f2f2f5', '#c8c8d0', '#8e8e98'],
    kas1: {
      rampStops: ['#38383d', '#5c5c64', '#8a8a94', '#b8b8c2', '#dedee6', '#f5f5fa'],
      cloudHex: '#787882',
      divHex: '#b4b4be',
      light: false,
    },
    palette: {
      background: '#141416',
      foreground: '#e6e6e8',
      line: '#383840',
      positive: '#d4d4dc',
      negative: '#e07882',
      muted: '#9696a0',
      dim: '#666670',
      userAccent: '#f0f0f5',
      botAccent: '#b8b8c2',
      green: '#8fd4a4',
      amber: '#d9be86',
      amberDim: '#736548',
      codeBg: '#1c1c20',
      codeInk: '#e4e4e8',
      cardBg: '#18181c',
      overlayBg: '#1a1a1e',
      activeBg: '#28282e',
      titleBg: '#0f0f11',
      placeholder: '#6f6f7a',
      selectionBg: '#7a7a8888',
      scrim: 'rgba(10,10,12,0.76)',
      scheme: 'dark',
    },
  },
  // 8. Light #1 — AcerolaFX_DistantPast.ini (_Color1..6 slate-stone & misty sage)
  {
    id: 'distant-past',
    label: 'distant past',
    scheme: 'light',
    acerola: true,
    logo: ['#3f5e35', '#5d7a46', '#696a7d'],
    kas1: {
      rampStops: ['#d0d5b9', '#aac08f', '#899c6d', '#6e7366', '#56586b', '#2e303d'],
      cloudHex: '#696a7d',
      divHex: '#4f6b3e',
      light: true,
    },
    palette: {
      background: '#ebe9e9',
      foreground: '#252630',
      line: '#b4b8a6',
      positive: '#3d6931',
      negative: '#b83546',
      muted: '#5f6170',
      dim: '#838594',
      userAccent: '#3d6931',
      botAccent: '#52546e',
      green: '#2f6e3a',
      amber: '#995c17',
      amberDim: '#baa07c',
      codeBg: '#dde0ce',
      codeInk: '#252630',
      cardBg: '#e2e4d8',
      overlayBg: '#f0efec',
      activeBg: '#d0d5b9',
      titleBg: '#dfdedd',
      placeholder: '#7e808f',
      selectionBg: '#94b06866',
      scrim: 'rgba(37,38,48,0.42)',
      scheme: 'light',
    },
  },
  // 8. Light #2 — Sakura Paper (Light Amadeus counterpart)
  {
    id: 'sakura',
    label: 'сакура',
    scheme: 'light',
    acerola: false,
    logo: ['#99245b', '#c2427d', '#8c5384'],
    kas1: {
      rampStops: ['#e8cddc', '#d99cbd', '#c46898', '#a33d73', '#752754', '#3b1530'],
      cloudHex: '#a35d85',
      divHex: '#b33974',
      light: true,
    },
    palette: {
      background: '#faf2f6',
      foreground: '#2b1829',
      line: '#d6b4c8',
      positive: '#b52f6d',
      negative: '#c92a49',
      muted: '#73546d',
      dim: '#9e7e98',
      userAccent: '#b52f6d',
      botAccent: '#7a3b8c',
      green: '#227a4b',
      amber: '#a65d14',
      amberDim: '#c7a483',
      codeBg: '#f0e1ea',
      codeInk: '#2b1829',
      cardBg: '#f4e8ef',
      overlayBg: '#fcf6f9',
      activeBg: '#ead3e1',
      titleBg: '#efe1ea',
      placeholder: '#967690',
      selectionBg: '#d96ba055',
      scrim: 'rgba(43,24,41,0.42)',
      scheme: 'light',
    },
  },
  // 9. Light #3 — Warm Sepia Paper (Lab Notebook)
  {
    id: 'paper',
    label: 'бумага',
    scheme: 'light',
    acerola: false,
    logo: ['#8c3a14', '#b85a27', '#806448'],
    kas1: {
      rampStops: ['#dfd3bc', '#c9ae86', '#b08253', '#8f5830', '#633a1e', '#301d10'],
      cloudHex: '#8f7254',
      divHex: '#a64d21',
      light: true,
    },
    palette: {
      background: '#f7f1e3',
      foreground: '#292118',
      line: '#cfc0a5',
      positive: '#a84719',
      negative: '#bf2e2e',
      muted: '#6e5e4b',
      dim: '#998873',
      userAccent: '#a84719',
      botAccent: '#704b2c',
      green: '#2c733d',
      amber: '#9c5a0f',
      amberDim: '#c2a684',
      codeBg: '#ece3cf',
      codeInk: '#292118',
      cardBg: '#f1e9d8',
      overlayBg: '#faf5ea',
      activeBg: '#e4d7be',
      titleBg: '#ebe2ce',
      placeholder: '#91806a',
      selectionBg: '#c97b4255',
      scrim: 'rgba(41,33,24,0.42)',
      scheme: 'light',
    },
  },
  // 11. Light #4 — Glacier Daylight Snow & Cobalt
  {
    id: 'glacier',
    label: 'ледник',
    scheme: 'light',
    acerola: false,
    logo: ['#184aa8', '#2c6fd6', '#4a6e9c'],
    kas1: {
      rampStops: ['#c9daf0', '#96b9e3', '#5c91cf', '#326ab5', '#1d4787', '#102547'],
      cloudHex: '#5a7ea8',
      divHex: '#2560bd',
      light: true,
    },
    palette: {
      background: '#f2f6fb',
      foreground: '#162233',
      line: '#bdd0e6',
      positive: '#1f5fd1',
      negative: '#c92e4b',
      muted: '#4e6582',
      dim: '#7c93b0',
      userAccent: '#1f5fd1',
      botAccent: '#395299',
      green: '#1e7850',
      amber: '#a35d12',
      amberDim: '#b89f82',
      codeBg: '#e4edf8',
      codeInk: '#162233',
      cardBg: '#eaf1fa',
      overlayBg: '#f7fafe',
      activeBg: '#d5e4f5',
      titleBg: '#e3ecf7',
      placeholder: '#788fa8',
      selectionBg: '#3b82e64d',
      scrim: 'rgba(22,34,51,0.42)',
      scheme: 'light',
    },
  },
  // 12. Light #5 — Ash / Silver Paper (Monochrome light gray)
  {
    id: 'ash',
    label: 'пепел',
    scheme: 'light',
    acerola: false,
    logo: ['#1f1f24', '#42424c', '#666672'],
    kas1: {
      rampStops: ['#cdced4', '#a8a8b2', '#82828c', '#5e5e68', '#3c3c45', '#1b1b21'],
      cloudHex: '#73737d',
      divHex: '#4a4a54',
      light: true,
    },
    palette: {
      background: '#e9e9ec',
      foreground: '#1d1d21',
      line: '#bdbdc6',
      positive: '#33333b',
      negative: '#b03542',
      muted: '#5d5d66',
      dim: '#82828c',
      userAccent: '#2b2b33',
      botAccent: '#52525c',
      green: '#2e6e48',
      amber: '#8f5e24',
      amberDim: '#b09d84',
      codeBg: '#dedee3',
      codeInk: '#1d1d21',
      cardBg: '#e3e3e7',
      overlayBg: '#f1f1f3',
      activeBg: '#d1d1d8',
      titleBg: '#dfdfe4',
      placeholder: '#7a7a84',
      selectionBg: '#6e6e7a55',
      scrim: 'rgba(29,29,33,0.42)',
      scheme: 'light',
    },
  },
];

const PALETTE = { ...THEMES[0].palette };

function loadPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function savePref(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {}
}

const state = {
  cols: 140,
  rows: 52,
  sidebarCols: Number(loadPref(SIDEBAR_PREF_KEY, '34')) || 34,
  sidebarCollapsed: loadPref(SIDEBAR_COLLAPSED_KEY, '0') === '1',
  screen: 'splash', // 'splash' | 'main'
  rightView: 'chat', // 'chat' | 'artifacts'
  artifactsTab: 'media', // 'media' | 'files' | 'storage'
  artifacts: [],
  artifactsLoading: false,
  artifactsUsage: { usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 },
  storage: { currentRel: '.', parentRel: null, dirs: [], files: [], loading: false, error: '', highlightRel: '' },
  pendingAttachments: [],
  dragOver: false,
  platform: 'web',
  maximized: false,
  authed: false,
  authChecking: true,
  pendingEnter: false,
  authEpoch: 0,
  nativeSseWired: false,
  me: null,
  models: [],
  defaultModel: '',
  sessions: [],
  activeKey: null,
  messages: [],
  loadingHistory: false,
  composerText: '',
  composerClearFlag: false,
  thinking: 'medium',
  mirrorTelegram: true,
  streamingText: '',
  streamingRunId: null,
  streamingSteps: [],
  pendingQuestion: null,
  queuedBySession: {},
  lastStreamEventAt: 0,
  streamWatchdog: null,
  blinkOn: true,
  animFrame: 0,
  blinkTimer: null,
  activeTools: [],
  copiedCodeKey: null,
  midiWanted: loadPref(MIDI_PREF_KEY, '1') !== '0',
  midiPlaying: false,
  sfxEnabled: loadPref(SFX_PREF_KEY, '0') === '1',
  fontSize: (() => {
    const ver = loadPref('amadeus.fontSizeDefaultVer', '');
    const raw = loadPref(FONT_SIZE_PREF_KEY, '');
    if (ver !== '14') {
      savePref('amadeus.fontSizeDefaultVer', '14');
      if (!raw || Number(raw) === 12) {
        savePref(FONT_SIZE_PREF_KEY, String(DEFAULT_FONT_SIZE));
        return DEFAULT_FONT_SIZE;
      }
    }
    const n = Number(raw || DEFAULT_FONT_SIZE);
    return FONT_SIZES.includes(n) ? n : DEFAULT_FONT_SIZE;
  })(),
  fontId: (() => {
    const saved = loadPref(FONT_FAMILY_PREF_KEY, MONO_FONTS[0].id);
    return MONO_FONTS.some((f) => f.id === saved) ? saved : MONO_FONTS[0].id;
  })(),
  themeId: (() => {
    const saved = loadPref(THEME_PREF_KEY, THEMES[0].id);
    return THEMES.some((t) => t.id === saved) ? saved : THEMES[0].id;
  })(),
  notice: '',
  noticeTimer: null,
  pcMount: { connected: false, name: '', localPath: '', status: '', match: '', deviceLabel: '' },
  pendingPairing: null,
  pairingPollInFlight: false,
  modal: null,
  limits: { loading: false, error: '', data: null },
  vmBrowse: { rootId: '', relPath: '.', roots: [], dirs: [], newDirName: '', loading: false, error: '' },
  es: null,
  splashLayout: { logoX: 1, logoY: 20 },
};

function getNative() {
  const goApp = window.go?.main?.App;
  if (!goApp) return null;
  return {
    hasAuth: () => (goApp.HasAuth ? goApp.HasAuth() : Promise.resolve(true)),
    ensureAuth: () => (goApp.EnsureAuth ? goApp.EnsureAuth() : Promise.resolve()),
    logout: () => (goApp.Logout ? goApp.Logout() : Promise.resolve()),
    loginWithCode: goApp.LoginWithCode ? (code) => goApp.LoginWithCode(code) : null,
    pickFolder: () => goApp.PickFolder(),
    connectFolder: (p) => goApp.ConnectFolder(p),
    disconnectFolder: () => goApp.DisconnectFolder(),
    getFolderStatus: () => goApp.GetFolderStatus(),
    setAutoApprove: (enabled) => goApp.SetAutoApprove?.(Boolean(enabled)),
    respondApproval: (id, dec) => goApp.RespondApproval(id, dec),
    getPlatform: () => (goApp.GetPlatform ? goApp.GetPlatform() : Promise.resolve('windows')),
    minimize: () => goApp.WindowMinimize?.(),
    toggleMaximize: () => (goApp.WindowToggleMaximize ? goApp.WindowToggleMaximize() : Promise.resolve(false)),
    isMaximized: () => (goApp.WindowIsMaximized ? goApp.WindowIsMaximized() : Promise.resolve(false)),
    beginResize: (edge) => goApp.WindowBeginResize?.(edge),
    updateResize: () => goApp.WindowUpdateResize?.(),
    endResize: () => goApp.WindowEndResize?.(),
    close: () => goApp.WindowClose?.(),
    setMinWindowWidth: (w) => goApp.SetMinWindowWidth?.(w),
    setMinWindowSize: (w, h) => (goApp.SetMinWindowSize ? goApp.SetMinWindowSize(w, h) : goApp.SetMinWindowWidth?.(w)),
    scaleWindow: (fromS, toS) => goApp.ScaleWindow?.(fromS, toS),
    isWindowFocused: () => (goApp.IsWindowFocused ? goApp.IsWindowFocused() : Promise.resolve(true)),
    notifyIfInactive: (title, body, force = false) => goApp.NotifyIfInactive?.(title, body, Boolean(force)),
    openInExplorer: (target) => goApp.OpenInExplorer?.(target),
  };
}

function playSfx(kind) {
  if (!state.sfxEnabled) return;
  try {
    window.AmadeusMIDI?.playSfx?.(kind);
  } catch {}
}

function toggleSfx() {
  state.sfxEnabled = !state.sfxEnabled;
  savePref(SFX_PREF_KEY, state.sfxEnabled ? '1' : '0');
  if (state.sfxEnabled) {
    window.AmadeusMIDI?.playSfx?.('toggle');
  }
  draw();
}

function notifyUser(title, body) {
  const inactive = document.hidden || !document.hasFocus();
  const native = getNative();
  if (native?.notifyIfInactive) {
    native.notifyIfInactive(title, body, inactive).catch?.(() => {});
    return;
  }
  if (!inactive) return;
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      new Notification(title, { body });
    } catch {}
  }
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function downloadMediaFile(file) {
  if (!file?.downloadUrl && !file?.url) return;
  const a = document.createElement('a');
  a.href = file.downloadUrl || file.url;
  a.download = file.name || 'file';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  showNotice(`Скачивание: ${file.name || 'файл'}`);
}

const SPLASH_MIN_COLS = 94;
const SPLASH_MIN_ROWS = 42;

function getCellMetrics(fs = state.fontSize) {
  if (fs === FONT_SIZE) {
    return { cellWidth: CELL_W, cellHeight: CELL_H, fontSize: FONT_SIZE };
  }
  const ratio = fs / FONT_SIZE;
  return {
    cellWidth: Math.max(6, Math.round(CELL_W * ratio)),
    cellHeight: Math.max(10, Math.round(CELL_H * ratio)),
    fontSize: fs,
  };
}

function syncMinWindowSize() {
  const native = getNative();
  if (!native) return;
  const m = getCellMetrics();
  const maxW = Math.max(420, (window.screen?.availWidth || 1920) - 40);
  const maxH = Math.max(460, (window.screen?.availHeight || 1080) - 60);
  if (state.screen === 'splash') {
    const wantW = Math.min(maxW, SPLASH_MIN_COLS * m.cellWidth);
    const wantH = Math.min(maxH, SPLASH_MIN_ROWS * m.cellHeight);
    native.setMinWindowSize(wantW, wantH);
  } else {
    const baseW = state.sidebarCollapsed ? 420 : 620;
    native.setMinWindowSize(Math.min(maxW, baseW), Math.min(maxH, 460));
  }
}

function applyFontSize(nextSize) {
  const clamped = FONT_SIZES.includes(nextSize)
    ? nextSize
    : FONT_SIZES.reduce((best, s) => (Math.abs(s - nextSize) < Math.abs(best - nextSize) ? s : best), DEFAULT_FONT_SIZE);
  const prev = state.fontSize;
  if (clamped === prev) return;
  state.fontSize = clamped;
  savePref(FONT_SIZE_PREF_KEY, String(clamped));
  frame.setMetrics(getCellMetrics(clamped));
  syncMinWindowSize();
  getNative()?.scaleWindow(prev, clamped);
  const applyGrid = () => {
    const g = computeGridSize();
    state.cols = g.cols;
    state.rows = g.rows;
    frame.resizeGrid(state.cols, state.rows);
    draw();
  };
  applyGrid();
  setTimeout(applyGrid, 90);
}

function stepFontSize(delta) {
  const idx = FONT_SIZES.indexOf(state.fontSize);
  const curIdx = idx >= 0 ? idx : FONT_SIZES.indexOf(DEFAULT_FONT_SIZE);
  const nextIdx = Math.max(0, Math.min(FONT_SIZES.length - 1, curIdx + delta));
  applyFontSize(FONT_SIZES[nextIdx]);
}

function activeTheme() {
  return THEMES.find((t) => t.id === state.themeId) || THEMES[0];
}

function framePaletteFromCurrent() {
  return {
    background: PALETTE.background,
    foreground: PALETTE.foreground,
    line: PALETTE.line,
    positive: PALETTE.positive,
    negative: PALETTE.negative,
    surface: PALETTE.codeBg,
    overlayBg: PALETTE.overlayBg,
    hoverBg: PALETTE.activeBg,
    placeholder: PALETTE.placeholder,
    selectionBg: PALETTE.selectionBg,
    scrim: PALETTE.scrim,
    scheme: PALETTE.scheme,
  };
}

let frame = null;

function applyTheme(themeId, { persist = true, repaint = true } = {}) {
  const theme = THEMES.find((t) => t.id === themeId) || THEMES[0];
  state.themeId = theme.id;
  Object.assign(PALETTE, theme.palette);
  if (persist) savePref(THEME_PREF_KEY, theme.id);
  document.documentElement.style.setProperty('--app-bg', PALETTE.background);
  document.documentElement.style.setProperty('--app-fg', PALETTE.foreground);
  window.AmadeusKAS1?.setTheme?.(theme.kas1);
  if (frame) {
    frame.setPalette(framePaletteFromCurrent());
  }
  if (repaint) draw();
}

function stepTheme(delta) {
  const idx = THEMES.findIndex((t) => t.id === state.themeId);
  const cur = idx >= 0 ? idx : 0;
  const next = (cur + delta + THEMES.length) % THEMES.length;
  applyTheme(THEMES[next].id);
}

function activeFont() {
  return MONO_FONTS.find((f) => f.id === state.fontId) || MONO_FONTS[0];
}

function fontFamilyCss(font = activeFont()) {
  if (!font || font.id === 'pt-mono') return '"PT Mono", monospace';
  return `"${font.family}", "PT Mono", monospace`;
}

function applyFontFamily(fontId, { persist = true, repaint = true } = {}) {
  const font = MONO_FONTS.find((f) => f.id === fontId) || MONO_FONTS[0];
  state.fontId = font.id;
  if (persist) savePref(FONT_FAMILY_PREF_KEY, font.id);
  const css = fontFamilyCss(font);
  if (frame) {
    frame.setFontFamily(css);
  }
  if (repaint) draw();
  if (document.fonts?.load) {
    document.fonts
      .load(`${state.fontSize}px "${font.family}"`)
      .then(() => {
        if (state.fontId === font.id && frame) frame.repaint();
      })
      .catch(() => {});
  }
}

function stepFontFamily(delta) {
  const idx = MONO_FONTS.findIndex((f) => f.id === state.fontId);
  const cur = idx >= 0 ? idx : 0;
  const next = (cur + delta + MONO_FONTS.length) % MONO_FONTS.length;
  applyFontFamily(MONO_FONTS[next].id);
}

let reloadingApp = false;
async function reloadApp() {
  if (reloadingApp) return;
  reloadingApp = true;
  showNotice('Обновление Amadeus…', 8000);
  try {
    window.AmadeusMIDI?.stop?.();
  } catch {}
  try {
    if (state.es) {
      state.es.close();
      state.es = null;
    }
  } catch {}
  const assets = [
    '/app/',
    '/app/app.js',
    '/app/kas1.js',
    '/app/midi.js',
    '/app/styles.css',
    '/app/framemono/index.js',
    '/app/framemono/grid.js',
    '/app/framemono/style.css',
  ];
  await Promise.all(
    assets.map((u) => fetch(u, { cache: 'reload', credentials: 'include' }).catch(() => {}))
  );
  window.location.replace('/app/?r=' + Date.now());
}

function setSidebarCollapsed(collapsed) {
  const next = Boolean(collapsed);
  if (state.sidebarCollapsed === next) return;
  state.sidebarCollapsed = next;
  savePref(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0');
  syncMinWindowSize();
  draw();
}

function updateResizeHandlesVisibility() {
  const canResize = Boolean(getNative()) && state.platform === 'windows' && !state.maximized;
  document.body.classList.toggle('win-resizable', canResize);
}

function showNotice(msg, ms = 3600) {
  state.notice = String(msg || '');
  clearTimeout(state.noticeTimer);
  if (state.notice) {
    state.noticeTimer = setTimeout(() => {
      state.notice = '';
      draw();
    }, ms);
  }
  draw();
}

function formatShortTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function activeSession() {
  return state.sessions.find((s) => s.key === state.activeKey) || null;
}

function activeModelMeta() {
  const s = activeSession();
  const id = s?.model || state.defaultModel || '';
  return state.models.find((m) => m.id === id || m.shortId === id) || null;
}

function activeThinkingOptions() {
  const m = activeModelMeta();
  if (m) return m.thinkingOptions || [];
  const s = activeSession();
  if (Array.isArray(s?.thinkingOptions) && s.thinkingOptions.length) return s.thinkingOptions;
  return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
}

function parseInlineMarkdown(raw, baseStyle = {}, linksOut = null) {
  const s = String(raw || '');
  const runs = [];
  let buf = '';
  const flush = () => {
    if (buf) {
      runs.push({ ...baseStyle, text: buf });
      buf = '';
    }
  };
  let i = 0;
  while (i < s.length) {
    // Escaped markdown char \* \_ \` \~ \[
    if (s[i] === '\\' && i + 1 < s.length && '*_`~[]\\'.includes(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    // Inline code: `code`
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        runs.push({
          ...baseStyle,
          text: s.slice(i + 1, end),
          color: PALETTE.codeInk,
          bg: PALETTE.codeBg,
          italic: false,
        });
        i = end + 1;
        continue;
      }
    }
    // Markdown link: [label](url)
    if (s[i] === '[') {
      const closeBr = s.indexOf(']', i + 1);
      if (closeBr > i + 1 && s[closeBr + 1] === '(') {
        const closePar = s.indexOf(')', closeBr + 2);
        if (closePar > closeBr + 2) {
          const label = s.slice(i + 1, closeBr);
          const url = s.slice(closeBr + 2, closePar).trim();
          if (/^(?:https?:\/\/|file:\/\/\/|explorer:\/\/)/i.test(url)) {
            flush();
            runs.push({ ...baseStyle, text: label, color: PALETTE.positive, underline: true });
            if (Array.isArray(linksOut)) linksOut.push({ label, url });
            i = closePar + 1;
            continue;
          }
        }
      }
    }
    // Bold + italic: ***text***
    if (s.startsWith('***', i)) {
      const end = s.indexOf('***', i + 3);
      if (end > i + 3) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 3, end), { ...baseStyle, bold: true, italic: true }, linksOut));
        i = end + 3;
        continue;
      }
    }
    // Bold: **text**
    if (s.startsWith('**', i)) {
      const end = s.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 2, end), { ...baseStyle, bold: true }, linksOut));
        i = end + 2;
        continue;
      }
    }
    // Strikethrough: ~~text~~
    if (s.startsWith('~~', i)) {
      const end = s.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 2, end), { ...baseStyle, strike: true, color: PALETTE.muted }, linksOut));
        i = end + 2;
        continue;
      }
    }
    // Italic: *text* (not followed by space)
    if (s[i] === '*' && s[i + 1] && s[i + 1] !== ' ' && s[i + 1] !== '*') {
      const end = s.indexOf('*', i + 1);
      if (end > i + 1 && s[end - 1] !== ' ') {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 1, end), { ...baseStyle, italic: true }, linksOut));
        i = end + 1;
        continue;
      }
    }
    // Italic: _text_ (word boundary only, preserves snake_case)
    if (s[i] === '_' && (i === 0 || /[\s([{"'«]/.test(s[i - 1])) && s[i + 1] && s[i + 1] !== ' ' && s[i + 1] !== '_') {
      const end = s.indexOf('_', i + 1);
      if (end > i + 1 && s[end - 1] !== ' ' && (!s[end + 1] || /[\s.,;:!?)\]}"'»]/.test(s[end + 1]))) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 1, end), { ...baseStyle, italic: true }, linksOut));
        i = end + 1;
        continue;
      }
    }
    buf += s[i];
    i++;
  }
  flush();
  return runs;
}

function wrapRichRuns(runs, maxWidth) {
  const width = Math.max(4, maxWidth);
  const lines = [];
  let curLine = [];
  let curW = 0;

  const pushLine = () => {
    lines.push(curLine.length ? curLine : [{ text: ' ' }]);
    curLine = [];
    curW = 0;
  };
  const appendRun = (style, text) => {
    if (!text) return;
    const prev = curLine[curLine.length - 1];
    if (
      prev &&
      prev.color === style.color &&
      prev.bg === style.bg &&
      Boolean(prev.bold) === Boolean(style.bold) &&
      Boolean(prev.italic) === Boolean(style.italic) &&
      Boolean(prev.strike) === Boolean(style.strike) &&
      Boolean(prev.underline) === Boolean(style.underline)
    ) {
      prev.text += text;
    } else {
      curLine.push({ ...style, text });
    }
    curW += textWidth(text);
  };

  for (const run of runs) {
    if (!run || !run.text) continue;
    const { text: raw, ...style } = run;
    const tokens = String(raw).replace(/\t/g, '    ').split(/( +)/);
    for (const tok of tokens) {
      if (!tok) continue;
      const tw = textWidth(tok);
      if (curW + tw <= width) {
        appendRun(style, tok);
      } else if (/^ +$/.test(tok)) {
        if (curW > 0) pushLine();
      } else if (tw <= width) {
        if (curW > 0) pushLine();
        appendRun(style, tok);
      } else {
        if (curW > 0) pushLine();
        let chunk = '';
        let cw = 0;
        for (const ch of [...tok]) {
          const gw = textWidth(ch);
          if (cw + gw > width && chunk) {
            appendRun(style, chunk);
            pushLine();
            chunk = '';
            cw = 0;
          }
          chunk += ch;
          cw += gw;
        }
        if (chunk) appendRun(style, chunk);
      }
    }
  }
  if (curLine.length || !lines.length) lines.push(curLine.length ? curLine : [{ text: ' ' }]);
  return lines;
}

function stripInlineMdPlain(s) {
  return String(s || '')
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/\/|explorer:\/\/)[^)]+\)/gi, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|[\s([{"'«])\*([^*\s][^*]*?)\*/g, '$1$2')
    .trim();
}

function isTableSepLine(line) {
  const t = line.trim();
  return t.includes('|') && /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
}

function splitTableRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}

function parseMessageBlocks(raw) {
  const text = String(raw || '');
  const parts = [];
  const re = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let m;
  const pushTextChunk = (chunk) => {
    const lines = chunk.split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      // Markdown table detection
      if (line.includes('|') && i + 1 < lines.length && isTableSepLine(lines[i + 1])) {
        const headers = splitTableRow(line);
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        parts.push({ kind: 'table', headers, rows });
        continue;
      }
      // Horizontal rule
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        parts.push({ kind: 'hr' });
        i++;
        continue;
      }
      // Heading
      const hm = line.match(/^\s*(#{1,4})\s+(.+)$/);
      if (hm) {
        parts.push({ kind: 'heading', level: hm[1].length, text: hm[2].trim() });
        i++;
        continue;
      }
      // Blockquote or GitHub-style Alert (> [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION])
      if (/^\s*>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        const alertM = qLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (alertM) {
          const bodyLines = [];
          if (alertM[2] && alertM[2].trim()) bodyLines.push(alertM[2].trim());
          bodyLines.push(...qLines.slice(1));
          parts.push({
            kind: 'alert',
            alertType: alertM[1].toUpperCase(),
            lines: bodyLines.length ? bodyLines : [''],
          });
        } else {
          parts.push({ kind: 'quote', lines: qLines });
        }
        continue;
      }
      // Checklist / bullet / numbered list item
      const chkM = line.match(/^(\s*)[-*+]\s+\[([ xX✓])\]\s+(.*)$/);
      if (chkM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(chkM[1].length / 2) * 2),
          bullet: chkM[2] === ' ' ? '☐ ' : '☑ ',
          bulletColor: chkM[2] === ' ' ? 'muted' : 'green',
          text: chkM[3],
        });
        i++;
        continue;
      }
      const ulM = line.match(/^(\s*)[-*+]\s+(.*)$/);
      if (ulM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(ulM[1].length / 2) * 2),
          bullet: '• ',
          bulletColor: 'positive',
          text: ulM[2],
        });
        i++;
        continue;
      }
      const olM = line.match(/^(\s*)(\d+\.)\s+(.*)$/);
      if (olM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(olM[1].length / 2) * 2),
          bullet: olM[2] + ' ',
          bulletColor: 'positive',
          text: olM[3],
        });
        i++;
        continue;
      }
      // Blank line or plain paragraph line
      parts.push({ kind: 'line', text: line });
      i++;
    }
  };

  while ((m = re.exec(text)) !== null) {
    if (m.index > last) pushTextChunk(text.slice(last, m.index));
    parts.push({ kind: 'code', lang: m[1] || 'code', content: m[2].replace(/\n$/, '') });
    last = m.index + m[0].length;
  }
  if (last < text.length) pushTextChunk(text.slice(last));
  if (!parts.length) parts.push({ kind: 'line', text: '' });
  return parts;
}

function computeGridSize() {
  const m = getCellMetrics();
  const minCols = state.screen === 'splash' && state.fontSize <= DEFAULT_FONT_SIZE ? SPLASH_MIN_COLS : Math.max(24, Math.floor(420 / m.cellWidth));
  const minRows = state.screen === 'splash' && state.fontSize <= DEFAULT_FONT_SIZE ? SPLASH_MIN_ROWS : Math.max(12, Math.floor(320 / m.cellHeight));
  const cols = Math.max(minCols, Math.floor(window.innerWidth / m.cellWidth));
  const rows = Math.max(minRows, Math.floor(window.innerHeight / m.cellHeight));
  return { cols, rows };
}

function clampSidebar(val) {
  const minW = Math.min(22, Math.max(14, Math.floor(state.cols * 0.35)));
  const maxW = Math.max(minW, Math.min(62, Math.floor(state.cols * 0.46)));
  return Math.max(minW, Math.min(maxW, Math.round(val)));
}

const initialSize = computeGridSize();
state.cols = initialSize.cols;
state.rows = initialSize.rows;

applyTheme(state.themeId, { persist: false, repaint: false });

const initialMetrics = getCellMetrics();
frame = new FrameMono({
  columns: state.cols,
  rows: state.rows,
  cellWidth: initialMetrics.cellWidth,
  cellHeight: initialMetrics.cellHeight,
  fontSize: initialMetrics.fontSize,
  fontFamily: fontFamilyCss(activeFont()),
  palette: framePaletteFromCurrent(),
  label: 'Amadeus',
  onBeforeCells: (ctx, fm) => {
    if (state.screen === 'splash' && window.AmadeusKAS1) {
      const { logoX } = state.splashLayout;
      // Right vertical edge of giant 'A' ('|@@|') ends at logoX + 62
      window.AmadeusKAS1.drawSplash(ctx, fm, performance.now(), {
        topRow: 1,
        bottomRow: fm.rows - 1,
        clipLeftCol: logoX + 63,
        minDrawCols: Math.round(LOGO_CORE_WIDTH * 0.8),
        mirror: true,
      });
    }
  },
}).mount(document.querySelector('#surface'));

// Custom 1:1 ASCII OS Window Titlebar on Row 0 (Windows vs macOS vs Web)
function buildTitlebarItems() {
  const cols = state.cols;
  const isSplash = state.screen === 'splash';
  const native = getNative();
  const isDesktop = Boolean(native);
  const isMac = isDesktop && state.platform === 'darwin';
  const items = [];

  items.push({
    id: 'tb-bg',
    type: 'text',
    x: 0,
    y: 0,
    width: cols,
    text: ' '.repeat(cols),
    bg: PALETTE.titleBg,
  });

  const onToggleMax = async () => {
    if (!native) return;
    state.maximized = Boolean(await native.toggleMaximize());
    updateResizeHandlesVisibility();
    draw();
  };

  if (isMac) {
    items.push(
      { id: 'win-close', type: 'button', x: 1, y: 0, text: '[X]', color: PALETTE.muted, intent: 'danger', bg: PALETTE.titleBg, label: 'закрыть окно', onActivate: () => native.close() },
      { id: 'win-min', type: 'button', x: 5, y: 0, text: '[_]', color: PALETTE.muted, bg: PALETTE.titleBg, label: 'свернуть окно', onActivate: () => native.minimize() },
      { id: 'win-max', type: 'button', x: 9, y: 0, text: state.maximized ? '[−]' : '[+]', color: PALETTE.muted, bg: PALETTE.titleBg, label: 'развернуть окно', onActivate: onToggleMax }
    );
    let dragStart = 13;
    if (!isSplash) {
      items.push({ id: 'tb-brand', type: 'text', x: 14, y: 0, width: 7, text: 'Amadeus', color: PALETTE.positive, bg: PALETTE.titleBg });
      dragStart = 22;
    }
    if (cols - dragStart > 2) {
      items.push({ id: 'win-drag', type: 'drag', x: dragStart, y: 0, width: cols - dragStart, height: 1, onDoubleClick: onToggleMax });
    }
  } else if (isDesktop) {
    let dragStart = 0;
    if (!isSplash) {
      items.push({ id: 'tb-brand', type: 'text', x: 1, y: 0, width: 7, text: 'Amadeus', color: PALETTE.positive, bg: PALETTE.titleBg });
      dragStart = 9;
    }
    const controlsStart = cols - 12;
    if (controlsStart > dragStart) {
      items.push({ id: 'win-drag', type: 'drag', x: dragStart, y: 0, width: controlsStart - dragStart, height: 1, onDoubleClick: onToggleMax });
    }
    items.push(
      { id: 'win-min', type: 'button', x: cols - 12, y: 0, text: '[_]', color: PALETTE.muted, bg: PALETTE.titleBg, label: 'свернуть окно', onActivate: () => native.minimize() },
      { id: 'win-max', type: 'button', x: cols - 8, y: 0, text: state.maximized ? '[❐]' : '[□]', color: PALETTE.muted, bg: PALETTE.titleBg, label: 'развернуть окно', onActivate: onToggleMax },
      { id: 'win-close', type: 'button', x: cols - 4, y: 0, text: '[X]', color: PALETTE.muted, intent: 'danger', bg: PALETTE.titleBg, label: 'закрыть окно', onActivate: () => native.close() }
    );
  } else if (!isSplash) {
    items.push({ id: 'tb-brand', type: 'text', x: 1, y: 0, width: 7, text: 'Amadeus', color: PALETTE.positive, bg: PALETTE.titleBg });
  }

  return items;
}

// --- Screen 1: Demoscene Splash Screen ---
function buildSplashItems() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [...buildTitlebarItems()];

  // Anchor logo to the left side of the window
  const logoX = 1;
  const logoH = AMADEUS_LOGO_UNCUT.length; // 37 rows
  const logoY = Math.max(2, rows - logoH - 1);
  state.splashLayout = { logoX, logoY };

  // Hide "call from kurisu" text cleanly if it would clip against the right edge of the window
  const hideCallBanner = logoX + CALL_FROM_KURISU_END > cols;
  const builtNick = state.me?.username || state.me?.owner || '';
  const builtLabel = builtNick ? fitText(`BUILT for ${builtNick}`, 34, true) : '';
  const theme = activeTheme();
  const logoLines = AMADEUS_LOGO_UNCUT.map((row, idx) => {
    let text = row.text;
    if (hideCallBanner && idx >= 31 && idx <= 34) {
      text = text.slice(0, 58).trimEnd();
    }
    if (idx === 35 && builtLabel) {
      // Align directly under "           SHADER by @Acerola_t" while keeping "|@@/" at col 46
      text = '           ' + builtLabel.padEnd(35, ' ') + '|@@/';
    }
    return { text, color: theme.logo[row.band] || PALETTE.positive };
  });

  // Opaque ONLY on exact non-space character cells (no empty halo gap so video shows right up to every glyph!)
  items.push({
    id: 'splash-logo',
    type: 'art',
    x: logoX,
    y: logoY,
    width: cols - logoX,
    height: Math.min(logoH, Math.max(1, rows - logoY)),
    inkBg: PALETTE.background,
    lines: logoLines,
  });

  // Buttons perched directly above the horizontal bar (|@@|____________________) over 'u'
  const enterTxt = state.authChecking && state.pendingEnter ? '[вход…]' : '[войти]';
  const midiTxt = state.midiWanted
    ? state.midiPlaying
      ? '[♪ миди:вкл]'
      : '[♪ миди:вкл…]'
    : '[♪ миди:выкл]';
  const logoutTxt = '[разлогиниться]';
  const totalBtnsW =
    textWidth(enterTxt) + 2 + textWidth(midiTxt) + (state.authed ? 2 + textWidth(logoutTxt) : 0);
  const btnY = Math.max(2, Math.min(rows - 2, logoY + 15));
  const btnX = Math.max(2, Math.min(cols - totalBtnsW - 1, logoX + 64));
  const midiX = btnX + textWidth(enterTxt) + 2;
  const logoutX = midiX + textWidth(midiTxt) + 2;

  items.push(
    {
      id: 'splash-enter',
      type: 'button',
      x: btnX,
      y: btnY,
      text: enterTxt,
      disabled: Boolean(state.authChecking && state.pendingEnter),
      color: PALETTE.positive,
      bg: PALETTE.background,
      onActivate: () => enterWorkspace(),
    },
    {
      id: 'splash-midi',
      type: 'button',
      x: midiX,
      y: btnY,
      text: midiTxt,
      color: state.midiWanted ? PALETTE.positive : PALETTE.muted,
      bg: PALETTE.background,
      onActivate: () => toggleMidi(),
    }
  );

  if (state.authed) {
    items.push({
      id: 'splash-logout',
      type: 'button',
      x: logoutX,
      y: btnY,
      text: logoutTxt,
      color: PALETTE.muted,
      intent: 'danger',
      bg: PALETTE.background,
      onActivate: () => logoutApp(),
    });
  }

  if (state.notice) {
    items.push({
      id: 'splash-notice',
      type: 'text',
      x: 2,
      y: rows - 1,
      width: cols - 4,
      text: `✦ ${state.notice}`,
      color: PALETTE.amber,
      bg: PALETTE.background,
    });
  }

  const modal = buildModalOverlay();
  if (modal) items.push(modal);

  return items;
}

// --- Screen 2: Main Workspace ---
function buildSessionItems(innerW) {
  const items = [];
  let y = 0;

  const pinned = state.sessions.filter((s) => s.pinned);
  const projects = state.sessions.filter((s) => !s.pinned && (s.source === 'amadeus' || s.source === 'agy'));
  const tg = state.sessions.filter((s) => !s.pinned && s.source === 'telegram');

  const renderGroup = (heading, list, emptyText, skipIfEmpty = false) => {
    if (skipIfEmpty && !list.length) return;
    items.push({ id: `grp-${heading}`, type: 'text', x: 1, y: y++, width: Math.max(1, innerW - 2), text: heading, color: PALETTE.muted });
    if (!list.length) {
      items.push({ id: `empty-${heading}`, type: 'text', x: 2, y: y++, width: Math.max(1, innerW - 3), text: emptyText, color: PALETTE.dim });
      y++;
      return;
    }
    for (const s of list) {
      const isActive = s.key === state.activeKey;
      const isWorking = Boolean(s.hasActiveRun) || (isActive && Boolean(state.streamingRunId));
      const isUnread = !isWorking && !isActive && Boolean(s.unread);
      const ws = s.workspace || { mode: 'none' };
      const wsTag = ws.mode === 'pc' ? '[пк]' : ws.mode === 'vm' ? '[вм]' : '';
      const timeTag = formatShortTime(s.updatedAt);
      const rightMeta = [wsTag, timeTag].filter(Boolean).join(' ');
      const metaW = rightMeta ? textWidth(rightMeta) + 1 : 0;

      // Status dot (no brackets): blinking yellow = working, green = unread, hollow = read
      const dotChar = isWorking ? (state.blinkOn ? '●' : '○') : isUnread ? '●' : '○';
      const dotColor = isWorking
        ? state.blinkOn
          ? PALETTE.amber
          : PALETTE.amberDim
        : isUnread
          ? PALETTE.green
          : PALETTE.dim;

      const dotCol = 1;
      const btnX = 3;
      const forkIcon = s.forkedFrom ? '⑂ ' : s.source === 'agy' ? '◈ ' : '';
      const titleBudget = Math.max(6, innerW - btnX - 1 - metaW);
      const label = fitText(`${forkIcon}${s.title}`, titleBudget, true);

      items.push({
        id: `sdot-${s.key}`,
        type: 'text',
        x: dotCol,
        y,
        width: 2,
        text: dotChar + ' ',
        color: dotColor,
        bg: isActive ? PALETTE.activeBg : undefined,
      });
      items.push({
        id: `sess-${s.key}`,
        type: 'button',
        x: btnX,
        y,
        width: Math.max(4, innerW - btnX),
        fullHitWidth: true,
        text: label,
        color: isActive ? PALETTE.positive : PALETTE.muted,
        bg: isActive ? PALETTE.activeBg : undefined,
        onActivate: () => selectSession(s.key),
      });
      if (rightMeta && innerW - textWidth(rightMeta) - 1 > btnX + textWidth(label)) {
        items.push({
          id: `smeta-${s.key}`,
          type: 'text',
          x: innerW - textWidth(rightMeta) - 1,
          y,
          width: textWidth(rightMeta),
          text: rightMeta,
          color: ws.mode !== 'none' ? PALETTE.green : PALETTE.dim,
          bg: isActive ? PALETTE.activeBg : undefined,
        });
      }
      y++;
    }
    y++;
  };

  renderGroup('ЗАКРЕПЛЕННЫЕ', pinned, '', true);
  renderGroup('ДИАЛОГИ', projects, 'пока нет диалогов');
  renderGroup('TELEGRAM', tg, 'нет диалогов');

  return { items, contentRows: Math.max(1, y) };
}

const BRAILLE_SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const TYPING_DOTS = ['', '.', '..', '...'];

function extractExplorerLinks(rawText, ws) {
  if (!rawText || typeof rawText !== 'string') return [];
  const links = [];
  const seen = new Set();
  const add = (label, rawPath) => {
    const clean = String(rawPath || '').trim().replace(/[.,;:!?)'"`]+$/, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ label: label || clean, path: clean });
  };

  // 1. Explicit markdown explorer links: [label](explorer://path)
  const mdRe = /\[([^\]]+)\]\(explorer:\/\/([^)\s]+(?:\s+[^)\s]+)*)\)/gi;
  let m;
  while ((m = mdRe.exec(rawText)) !== null) {
    let target = m[2];
    try { target = decodeURIComponent(target); } catch {}
    add(m[1].trim(), target);
  }

  // 2. Bare explorer:// links
  const bareRe = /\bexplorer:\/\/([^\s`"'<>)\]]+)/gi;
  while ((m = bareRe.exec(rawText)) !== null) {
    let target = m[1];
    try { target = decodeURIComponent(target); } catch {}
    add(target, target);
  }

  // 3. When PC workspace is bound (or mounted), auto-detect matching Windows/local paths in Kurisu's reply
  const pcRoot = (ws?.mode === 'pc' ? ws.localPath : '') || state.pcMount?.localPath || '';
  const pcName = (ws?.mode === 'pc' ? ws.name : '') || state.pcMount?.name || '';
  if (pcRoot || pcName) {
    const rootLower = pcRoot.replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
    const winRe = /([A-Za-z]:\\[^\n\r`"'<>|?*]+)/g;
    while ((m = winRe.exec(rawText)) !== null) {
      const candidate = m[1].trim().replace(/[.,;:!?)'"`]+$/, '');
      const candLower = candidate.replace(/\//g, '\\').toLowerCase();
      if (!rootLower || candLower === rootLower || candLower.startsWith(rootLower + '\\')) {
        const shortLbl = rootLower && candLower.startsWith(rootLower + '\\')
          ? (pcName ? pcName + '\\' : '') + candidate.slice(rootLower.length + 1)
          : candidate;
        add(shortLbl, candidate);
      }
    }
    if (pcName) {
      const escapedName = pcName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const relRe = new RegExp('`(' + escapedName + '[\\\\/][^`\\n\\r]+)`', 'gi');
      while ((m = relRe.exec(rawText)) !== null) {
        add(m[1], m[1]);
      }
    }
  }
  return links.slice(0, 6);
}

async function openExplorerLink(link) {
  const native = getNative();
  if (native?.openInExplorer) {
    try {
      await native.openInExplorer(link.path);
      showNotice(`Открыто в проводнике: ${link.label}`);
    } catch (err) {
      navigator.clipboard?.writeText(link.path).catch(() => {});
      showNotice(`Не удалось открыть (${err.message || err}) — путь скопирован`);
    }
  } else {
    navigator.clipboard?.writeText(link.path).catch(() => {});
    showNotice(`Путь скопирован: ${link.path}`);
  }
}

function alertStyleFor(alertType) {
  const t = String(alertType || 'NOTE').toUpperCase();
  if (t === 'TIP') return { label: '✦ СОВЕТ', color: PALETTE.green };
  if (t === 'IMPORTANT') return { label: '◈ ВАЖНО', color: PALETTE.positive };
  if (t === 'WARNING') return { label: '▲ ВНИМАНИЕ', color: PALETTE.amber };
  if (t === 'CAUTION') return { label: '✕ ОСТОРОЖНО', color: PALETTE.negative };
  return { label: 'ℹ ЗАМЕТКА', color: PALETTE.positive };
}

function renderMarkdownBlocksToItems(
  blocks,
  { idPrefix, startY = 0, bodyX = 3, bodyW = 60, railColor = null, baseTextColor = PALETTE.foreground, onCollectLink = null } = {}
) {
  const items = [];
  let y = startY;
  const pushRail = (id) => {
    if (railColor) items.push({ id, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
  };
  const collectLink = (lnk) => {
    if (onCollectLink) onCollectLink(lnk);
  };

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const b = blocks[bIdx];
    if (b.kind === 'code') {
      const codeW = Math.max(16, bodyW - 1);
      const codeLines = [];
      for (const rawLine of b.content.split('\n')) codeLines.push(...wrapWords(rawLine, codeW - 2));
      const copyKey = `${idPrefix}-${bIdx}`;
      const copyTxt = state.copiedCodeKey === copyKey ? '[скопировано]' : '[копировать]';
      const copyW = textWidth(copyTxt);
      const codeHead = fitText(`╭─ ${b.lang} `, Math.max(4, codeW - copyW - 1), true);
      const codeRule = Math.max(1, codeW - textWidth(codeHead) - copyW);

      pushRail(`${idPrefix}-cr-${bIdx}-top`);
      items.push(
        { id: `${idPrefix}-ch-${bIdx}`, type: 'text', x: bodyX, y, width: Math.max(1, codeW - copyW), text: codeHead + '─'.repeat(codeRule), color: PALETTE.muted, bg: PALETTE.codeBg },
        {
          id: `${idPrefix}-cp-${bIdx}`,
          type: 'button',
          x: bodyX + Math.max(1, codeW - copyW),
          y,
          text: copyTxt,
          color: state.copiedCodeKey === copyKey ? PALETTE.positive : PALETTE.muted,
          bg: PALETTE.codeBg,
          onActivate: () => {
            navigator.clipboard?.writeText(b.content).catch(() => {});
            state.copiedCodeKey = copyKey;
            draw();
            setTimeout(() => {
              if (state.copiedCodeKey === copyKey) {
                state.copiedCodeKey = null;
                draw();
              }
            }, 1400);
          },
        }
      );
      y++;

      codeLines.forEach((cl, li) => {
        pushRail(`${idPrefix}-cl-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-cc-${bIdx}-${li}`, type: 'text', x: bodyX, y, width: codeW, text: '│ ' + cl, color: PALETTE.codeInk, bg: PALETTE.codeBg });
        y++;
      });

      pushRail(`${idPrefix}-cb-r-${bIdx}`);
      items.push({ id: `${idPrefix}-cb-${bIdx}`, type: 'text', x: bodyX, y, width: codeW, text: '╰' + '─'.repeat(Math.max(1, codeW - 1)), color: PALETTE.dim });
      y++;
    } else if (b.kind === 'hr') {
      pushRail(`${idPrefix}-hr-r-${bIdx}`);
      items.push({ id: `${idPrefix}-hr-${bIdx}`, type: 'text', x: bodyX, y, width: bodyW, text: '─'.repeat(Math.max(4, Math.min(bodyW, 44))), color: PALETTE.line });
      y++;
    } else if (b.kind === 'heading') {
      const tmpLinks = [];
      const runs = parseInlineMarkdown(b.text, { color: PALETTE.positive, bold: true }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, bodyW);
      wrapped.forEach((rLine, li) => {
        pushRail(`${idPrefix}-h-r-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-hd-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: rLine });
        y++;
      });
    } else if (b.kind === 'alert') {
      const st = alertStyleFor(b.alertType);
      const aW = Math.max(8, bodyW - 2);
      pushRail(`${idPrefix}-al-rh-${bIdx}`);
      items.push({
        id: `${idPrefix}-al-h-${bIdx}`,
        type: 'rich',
        x: bodyX,
        y,
        width: bodyW,
        bg: PALETTE.codeBg,
        runs: [
          { text: '┃ ', color: st.color, bold: true, bg: PALETTE.codeBg },
          { text: st.label, color: st.color, bold: true, bg: PALETTE.codeBg },
        ],
      });
      y++;
      b.lines.forEach((al, ai) => {
        const tmpLinks = [];
        const runs = parseInlineMarkdown(al, { color: baseTextColor, bg: PALETTE.codeBg }, tmpLinks);
        tmpLinks.forEach(collectLink);
        const wrapped = wrapRichRuns(runs, aW);
        wrapped.forEach((rLine, li) => {
          pushRail(`${idPrefix}-al-r-${bIdx}-${ai}-${li}`);
          items.push({
            id: `${idPrefix}-al-${bIdx}-${ai}-${li}`,
            type: 'rich',
            x: bodyX,
            y,
            width: bodyW,
            bg: PALETTE.codeBg,
            runs: [{ text: '┃ ', color: st.color, bg: PALETTE.codeBg }, ...rLine],
          });
          y++;
        });
      });
    } else if (b.kind === 'quote') {
      const qW = Math.max(8, bodyW - 2);
      b.lines.forEach((ql, qi) => {
        const tmpLinks = [];
        const runs = parseInlineMarkdown(ql, { color: PALETTE.muted, italic: true }, tmpLinks);
        tmpLinks.forEach(collectLink);
        const wrapped = wrapRichRuns(runs, qW);
        wrapped.forEach((rLine, li) => {
          pushRail(`${idPrefix}-q-r-${bIdx}-${qi}-${li}`);
          items.push({
            id: `${idPrefix}-q-${bIdx}-${qi}-${li}`,
            type: 'rich',
            x: bodyX,
            y,
            width: bodyW,
            runs: [{ text: '┃ ', color: PALETTE.line }, ...rLine],
          });
          y++;
        });
      });
    } else if (b.kind === 'list') {
      const pad = ' '.repeat(b.indent || 0);
      const bCol = b.bulletColor === 'green' ? PALETTE.green : b.bulletColor === 'muted' ? PALETTE.muted : PALETTE.positive;
      const prefixW = (b.indent || 0) + textWidth(b.bullet);
      const itemW = Math.max(8, bodyW - prefixW);
      const tmpLinks = [];
      const runs = parseInlineMarkdown(b.text, { color: baseTextColor }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, itemW);
      wrapped.forEach((rLine, li) => {
        const leadRuns =
          li === 0
            ? [
                ...(pad ? [{ text: pad, color: baseTextColor }] : []),
                { text: b.bullet, color: bCol, bold: b.bulletColor === 'positive' },
              ]
            : [{ text: ' '.repeat(prefixW), color: baseTextColor }];
        pushRail(`${idPrefix}-l-r-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-l-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: [...leadRuns, ...rLine] });
        y++;
      });
    } else if (b.kind === 'table') {
      const colCount = Math.max(b.headers.length, ...b.rows.map((r) => r.length), 1);
      const rawHeaders = Array.from({ length: colCount }, (_, ci) => String(b.headers[ci] || ''));
      const rawRows = b.rows.map((r) => Array.from({ length: colCount }, (_, ci) => String(r[ci] || '')));
      const cleanHeaders = rawHeaders.map((h) => stripInlineMdPlain(h));
      const cleanRows = rawRows.map((r) => r.map((c) => stripInlineMdPlain(c)));
      const widths = Array.from({ length: colCount }, (_, ci) =>
        Math.max(4, textWidth(cleanHeaders[ci]), ...cleanRows.map((r) => textWidth(r[ci])))
      );
      const overhead = 1 + colCount * 3;
      const maxCellsTotal = Math.max(colCount * 4, bodyW - overhead);
      let sumW = widths.reduce((a, v) => a + v, 0);
      while (sumW > maxCellsTotal) {
        let maxI = 0;
        for (let ci = 1; ci < colCount; ci++) if (widths[ci] > widths[maxI]) maxI = ci;
        if (widths[maxI] <= 4) break;
        widths[maxI]--;
        sumW--;
      }
      const runsWidth = (runs) => runs.reduce((acc, r) => acc + textWidth(r?.text || ''), 0);
      const wrapTableCells = (cells, baseStyle) =>
        cells.map((rawCell, ci) => {
          const tmpLinks = [];
          const runs = parseInlineMarkdown(rawCell, baseStyle, tmpLinks);
          tmpLinks.forEach(collectLink);
          return wrapRichRuns(runs, widths[ci]);
        });
      const emitWrappedRow = (wrappedCols, baseStyle, rowPrefix) => {
        const rowH = Math.max(1, ...wrappedCols.map((lines) => lines.length));
        for (let li = 0; li < rowH; li++) {
          const lineRuns = [{ text: '│', color: PALETTE.line }];
          wrappedCols.forEach((lines, ci) => {
            const cellRuns = lines[li] || [];
            const usedW = runsWidth(cellRuns);
            const padR = Math.max(0, widths[ci] - usedW);
            lineRuns.push({ text: ' ', color: baseStyle.color });
            if (cellRuns.length) lineRuns.push(...cellRuns);
            lineRuns.push({ text: ' '.repeat(padR + 1), color: baseStyle.color });
            lineRuns.push({ text: '│', color: PALETTE.line });
          });
          pushRail(`${rowPrefix}-r-${li}`);
          items.push({ id: `${rowPrefix}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: lineRuns });
          y++;
        }
      };

      const topBorder = '┌' + widths.map((w) => '─'.repeat(w + 2)).join('┬') + '┐';
      const midBorder = '├' + widths.map((w) => '─'.repeat(w + 2)).join('┼') + '┤';
      const botBorder = '└' + widths.map((w) => '─'.repeat(w + 2)).join('┴') + '┘';
      const hdrStyle = { color: PALETTE.positive, bold: true };
      const cellStyle = { color: baseTextColor };
      const wrappedHeader = wrapTableCells(rawHeaders, hdrStyle);
      const wrappedRows = rawRows.map((row) => wrapTableCells(row, cellStyle));
      const hasMultiLineRows = wrappedRows.some((wr) => wr.some((lines) => lines.length > 1));

      pushRail(`${idPrefix}-tb-rt-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-t-${bIdx}`, type: 'text', x: bodyX, y, width: bodyW, text: topBorder, color: PALETTE.line });
      y++;
      emitWrappedRow(wrappedHeader, hdrStyle, `${idPrefix}-tb-h-${bIdx}`);
      pushRail(`${idPrefix}-tb-rm-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-m-${bIdx}`, type: 'text', x: bodyX, y, width: bodyW, text: midBorder, color: PALETTE.line });
      y++;
      wrappedRows.forEach((wr, ri) => {
        emitWrappedRow(wr, cellStyle, `${idPrefix}-tb-row-${bIdx}-${ri}`);
        if (hasMultiLineRows && ri < wrappedRows.length - 1) {
          pushRail(`${idPrefix}-tb-sr-${bIdx}-${ri}`);
          items.push({ id: `${idPrefix}-tb-s-${bIdx}-${ri}`, type: 'text', x: bodyX, y, width: bodyW, text: midBorder, color: PALETTE.dim });
          y++;
        }
      });
      pushRail(`${idPrefix}-tb-rb-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-b-${bIdx}`, type: 'text', x: bodyX, y, width: bodyW, text: botBorder, color: PALETTE.line });
      y++;
    } else {
      const lineText = b.text ?? b.content ?? '';
      if (!lineText.trim()) {
        pushRail(`${idPrefix}-bl-${bIdx}`);
        y++;
        continue;
      }
      const tmpLinks = [];
      const runs = parseInlineMarkdown(lineText, { color: baseTextColor }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, bodyW);
      wrapped.forEach((rLine, li) => {
        pushRail(`${idPrefix}-t-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-b-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: rLine });
        y++;
      });
    }
  }
  return { items, endY: y };
}

function buildMessageItems(innerW, viewH) {
  const items = [];
  let y = 0;

  if (state.loadingHistory) {
    const boxW = Math.max(26, Math.min(innerW - 4, 44));
    const boxH = 5;
    const boxX = Math.max(2, Math.floor((innerW - boxW) / 2));
    const boxY = Math.max(1, Math.floor((viewH - boxH) / 2));
    const spin = BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length];
    const dots = TYPING_DOTS[state.animFrame % TYPING_DOTS.length];
    const msg = `${spin} Загрузка диалога${dots}`;
    items.push(
      {
        id: 'loading-box',
        type: 'box',
        x: boxX,
        y: boxY,
        width: boxW,
        height: boxH,
        title: 'amadeus',
        color: PALETTE.line,
        titleColor: PALETTE.positive,
        bg: PALETTE.cardBg,
      },
      {
        id: 'loading-text',
        type: 'text',
        x: boxX + Math.max(2, Math.floor((boxW - textWidth(msg)) / 2)),
        y: boxY + 2,
        width: Math.max(10, boxW - 4),
        text: msg,
        color: PALETTE.positive,
      }
    );
    return { items, contentRows: Math.max(viewH, boxY + boxH + 2) };
  }

  if (!state.activeKey || (!state.messages.length && !state.streamingRunId)) {
    const s = activeSession();
    const boxW = Math.max(24, Math.min(innerW - 4, 72));
    const textW = Math.max(16, boxW - 4);
    const isSelf = isSelfChatActive();
    const hints = isSelf
      ? [
          { text: 'Личные заметки, ссылки, фрагменты кода и файлы — здесь никто не отвечает.', color: PALETTE.foreground },
          { text: 'Все сообщения и вложения мгновенно видны во всех твоих инстанциях Amadeus на любых устройствах.', color: PALETTE.green },
          { text: 'В меню (···) у каждой заметки можно скопировать текст или удалить её.', color: PALETTE.muted },
        ]
      : state.activeKey
        ? [
            { text: 'Напиши сообщение в поле ниже и нажми Enter.', color: PALETTE.foreground },
            { text: 'Кнопка (среда:…) привязывает к этому чату папку на устройстве или сервере Амадеус.', color: PALETTE.muted },
            { text: 'У сообщений в меню (···) снизу доступны «дивергенция» и «скачок в прошлое».', color: PALETTE.muted },
            s?.source === 'telegram'
              ? { text: '✦ Диалог синхронизирован с Telegram — сообщения и файлы видны в боте.', color: PALETTE.green }
              : { text: '✦ Этот диалог начат вне Telegram (или как форк) — в Telegram он виден не будет.', color: PALETTE.amber },
          ]
        : [
            { text: 'Выбери диалог слева или нажми (новый диалог).', color: PALETTE.foreground },
            { text: 'Новые диалоги автоматически создаются как топики в Telegram.', color: PALETTE.green },
            { text: 'Для каждого чата задаются своя среда, модель и усердие.', color: PALETTE.muted },
          ];

    const wrappedHints = hints.map((h) => ({ ...h, lines: wrapWords(h.text, textW) }));
    const totalTextRows = wrappedHints.reduce((acc, h, idx) => acc + h.lines.length + (idx > 0 ? 1 : 0), 0);
    const boxH = totalTextRows + 4;
    const boxX = Math.max(2, Math.floor((innerW - boxW) / 2));
    const boxY = Math.max(1, Math.floor((viewH - boxH) / 2));
    items.push({
      id: 'welcome-box',
      type: 'box',
      x: boxX,
      y: boxY,
      width: boxW,
      height: boxH,
      title: isSelf ? 'самочат' : state.activeKey ? 'пустой диалог' : 'выбери диалог',
      color: PALETTE.line,
      titleColor: PALETTE.positive,
      bg: PALETTE.cardBg,
    });
    let hy = boxY + 2;
    wrappedHints.forEach((h, i) => {
      items.push({
        id: `whint-${i}`,
        type: 'text',
        x: boxX + 2,
        y: hy,
        width: textW,
        height: h.lines.length,
        wrap: true,
        text: h.text,
        color: h.color,
      });
      hy += h.lines.length + 1;
    });
    return { items, contentRows: Math.max(viewH, boxY + boxH + 2) };
  }

  const list = [...state.messages];
  if (state.streamingRunId) {
    const dots = TYPING_DOTS[state.animFrame % TYPING_DOTS.length];
    list.push({
      role: 'assistant',
      text: state.streamingText || `Пишет${dots}`,
      tools: [...state.activeTools],
      steps: state.streamingSteps.length ? [...state.streamingSteps] : undefined,
      streaming: true,
    });
  }
  const queuedList = state.activeKey ? getQueueForSession(state.activeKey) : [];
  for (const qItem of queuedList) {
    list.push({
      role: 'user',
      text: qItem.text,
      files: qItem.files || [],
      queued: true,
      queueId: qItem.id,
      timestamp: qItem.createdAt,
    });
  }

  const curWs = activeSession()?.workspace || { mode: 'none' };
  const contentW = Math.max(20, innerW - 3);
  const myNick = state.me?.username || 'вы';
  for (let idx = 0; idx < list.length; idx++) {
    const m = list[idx];
    const isUser = m.role === 'user';
    const isQueued = Boolean(m.queued);
    const railColor = isQueued ? PALETTE.dim : isUser ? PALETTE.positive : PALETTE.botAccent;
    const who = isUser ? myNick : '@kurisu';
    const toolStr = !isUser && m.tools?.length ? ` [${m.tools.join(', ')}]` : '';

    // Actions dropdown (···) on finished messages AND queued messages
    let menuOpts = null;
    if (isQueued) {
      const qKey = state.activeKey;
      const qId = m.queueId;
      menuOpts = [
        { text: 'отправить сейчас', onActivate: () => sendQueuedItemNow(qKey, qId) },
        { text: 'вернуть в поле ввода', onActivate: () => restoreQueuedItemToComposer(qKey, qId) },
        { text: 'удалить', onActivate: () => removeQueuedItem(qKey, qId) },
      ];
    } else if (!m.streaming) {
      const opts = [];
      const rawCopyText = String(m.text || '');
      if (rawCopyText.trim()) {
        opts.push({
          text: 'копировать текст',
          onActivate: () => {
            if (navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(rawCopyText).catch(() => {});
            } else {
              try {
                const ta = document.createElement('textarea');
                ta.value = rawCopyText;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                ta.remove();
              } catch {}
            }
            showNotice('Текст скопирован');
          },
        });
      }
      let forkTargetId = null;
      let rewindTargetId = null;
      if (isSelfChatActive()) {
        if (m.entryId) {
          opts.push({
            text: 'удалить',
            onActivate: () => deleteSelfChatMessage(m.entryId),
          });
        }
      } else if (activeSession()?.source !== 'agy') {
        if (isUser && m.entryId) {
          forkTargetId = m.entryId;
          rewindTargetId = m.entryId;
        } else if (!isUser) {
          const prevUser = [...list.slice(0, idx)].reverse().find((x) => x.role === 'user' && x.entryId);
          const nextUser = list.slice(idx + 1).find((x) => x.role === 'user' && x.entryId);
          forkTargetId = (nextUser || prevUser)?.entryId || null;
          rewindTargetId = prevUser?.entryId || null;
        }
      }
      if (forkTargetId) {
        opts.push({
          text: 'дивергенция',
          onActivate: () => openForkModal(forkTargetId, m.text),
        });
      }
      if (rewindTargetId) {
        opts.push({
          text: 'скачок в прошлое',
          onActivate: () => performTimeLeap(rewindTargetId),
        });
      }
      if (opts.length) menuOpts = opts;
    }

    const menuW = 7; // ' (···) '
    const maxBubbleTopW = Math.max(22, Math.min(contentW - 2, 48));
    const headerLeft = fitText(`╭─ ${who}${toolStr} `, maxBubbleTopW - 3, true);
    const bubbleLineW = Math.min(maxBubbleTopW, Math.max(textWidth(headerLeft) + 4, 28));
    const ruleFill = Math.max(1, bubbleLineW - textWidth(headerLeft));

    items.push({ id: `mh-${idx}`, type: 'text', x: 1, y, width: bubbleLineW, text: headerLeft + '─'.repeat(ruleFill), color: railColor });
    y++;

    const hasFiles = Array.isArray(m.files) && m.files.length > 0;
    const hasArtifacts = Array.isArray(m.artifacts) && m.artifacts.length > 0;
    const explorerLinks = !isUser && !m.streaming ? extractExplorerLinks(m.text, curWs) : [];
    let displayRawText = explorerLinks.length
      ? String(m.text || '').replace(/\[([^\]]+)\]\(explorer:\/\/[^)]+\)/gi, '').trim()
      : String(m.text || '');
    if (hasFiles && m.files.some((f) => f.kind === 'image')) {
      displayRawText = displayRawText.replace(/!\[[^\]]*\]\((?:\/|file:\/\/\/)[^)\n]+\)/gi, '').trim();
    }
    const baseTextColor = isQueued ? PALETTE.muted : isUser ? PALETTE.userAccent : PALETTE.foreground;
    const mdLinks = [];
    const seenMdLinks = new Set();
    const collectLink = (lnk) => {
      if (!lnk?.url || seenMdLinks.has(lnk.url)) return;
      seenMdLinks.add(lnk.url);
      mdLinks.push(lnk);
    };
    const blocks = parseMessageBlocks(displayRawText);
    const bodyW = Math.max(12, contentW - 2);
    // Trim leading/trailing empty 'line' blocks around code/tables
    while (blocks.length > 1 && blocks[0].kind === 'line' && !blocks[0].text.trim()) blocks.shift();
    while (blocks.length > 1 && blocks[blocks.length - 1].kind === 'line' && !blocks[blocks.length - 1].text.trim()) blocks.pop();

    const rendered = renderMarkdownBlocksToItems(blocks, {
      idPrefix: `m${idx}`,
      startY: y,
      bodyX: 3,
      bodyW,
      railColor,
      baseTextColor,
      onCollectLink: collectLink,
    });
    items.push(...rendered.items);
    y = rendered.endY;

    // Render live agent checklist steps if present (AGY update_steps)
    if (Array.isArray(m.steps) && m.steps.length) {
      items.push(
        { id: `mst-hr-${idx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
        { id: `mst-h-${idx}`, type: 'text', x: 3, y, width: bodyW, text: 'шаги:', color: PALETTE.muted }
      );
      y++;
      m.steps.forEach((st, si) => {
        const icon =
          st.status === 'done'
            ? '✓ '
            : st.status === 'in_progress'
              ? '◐ '
              : st.status === 'failed'
                ? '✕ '
                : '○ ';
        const col =
          st.status === 'done'
            ? PALETTE.green
            : st.status === 'in_progress'
              ? PALETTE.amber
              : st.status === 'failed'
                ? PALETTE.negative
                : PALETTE.dim;
        items.push(
          { id: `mst-r-${idx}-${si}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
          {
            id: `mst-${idx}-${si}`,
            type: 'rich',
            x: 3,
            y,
            width: bodyW,
            runs: [
              { text: '  ' + icon, color: col, bold: st.status === 'in_progress' },
              {
                text: fitText(st.title || '', Math.max(8, bodyW - 5), true),
                color: st.status === 'done' ? PALETTE.muted : PALETTE.foreground,
                strike: st.status === 'skipped',
              },
            ],
          }
        );
        y++;
      });
    }

    // Render captured Markdown artifacts (.md from write_file or AGY brain/)
    const shownArtNames = new Set();
    if (!isUser && !m.streaming && hasArtifacts) {
      m.artifacts.slice(0, 6).forEach((art, aIdx) => {
        if (art.name) shownArtNames.add(art.name.toLowerCase());
        const sz = formatBytes(art.size);
        const szPart = sz ? ` · ${sz}` : '';
        const lbl = fitText(art.title || art.name || 'artifact.md', Math.max(10, contentW - textWidth(szPart) - 10), true);
        items.push(
          { id: `mar-r-${idx}-${aIdx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
          {
            id: `mar-${idx}-${aIdx}`,
            type: 'button',
            x: 3,
            y,
            text: `[📄 ${lbl}${szPart}]`,
            color: PALETTE.positive,
            bg: PALETTE.codeBg,
            label: `открыть артефакт ${art.name || lbl}`,
            onActivate: () => openMarkdownArtifactModal(art),
          }
        );
        y++;
      });
    }

    // Render clickable buttons for markdown links (https:// or file:/// in user storage / AGY brain)
    if (!isUser && !m.streaming && mdLinks.length) {
      const ownerId = state.me?.owner || '';
      mdLinks.slice(0, 8).forEach((lnk, li) => {
        const isWeb = /^https?:\/\//i.test(lnk.url);
        const isFile = /^file:\/\//i.test(lnk.url);
        if (!isWeb && !isFile) return;
        const cleanFilePath = isFile ? decodeURIComponent(lnk.url.replace(/^file:\/\//i, '').replace(/#.*$/, '')) : '';
        const baseName = cleanFilePath.split('/').pop() || '';
        const isMdFile = isFile && /\.(?:md|markdown)$/i.test(cleanFilePath);
        if (isMdFile && baseName && shownArtNames.has(baseName.toLowerCase())) return;
        const storageMarker = ownerId ? `/user-repos/${ownerId}` : '';
        const inPersonalStorage = isFile && storageMarker && cleanFilePath.includes(storageMarker);
        const btnLabel = fitText(lnk.label || (isWeb ? lnk.url : baseName || 'файл'), Math.max(10, contentW - 10), true);
        const btnTxt = isWeb ? `[↗ ${btnLabel}]` : isMdFile ? `[📄 ${btnLabel}]` : inPersonalStorage ? `[📁 ${btnLabel}]` : `[📄 ${btnLabel}]`;
        items.push(
          { id: `mlk-r-${idx}-${li}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
          {
            id: `mlk-${idx}-${li}`,
            type: 'button',
            x: 3,
            y,
            text: btnTxt,
            color: PALETTE.positive,
            bg: PALETTE.codeBg,
            onActivate: () => {
              if (isWeb) {
                window.open(lnk.url, '_blank', 'noopener,noreferrer');
              } else if (isMdFile) {
                openMarkdownArtifactByPath(cleanFilePath, lnk.label || baseName);
              } else if (inPersonalStorage) {
                const rel = cleanFilePath.slice(cleanFilePath.indexOf(storageMarker) + storageMarker.length).replace(/^\/+/, '');
                if (!rel) {
                  openStorageAt('.', '');
                } else {
                  const parts = rel.split('/');
                  const dirRel = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
                  openStorageAt(dirRel, rel);
                }
              } else if (getNative()?.openInExplorer) {
                openLocalInExplorer(cleanFilePath);
              } else {
                navigator.clipboard?.writeText(cleanFilePath).catch(() => {});
                showNotice(`Путь скопирован: ${cleanFilePath}`);
              }
            },
          }
        );
        y++;
      });
    }

    // Render attached media/files received from Kurisu / AGY (inline image preview + download, or direct file download)
    if (hasFiles) {
      m.files.forEach((f, fIdx) => {
        const sz = formatBytes(f.size);
        const szPart = sz ? ` · ${sz}` : '';
        if (f.kind === 'image') {
          if (f.url && !m.streaming) {
            const imgH = 10;
            const imgW = Math.max(18, Math.min(bodyW - 2, 42));
            for (let ri = 0; ri < imgH; ri++) {
              items.push({ id: `mfi-r-${idx}-${fIdx}-${ri}`, type: 'text', x: 1, y: y + ri, width: 2, text: '│ ', color: railColor });
            }
            items.push({
              id: `mfi-${idx}-${fIdx}`,
              type: 'image',
              x: 3,
              y,
              width: imgW,
              height: imgH,
              src: f.url,
              fit: 'contain',
              label: f.name || 'image.png',
              bg: PALETTE.codeBg,
              onActivate: () => {
                state.modal = { kind: 'media-preview', file: f };
                draw();
              },
            });
            y += imgH;
          }
          items.push({ id: `mfr-${idx}-${fIdx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
          const dlTxt = '[↓ скачать]';
          const dlW = textWidth(dlTxt);
          const nameBudget = Math.max(10, contentW - dlW - 9);
          const prevTxt = `[🖼 ${fitText(f.name || 'image.png', nameBudget, true)}]`;
          const prevW = textWidth(prevTxt);
          items.push(
            {
              id: `mfv-${idx}-${fIdx}`,
              type: 'button',
              x: 3,
              y,
              text: prevTxt,
              color: PALETTE.positive,
              bg: PALETTE.codeBg,
              label: `открыть изображение ${f.name}`,
              onActivate: () => {
                state.modal = { kind: 'media-preview', file: f };
                draw();
              },
            },
            {
              id: `mfd-${idx}-${fIdx}`,
              type: 'button',
              x: 3 + prevW + 1,
              y,
              text: dlTxt,
              color: PALETTE.muted,
              bg: PALETTE.codeBg,
              label: `скачать ${f.name}`,
              onActivate: () => downloadMediaFile(f),
            }
          );
          const szX = 3 + prevW + 1 + dlW + 1;
          if (sz && szX + textWidth(sz) < innerW) {
            items.push({ id: `mfs-${idx}-${fIdx}`, type: 'text', x: szX, y, width: Math.max(1, textWidth(sz)), text: sz, color: PALETTE.dim });
          }
        } else {
          items.push({ id: `mfr-${idx}-${fIdx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
          const icon = f.kind === 'audio' ? '♪' : f.kind === 'video' ? '▶' : '📄';
          const nameBudget = Math.max(10, contentW - textWidth(szPart) - 10);
          const fileTxt = `[${icon} ${fitText(f.name || 'file', nameBudget, true)}${szPart} ↓]`;
          items.push({
            id: `mfd-${idx}-${fIdx}`,
            type: 'button',
            x: 3,
            y,
            text: fileTxt,
            color: PALETTE.positive,
            bg: PALETTE.codeBg,
            label: `скачать файл ${f.name}`,
            onActivate: () => downloadMediaFile(f),
          });
        }
        y++;
      });
    }

    // Render clickable PC Explorer / Finder links extracted from Kurisu's message
    if (explorerLinks.length) {
      explorerLinks.forEach((lnk, lIdx) => {
        const nameBudget = Math.max(10, contentW - 8);
        const btnTxt = `[📂 ${fitText(lnk.label, nameBudget, true)}]`;
        items.push(
          { id: `mer-${idx}-${lIdx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
          {
            id: `mel-${idx}-${lIdx}`,
            type: 'button',
            x: 3,
            y,
            text: btnTxt,
            color: PALETTE.positive,
            bg: PALETTE.codeBg,
            label: `открыть в проводнике ${lnk.path}`,
            onActivate: () => openExplorerLink(lnk),
          }
        );
        y++;
      });
    }

    // Bottom bubble line extended ~6 chars right with timestamp (or "отправится позже") + muted flush (···) menu
    const tsLabel = isQueued ? 'отправится позже' : m.timestamp ? formatShortTime(m.timestamp) : '';
    const footText = tsLabel ? `╰─ ${tsLabel} ──────` : '╰────────';
    const footW = textWidth(footText);
    items.push({ id: `mf-${idx}`, type: 'text', x: 1, y, width: footW, text: footText, color: PALETTE.dim });
    if (menuOpts) {
      items.push({
        id: `mact-${idx}`,
        type: 'menu',
        compact: true,
        x: 1 + footW,
        y,
        width: 5,
        text: '[···]',
        color: PALETTE.dim,
        label: 'действия с сообщением',
        options: menuOpts,
      });
    }
    y += 2;
  }

  if (state.pendingQuestion && state.pendingQuestion.sessionKey === state.activeKey && !state.streamingRunId) {
    const qCnt = state.pendingQuestion.questions?.length || 1;
    const btnTxt = qCnt > 1 ? `[? ответить на вопросы агента (${qCnt})]` : '[? ответить на вопрос агента]';
    items.push({
      id: 'btn-open-pending-q',
      type: 'button',
      x: 2,
      y,
      text: btnTxt,
      color: PALETTE.positive,
      bg: PALETTE.codeBg,
      onActivate: () => openAskQuestionModal(state.pendingQuestion),
    });
    y += 2;
  }

  return { items, contentRows: Math.max(viewH, y) };
}

function getDeviceDisplayName() {
  const candidates = [
    state.pcMount?.deviceLabel,
    state.me?.folder?.deviceLabel,
    state.me?.activeDevices?.[0]?.label,
    state.me?.pairedDevices?.[0]?.label,
  ];
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (s && s.toLowerCase() !== 'pc' && s.toLowerCase() !== 'пк') return s;
  }
  return state.me?.pairedDevices?.[0]?.label || 'этот ПК';
}

function formatTokensShort(n) {
  const v = Number(n || 0);
  if (!v) return '0';
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M';
  if (v >= 1_000) return (v / 1_000).toFixed(1) + 'K';
  return String(v);
}

function formatDateTimeFull(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  return (
    d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) +
    ' ' +
    d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  );
}

function formatResetInfo(ts) {
  if (!ts) return '';
  const diffMs = ts - Date.now();
  const dt = formatDateTimeFull(ts);
  if (diffMs <= 0) return `сброс: ${dt}`;
  const mins = Math.round(diffMs / 60_000);
  const days = Math.floor(mins / (24 * 60));
  const hrs = Math.floor((mins % (24 * 60)) / 60);
  const remM = mins % 60;
  const rel = days > 0 ? `${days}д ${hrs}ч` : hrs > 0 ? `${hrs}ч ${remM}м` : `${Math.max(1, remM)}м`;
  return `сброс: ${dt} (через ${rel})`;
}

function quotaColor(remainingPct) {
  if (remainingPct >= 50) return PALETTE.green;
  if (remainingPct >= 20) return PALETTE.amber;
  return PALETTE.negative;
}

function quotaBar(remainingPct, width = 16) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(remainingPct || 0))));
  const filled = Math.round((pct / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(Math.max(0, width - filled));
}

function localizeWindowLabel(label) {
  const s = String(label || '').trim();
  if (/^168h$/i.test(s) || /weekly/i.test(s)) return 'Неделя';
  if (/^5h$/i.test(s) || /five\s*hour/i.test(s)) return '5 часов';
  if (/^24h$/i.test(s) || /daily/i.test(s)) return 'Сутки';
  return s || 'Лимит';
}

function buildModalOverlay() {
  const m = state.modal;
  if (!m) return null;

  const modalCloseBtn = (id, w, onClose = () => { state.modal = null; draw(); }) => ({
    id,
    type: 'button',
    x: Math.max(2, w - 5),
    y: 0,
    text: '[X]',
    color: PALETTE.muted,
    intent: 'danger',
    bg: PALETTE.overlayBg,
    label: 'закрыть',
    onActivate: onClose,
  });

  if (m.kind === 'login-code') {
    const step = m.step || 'target';
    const w = Math.min(state.cols - 4, 58);
    const innerW = Math.max(20, w - 6);
    const errLines = m.error ? wrapWords(m.error, innerW).slice(0, 3) : [];
    const infoLines = m.info ? wrapWords(m.info, innerW).slice(0, 4) : [];
    const showReqBtn = step === 'target' && Boolean(m.canRequestAccess) && !m.accessSent;

    let extraH = 0;
    if (errLines.length) extraH += 1 + errLines.length;
    if (showReqBtn) extraH += 2;
    if (infoLines.length) extraH += 1 + infoLines.length;
    const h = 9 + extraH;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);

    const requestCode = async () => {
      if (m.busy) return;
      const target = (m.target || '').trim();
      if (!target) {
        m.error = 'Введи логин Telegram';
        m.canRequestAccess = false;
        m.info = '';
        draw();
        setTimeout(() => frame.focus('lc-target'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      m.canRequestAccess = false;
      m.accessSent = false;
      draw();
      try {
        const res = await api('/app/auth/request-code', {
          method: 'POST',
          body: JSON.stringify({ target }),
        });
        m.busy = false;
        m.step = 'code';
        m.display = res.display || target;
        m.info = res.message || '';
        m.error = '';
        draw();
        setTimeout(() => frame.focus('lc-input'), 0);
      } catch (err) {
        m.busy = false;
        m.error = err?.message || 'Ошибка проверки логина';
        m.canRequestAccess = Boolean(err?.data?.canRequestAccess);
        draw();
        setTimeout(() => frame.focus('lc-target'), 0);
      }
    };

    const requestAccess = async () => {
      if (m.busy) return;
      const target = (m.target || '').trim();
      if (!target) return;
      m.busy = true;
      m.error = '';
      draw();
      try {
        const res = await api('/app/auth/request-access', {
          method: 'POST',
          body: JSON.stringify({ target }),
        });
        m.busy = false;
        if (res.alreadyAllowed) {
          m.canRequestAccess = false;
          m.info = res.message || 'Доступ уже открыт — запроси код входа!';
        } else {
          m.accessSent = true;
          m.canRequestAccess = false;
          m.info = res.message || 'Запрос отправлен админам в Telegram.';
        }
        draw();
      } catch (err) {
        m.busy = false;
        m.error = err?.message || 'Не удалось отправить запрос админам';
        draw();
      }
    };

    const submitCode = async () => {
      if (m.busy) return;
      const code = (m.code || '').trim();
      if (!code) {
        m.error = 'Вставь код из Telegram';
        draw();
        setTimeout(() => frame.focus('lc-input'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      draw();
      try {
        const native = getNative();
        if (native?.loginWithCode) {
          await native.loginWithCode(code);
        } else {
          await api('/app/login-code', {
            method: 'POST',
            body: JSON.stringify({ code }),
          });
        }
        state.authEpoch++;
        state.authChecking = false;
        state.pendingEnter = true;
        await loadAuthenticatedData({ epoch: state.authEpoch, openWorkspaceIfPending: true });
      } catch (err) {
        m.busy = false;
        m.error = typeof err === 'string' ? err : err?.message || 'Код устарел';
        draw();
        setTimeout(() => frame.focus('lc-input'), 0);
      }
    };

    const items = [
      {
        id: 'lc-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: step === 'target' ? 'вход' : 'код из telegram',
        color: PALETTE.positive,
      },
      modalCloseBtn('lc-close', w),
    ];

    if (step === 'target') {
      items.push(
        { id: 'lc-lbl', type: 'text', x: 3, y: 2, width: innerW, text: 'Логин Telegram:', color: PALETTE.muted },
        {
          id: 'lc-target',
          type: 'input',
          x: 3,
          y: 4,
          width: innerW,
          value: m.target || '',
          placeholder: '@username',
          label: 'логин telegram',
          maxLength: 80,
          onInput: (v) => {
            m.target = v;
            if (m.error || m.canRequestAccess || m.info || m.accessSent) {
              m.error = '';
              m.info = '';
              m.canRequestAccess = false;
              m.accessSent = false;
              draw();
            }
          },
          onSubmit: requestCode,
        },
        {
          id: 'lc-req',
          type: 'button',
          x: 3,
          y: 6,
          text: m.busy ? '[отправка…]' : '[получить код]',
          disabled: Boolean(m.busy),
          color: PALETTE.positive,
          onActivate: requestCode,
        }
      );
    } else {
      const subTxt = m.display
        ? `Код отправлен в ЛС (${fitText(m.display, Math.max(8, innerW - 22), true)}):`
        : 'Код от бота @KurisuMakise17Bot:';
      items.push(
        { id: 'lc-sub', type: 'text', x: 3, y: 2, width: innerW, text: subTxt, color: PALETTE.muted },
        {
          id: 'lc-input',
          type: 'input',
          x: 3,
          y: 4,
          width: innerW,
          value: m.code || '',
          placeholder: 'XXXX-XXXX',
          label: 'код для входа',
          maxLength: 24,
          onInput: (v) => {
            m.code = v;
            if (m.error) {
              m.error = '';
              draw();
            }
          },
          onSubmit: submitCode,
        },
        {
          id: 'lc-ok',
          type: 'button',
          x: 3,
          y: 6,
          text: m.busy ? '[проверка…]' : '[войти]',
          disabled: Boolean(m.busy),
          color: PALETTE.positive,
          onActivate: submitCode,
        }
      );
    }

    let curY = 8;
    errLines.forEach((line, i) => {
      items.push({
        id: `lc-err-${i}`,
        type: 'text',
        x: 3,
        y: curY++,
        width: innerW,
        text: line,
        color: PALETTE.negative,
      });
    });
    if (showReqBtn) {
      curY++;
      items.push({
        id: 'lc-ask-access',
        type: 'button',
        x: 3,
        y: curY,
        text: m.busy ? '[отправка…]' : '[попросить доступ у админов]',
        disabled: Boolean(m.busy),
        color: PALETTE.positive,
        onActivate: requestAccess,
      });
      curY += 2;
    }
    infoLines.forEach((line, i) => {
      items.push({
        id: `lc-info-${i}`,
        type: 'text',
        x: 3,
        y: curY++,
        width: innerW,
        text: line,
        color: PALETTE.green,
      });
    });

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: step === 'target' ? 'вход в amadeus' : 'код из telegram',
      onDismiss: () => {
        if (m.busy) return;
        state.modal = null;
        draw();
      },
      items,
    };
  }

  if (m.kind === 'artifact-detail' && m.artifact) {
    const a = m.artifact;
    const isMedia = a.source === 'cloud' && (a.kind === 'image' || a.kind === 'video') && a.url;
    const w = Math.max(44, Math.min(state.cols - 4, isMedia ? 86 : 68));
    const h = isMedia ? Math.max(18, Math.min(state.rows - 4, 34)) : 12;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const isCloud = a.source === 'cloud';
    const srcLabel = isCloud ? 'облако (хранилище)' : `локальный ПК${a.workspaceName ? ' · ' + a.workspaceName : ''}`;
    const sz = a.size ? formatBytes(a.size) : '';
    const dlgTitle = a.sessionTitle || (state.sessions.find((s) => s.key === a.sessionKey)?.title) || '';
    const metaLine = [srcLabel, sz, dlgTitle ? `диалог: ${dlgTitle}` : ''].filter(Boolean).join(' · ');

    const items = [
      { id: 'ad-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText(a.name || 'артефакт', w - 10, true), color: PALETTE.positive },
      modalCloseBtn('ad-close', w),
      { id: 'ad-meta', type: 'text', x: 2, y: 2, width: w - 4, text: metaLine, color: PALETTE.muted, marquee: true },
    ];

    if (isMedia) {
      items.push({
        id: 'ad-media',
        type: a.kind === 'video' ? 'video' : 'image',
        x: 2,
        y: 4,
        width: w - 4,
        height: h - 7,
        src: a.url,
        fit: 'contain',
        controls: a.kind === 'video',
        muted: false,
        label: a.name || 'артефакт',
        bg: PALETTE.background,
      });
    } else {
      const locStr = isCloud ? (a.relPath ? '/' + a.relPath : a.name) : (a.localPath || a.name);
      items.push(
        { id: 'ad-path-l', type: 'text', x: 2, y: 4, width: w - 4, text: `Расположение: ${locStr}`, color: PALETTE.foreground, marquee: true },
        { id: 'ad-type-l', type: 'text', x: 2, y: 6, width: w - 4, text: `Тип: ${a.mime || a.kind || 'файл'}${a.createdAt ? ' · ' + formatShortTime(a.createdAt) : ''}`, color: PALETTE.dim, marquee: true }
      );
    }

    const by = h - 2;
    let bx = 2;
    const addActionBtn = (id, text, color, onActivate, intent) => {
      const bw = textWidth(text);
      if (bx + bw > w - 2) return;
      items.push({ id, type: 'button', x: bx, y: by, text, color, ...(intent ? { intent } : {}), onActivate });
      bx += bw + 2;
    };

    if (isCloud && /\.(?:md|markdown)$/i.test(a.name || '') && a.url) {
      addActionBtn('ad-mdview', '[просмотр]', PALETTE.positive, () => openMarkdownArtifactModal(a));
    }
    if (a.sessionKey) {
      addActionBtn('ad-chat', '[к диалогу]', PALETTE.positive, async () => {
        const sk = a.sessionKey;
        state.modal = null;
        await selectSession(sk);
      });
    }
    if (isCloud && a.inStorage !== false) {
      addActionBtn('ad-loc-cloud', '[открыть расположение]', PALETTE.muted, () => openCloudLocationInStorage(a));
    } else if (!isCloud && a.localPath) {
      addActionBtn('ad-loc-pc', '[открыть расположение]', PALETTE.positive, () => {
        openExplorerLink({ path: a.localPath, label: a.name });
      });
    }
    if (isCloud && (a.downloadUrl || a.url)) {
      addActionBtn('ad-dl', '[↓ скачать]', PALETTE.muted, () => downloadMediaFile(a));
    }
    if (isCloud) {
      addActionBtn(
        'ad-del',
        '[удалить]',
        PALETTE.muted,
        () => {
          state.modal = { kind: 'confirm-delete-artifact', artifact: a };
          draw();
        },
        'danger'
      );
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: a.name || 'артефакт',
      onDismiss: () => { state.modal = null; draw(); },
      items,
    };
  }

  if (m.kind === 'confirm-delete-artifact' && m.artifact) {
    const a = m.artifact;
    const w = Math.min(state.cols - 4, 58);
    const h = 9;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'удалить артефакт',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cda-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить из хранилища', color: PALETTE.negative },
        modalCloseBtn('cda-close', w),
        { id: 'cda-txt', type: 'text', x: 3, y: 3, width: w - 6, text: `Удалить «${fitText(a.name || '', w - 18, true)}»?`, color: PALETTE.foreground },
        { id: 'cda-ok', type: 'button', x: 3, y: 6, text: '[удалить]', color: PALETTE.muted, intent: 'danger', onActivate: () => deleteArtifactById(a) },
        { id: 'cda-no', type: 'button', x: 16, y: 6, text: '[отмена]', color: PALETTE.muted, onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'confirm-delete-storage') {
    const w = Math.min(state.cols - 4, 60);
    const h = 9;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'удалить из хранилища',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cds-box', type: 'box', x: 0, y: 0, width: w, height: h, title: m.isDir ? 'удалить папку' : 'удалить файл', color: PALETTE.negative },
        modalCloseBtn('cds-close', w),
        { id: 'cds-txt', type: 'text', x: 3, y: 3, width: w - 6, text: `Удалить «${fitText(m.label || '', w - 18, true)}» навсегда?`, color: PALETTE.foreground },
        { id: 'cds-ok', type: 'button', x: 3, y: 6, text: '[удалить]', color: PALETTE.muted, intent: 'danger', onActivate: () => deleteStorageItem(m.relPath, m.label) },
        { id: 'cds-no', type: 'button', x: 16, y: 6, text: '[отмена]', color: PALETTE.muted, onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'storage-mkdir') {
    const w = Math.min(state.cols - 4, 54);
    const h = 10;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const name = (m.name || '').trim();
      if (!name) return;
      state.modal = null;
      draw();
      try {
        await api('/app/api/storage/mkdir', {
          method: 'POST',
          body: JSON.stringify({ parentRel: state.storage.currentRel || '.', name }),
        });
        showNotice(`Папка «${name}» создана`);
        await loadStorageDir(state.storage.currentRel || '.');
      } catch (err) {
        showNotice(err.message);
      }
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'новая папка в хранилище',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'smk-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'новая папка', color: PALETTE.positive },
        modalCloseBtn('smk-close', w),
        { id: 'smk-l', type: 'text', x: 3, y: 2, width: w - 6, text: 'Имя папки:', color: PALETTE.muted },
        { id: 'smk-in', type: 'input', x: 3, y: 4, width: w - 6, value: m.name || '', placeholder: 'Например: renders', label: 'имя папки', maxLength: 72, onInput: (v) => { m.name = v; }, onSubmit: submit },
        { id: 'smk-ok', type: 'button', x: 3, y: 7, text: '[создать]', color: PALETTE.positive, onActivate: submit },
        { id: 'smk-no', type: 'button', x: 16, y: 7, text: '[отмена]', color: PALETTE.muted, onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'media-preview' && m.file) {
    const f = m.file;
    const w = Math.max(36, Math.min(state.cols - 4, 86));
    const h = Math.max(16, Math.min(state.rows - 4, 34));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const sz = formatBytes(f.size);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: f.name || 'изображение',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'mp-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText(f.name || 'изображение', w - 10, true), color: PALETTE.positive },
        modalCloseBtn('mp-close', w),
        {
          id: 'mp-img',
          type: 'image',
          x: 2,
          y: 2,
          width: w - 4,
          height: h - 5,
          src: f.url,
          label: f.name || 'изображение',
          bg: PALETTE.background,
        },
        {
          id: 'mp-dl',
          type: 'button',
          x: 2,
          y: h - 2,
          text: '[↓ скачать файл]',
          color: PALETTE.positive,
          onActivate: () => downloadMediaFile(f),
        },
        ...(sz
          ? [{ id: 'mp-sz', type: 'text', x: w - textWidth(sz) - 3, y: h - 2, width: textWidth(sz), text: sz, color: PALETTE.muted }]
          : []),
      ],
    };
  }

  if (m.kind === 'chat-settings') {
    const s = activeSession();
    if (!s) return null;
    const w = Math.min(state.cols - 4, 68);
    const h = 14;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const col1X = 3;
    const col2X = Math.floor(w / 2) + 1;

    const isAgySess = s.source === 'agy';
    const eligibleModels = state.models.filter((mm) => (isAgySess ? mm.engine === 'agy' || mm.provider === 'agy' : mm.engine !== 'agy' && mm.provider !== 'agy'));
    const curModelId = s.model || (isAgySess ? eligibleModels[0]?.id || 'agy/gemini-4-neon' : state.defaultModel || 'gpt-6.2-astra');
    const curModelShort = curModelId.includes('/') ? curModelId.split('/').pop() : curModelId;
    const modelLbl = `[модель:${fitText(curModelShort, 15, true)}]`;
    const modelMenuW = textWidth(modelLbl) + 2;
    const modelOptions = (eligibleModels.length ? eligibleModels : [{ id: curModelId, shortId: curModelShort }]).map((mm) => ({
      text: (mm.id === curModelId || mm.shortId === curModelShort ? '● ' : '  ') + mm.shortId,
      onActivate: () => patchActiveSession({ model: mm.id }),
    }));

    const thinkOpts = activeThinkingOptions();
    const curThink = thinkOpts.includes(state.thinking) ? state.thinking : thinkOpts[0] || '—';
    const thinkLbl = thinkOpts.length ? `[усердие:${curThink}]` : '[усердие:—]';
    const thinkW = textWidth(thinkLbl) + 2;

    const isTg = s.source === 'telegram';
    const tgTxt = isTg ? (state.mirrorTelegram ? '[дублировать в тг:вкл]' : '[дублировать в тг:выкл]') : '[начат не в тг]';
    const autoTxt = s.autoApprove ? '[автоапрув:вкл]' : '[автоапрув:выкл]';

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'настройки диалога',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cs-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'настройки диалога', color: PALETTE.positive },
        modalCloseBtn('cs-close', w),
        // Column 1 (2-row spacing between items: y=2, y=5, y=8, y=11)
        {
          id: 'cs-rename',
          type: 'button',
          x: col1X,
          y: 2,
          text: '[переименовать]',
          onActivate: () => {
            state.modal = { kind: 'rename', title: s.title || '' };
            draw();
            setTimeout(() => frame.focus('np-input'), 0);
          },
        },
        {
          id: 'cs-pin',
          type: 'button',
          x: col1X,
          y: 5,
          text: s.pinned ? '[открепить]' : '[закрепить]',
          color: s.pinned ? PALETTE.positive : PALETTE.muted,
          onActivate: () => {
            state.modal = null;
            togglePinSession(s);
          },
        },
        {
          id: 'cs-auto',
          type: 'button',
          x: col1X,
          y: 8,
          text: autoTxt,
          color: s.autoApprove ? PALETTE.positive : PALETTE.muted,
          onActivate: () => toggleAutoApprove(s),
        },
        {
          id: 'cs-del',
          type: 'button',
          x: col1X,
          y: 11,
          text: '[удалить диалог]',
          color: PALETTE.muted,
          intent: 'danger',
          onActivate: () => {
            state.modal = { kind: 'confirm-delete', sessionKey: s.key, title: s.title };
            draw();
          },
        },
        // Column 2 (2-row spacing between items: y=2, y=5, y=8)
        {
          id: 'cs-model',
          type: 'menu',
          x: col2X,
          y: 2,
          text: modelLbl,
          width: modelMenuW,
          label: 'выбор модели',
          options: modelOptions,
        },
        {
          id: 'cs-think',
          type: 'menu',
          x: col2X,
          y: 5,
          text: thinkLbl,
          width: thinkW,
          disabled: thinkOpts.length === 0,
          label: 'уровень усердия',
          options: thinkOpts.map((lvl) => ({
            text: lvl === curThink ? `● ${lvl}` : `  ${lvl}`,
            onActivate: () => {
              state.thinking = lvl;
              patchActiveSession({ thinkingLevel: lvl });
            },
          })),
        },
        {
          id: 'cs-tg',
          type: 'button',
          x: col2X,
          y: 8,
          text: tgTxt,
          disabled: !isTg,
          color: isTg ? (state.mirrorTelegram ? PALETTE.positive : PALETTE.muted) : PALETTE.dim,
          onActivate: () => {
            if (!isTg) return;
            state.mirrorTelegram = !state.mirrorTelegram;
            draw();
          },
        },
      ],
    };
  }

  if (m.kind === 'footer-settings') {
    const curFont = activeFont();
    const curTheme = activeTheme();
    const fsValStr = String(state.fontSize);
    const isMinFs = state.fontSize <= FONT_SIZES[0];
    const isMaxFs = state.fontSize >= FONT_SIZES[FONT_SIZES.length - 1];
    const sfxTxt = state.sfxEnabled ? '[звуки:вкл]' : '[звуки:выкл]';
    const midiTxt = state.midiWanted ? '[♪ миди:вкл]' : '[♪ миди:выкл]';
    const userTag = state.me ? state.me.username || state.me.owner : 'подключение…';

    const twoCol = state.cols - 4 >= 48;
    const w = Math.min(state.cols - 4, twoCol ? 62 : 42);
    const h = twoCol ? 15 : 19;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const col1X = 3;
    const col2X = twoCol ? Math.max(26, Math.floor(w / 2) + 2) : 3;

    const fsRow = 3;
    const ffRow = 6;
    const thRow = 9;
    const sfxRow = twoCol ? 3 : 11;
    const midiRow = twoCol ? 6 : 13;
    const relRow = twoCol ? 9 : 15;
    const splRow = twoCol ? 12 : 17;

    const modalItems = [
      { id: 'fm-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'настройки интерфейса', color: PALETTE.positive },
      modalCloseBtn('fm-close', w),
      // Font size stepper
      { id: 'fm-fs-lbl', type: 'text', x: col1X, y: fsRow - 1, width: 14, text: 'кегль', color: PALETTE.dim },
      { id: 'fm-fs-minus', type: 'button', x: col1X, y: fsRow, text: '[-]', disabled: isMinFs, color: PALETTE.muted, label: 'уменьшить кегль', onActivate: () => stepFontSize(-1) },
      { id: 'fm-fs-val', type: 'text', x: col1X + 4, y: fsRow, width: Math.max(2, textWidth(fsValStr)), text: fsValStr, color: state.fontSize !== DEFAULT_FONT_SIZE ? PALETTE.positive : PALETTE.foreground },
      { id: 'fm-fs-plus', type: 'button', x: col1X + 5 + textWidth(fsValStr), y: fsRow, text: '[+]', disabled: isMaxFs, color: PALETTE.muted, label: 'увеличить кегль', onActivate: () => stepFontSize(1) },
      // Font family stepper
      { id: 'fm-ff-lbl', type: 'text', x: col1X, y: ffRow - 1, width: 14, text: 'шрифт', color: PALETTE.dim },
      { id: 'fm-ff-prev', type: 'button', x: col1X, y: ffRow, text: '[<]', color: PALETTE.muted, label: 'предыдущий шрифт', onActivate: () => stepFontFamily(-1) },
      { id: 'fm-ff-val', type: 'text', x: col1X + 4, y: ffRow, width: Math.max(1, textWidth(curFont.label)), text: curFont.label, color: state.fontId !== MONO_FONTS[0].id ? PALETTE.positive : PALETTE.foreground },
      { id: 'fm-ff-next', type: 'button', x: col1X + 5 + textWidth(curFont.label), y: ffRow, text: '[>]', color: PALETTE.muted, label: 'следующий шрифт', onActivate: () => stepFontFamily(1) },
      // Theme stepper
      { id: 'fm-th-lbl', type: 'text', x: col1X, y: thRow - 1, width: 14, text: 'тема', color: PALETTE.dim },
      { id: 'fm-th-prev', type: 'button', x: col1X, y: thRow, text: '[<]', color: PALETTE.muted, label: 'предыдущая цветовая схема', onActivate: () => stepTheme(-1) },
      { id: 'fm-th-val', type: 'text', x: col1X + 4, y: thRow, width: Math.max(1, textWidth(curTheme.label)), text: curTheme.label, color: state.themeId !== THEMES[0].id ? PALETTE.positive : PALETTE.foreground },
      { id: 'fm-th-next', type: 'button', x: col1X + 5 + textWidth(curTheme.label), y: thRow, text: '[>]', color: PALETTE.muted, label: 'следующая цветовая схема', onActivate: () => stepTheme(1) },
      // Audio & navigation actions
      { id: 'fm-sfx', type: 'button', x: col2X, y: sfxRow, text: sfxTxt, color: state.sfxEnabled ? PALETTE.positive : PALETTE.muted, onActivate: () => toggleSfx() },
      { id: 'fm-midi', type: 'button', x: col2X, y: midiRow, text: midiTxt, color: state.midiWanted ? PALETTE.positive : PALETTE.muted, onActivate: () => toggleMidi() },
      { id: 'fm-reload', type: 'button', x: col2X, y: relRow, text: '[↻ обновить]', color: PALETTE.muted, label: 'обновить интерфейс Amadeus', onActivate: () => { state.modal = null; reloadApp(); } },
      {
        id: 'fm-splash',
        type: 'button',
        x: col2X,
        y: splRow,
        text: '[приветствие]',
        color: PALETTE.muted,
        onActivate: () => {
          state.modal = null;
          state.screen = 'splash';
          syncMinWindowSize();
          const next = computeGridSize();
          if (next.cols !== state.cols || next.rows !== state.rows) {
            state.cols = next.cols;
            state.rows = next.rows;
            frame.resizeGrid(state.cols, state.rows);
          }
          draw();
        },
      },
    ];
    if (twoCol) {
      modalItems.push({ id: 'fm-user', type: 'text', x: col1X, y: 12, width: Math.max(8, col2X - col1X - 2), text: fitText(userTag, Math.max(8, col2X - col1X - 2), true), color: PALETTE.muted });
    }
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'настройки интерфейса',
      onDismiss: () => { state.modal = null; draw(); },
      items: modalItems,
    };
  }

  if (m.kind === 'confirm-delete') {
    const w = Math.min(state.cols - 4, 58);
    const h = 9;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'удалить диалог',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cd-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить диалог', color: PALETTE.negative },
        modalCloseBtn('cd-close', w),
        { id: 'cd-txt', type: 'text', x: 3, y: 3, width: w - 6, text: `Удалить «${fitText(m.title || '', w - 18, true)}»?`, color: PALETTE.foreground },
        {
          id: 'cd-ok',
          type: 'button',
          x: 3,
          y: 6,
          text: '[удалить]',
          intent: 'danger',
          onActivate: async () => {
            const key = m.sessionKey;
            state.modal = null;
            draw();
            await deleteSession(key);
          },
        },
        { id: 'cd-cancel', type: 'button', x: 16, y: 6, text: '[отмена]', onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'new-project' || m.kind === 'rename') {
    const isRename = m.kind === 'rename';
    const showEngine = !isRename && Boolean(state.me?.agyEnabled);
    const engine = m.engine === 'agy' ? 'agy' : 'openclaw';
    const w = Math.min(state.cols - 4, 58);
    const h = showEngine ? 12 : 10;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const title = (m.title || '').trim();
      const chosenEngine = showEngine ? engine : 'openclaw';
      state.modal = null;
      draw();
      if (isRename) {
        if (title) await patchActiveSession({ title });
      } else {
        await createProject(title || (chosenEngine === 'agy' ? 'Новый диалог AGY' : 'Новый диалог'), chosenEngine);
      }
    };
    const modalItems = [
      { id: 'np-box', type: 'box', x: 0, y: 0, width: w, height: h, title: isRename ? 'переименовать диалог' : 'новый диалог', color: PALETTE.positive },
      modalCloseBtn('np-close', w),
      { id: 'np-lbl', type: 'text', x: 3, y: 2, width: w - 6, text: 'Название диалога:', color: PALETTE.muted },
      {
        id: 'np-input',
        type: 'input',
        x: 3,
        y: 4,
        width: w - 6,
        value: m.title || '',
        placeholder: 'Например: Рефактор бэкенда',
        label: 'название диалога',
        maxLength: 72,
        onInput: (v) => { m.title = v; },
        onSubmit: submit,
      },
    ];
    if (showEngine) {
      modalItems.push(
        { id: 'np-eng-lbl', type: 'text', x: 3, y: 6, width: 9, text: 'Движок:', color: PALETTE.muted },
        {
          id: 'np-eng-oc',
          type: 'button',
          x: 12,
          y: 6,
          text: engine === 'openclaw' ? '[● OpenClaw]' : '[OpenClaw]',
          color: engine === 'openclaw' ? PALETTE.positive : PALETTE.muted,
          onActivate: () => { m.engine = 'openclaw'; draw(); },
        },
        {
          id: 'np-eng-agy',
          type: 'button',
          x: 26,
          y: 6,
          text: engine === 'agy' ? '[● ◈ AGY]' : '[◈ AGY]',
          color: engine === 'agy' ? PALETTE.positive : PALETTE.muted,
          onActivate: () => { m.engine = 'agy'; draw(); },
        }
      );
    }
    const btnY = showEngine ? 9 : 7;
    modalItems.push(
      { id: 'np-ok', type: 'button', x: 3, y: btnY, text: isRename ? '[сохранить]' : '[создать]', color: PALETTE.positive, onActivate: submit },
      { id: 'np-cancel', type: 'button', x: 18, y: btnY, text: '[отмена]', color: PALETTE.muted, intent: 'danger', onActivate: () => { state.modal = null; draw(); } }
    );
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: isRename ? 'переименовать диалог' : 'новый диалог',
      onDismiss: () => { state.modal = null; draw(); },
      items: modalItems,
    };
  }

  if (m.kind === 'fork') {
    const w = Math.min(state.cols - 4, 64);
    const h = 12;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const title = (m.title || '').trim();
      const entryId = m.entryId;
      state.modal = null;
      draw();
      await performFork(entryId, title);
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'дивергенция',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'fk-box', type: 'box', x: 0, y: 0, width: w, height: h, title: '⑂ дивергенция — новая ветка диалога', color: PALETTE.positive },
        modalCloseBtn('fk-close', w),
        { id: 'fk-prev', type: 'text', x: 3, y: 2, width: w - 6, text: `Точка: «${fitText(m.excerpt || '', w - 16, true)}»`, color: PALETTE.muted },
        { id: 'fk-lbl', type: 'text', x: 3, y: 4, width: w - 6, text: 'Название новой мировой линии:', color: PALETTE.foreground },
        { id: 'fk-input', type: 'input', x: 3, y: 6, width: w - 6, value: m.title || '', label: 'название ветки', maxLength: 72, onInput: (v) => { m.title = v; }, onSubmit: submit },
        { id: 'fk-ok', type: 'button', x: 3, y: 9, text: '[создать ветку]', color: PALETTE.positive, onActivate: submit },
        { id: 'fk-cancel', type: 'button', x: 22, y: 9, text: '[отмена]', color: PALETTE.muted, intent: 'danger', onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'artifact-md') {
    const w = Math.max(46, Math.min(state.cols - 4, 92));
    const h = Math.max(16, Math.min(state.rows - 4, 38));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const scrollW = Math.max(24, w - 4);
    const scrollH = Math.max(6, h - 6);
    const bodyW = Math.max(18, scrollW - 3);
    const scrollItems = [];
    let contentRows = scrollH;

    if (m.loading) {
      scrollItems.push({ id: 'amd-load', type: 'text', x: 1, y: 1, width: bodyW, text: 'Загрузка документа…', color: PALETTE.muted });
    } else if (m.error) {
      scrollItems.push({ id: 'amd-err', type: 'text', x: 1, y: 1, width: bodyW, text: `Ошибка: ${m.error}`, color: PALETTE.negative, wrap: true, height: 3 });
    } else {
      const blocks = parseMessageBlocks(m.content || '');
      const rendered = renderMarkdownBlocksToItems(blocks, {
        idPrefix: 'amd',
        startY: 0,
        bodyX: 1,
        bodyW,
        railColor: null,
        baseTextColor: PALETTE.foreground,
      });
      scrollItems.push(...rendered.items);
      contentRows = Math.max(scrollH, rendered.endY + 1);
    }

    const modalItems = [
      { id: 'amd-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText(`артефакт · ${m.title || m.name || 'document.md'}`, w - 10, true), color: PALETTE.positive, dividers: [h - 4] },
      modalCloseBtn('amd-close', w),
      {
        id: 'amd-scroll',
        type: 'scroll',
        x: 2,
        y: 2,
        width: scrollW,
        height: scrollH,
        label: 'просмотр артефакта',
        contentRows,
        items: scrollItems,
      },
    ];
    let bx = 3;
    const by = h - 2;
    if (!m.loading && !m.error && m.content) {
      const cpTxt = '[копировать md]';
      modalItems.push({
        id: 'amd-copy',
        type: 'button',
        x: bx,
        y: by,
        text: cpTxt,
        color: PALETTE.positive,
        onActivate: () => {
          navigator.clipboard?.writeText(m.content).catch(() => {});
          showNotice('Markdown скопирован');
        },
      });
      bx += textWidth(cpTxt) + 2;
    }
    if (m.downloadUrl) {
      const dlTxt = '[↓ скачать]';
      modalItems.push({
        id: 'amd-dl',
        type: 'button',
        x: bx,
        y: by,
        text: dlTxt,
        color: PALETTE.muted,
        onActivate: () => downloadMediaFile({ name: m.name || 'artifact.md', downloadUrl: m.downloadUrl, url: m.url }),
      });
      bx += textWidth(dlTxt) + 2;
    }
    modalItems.push({
      id: 'amd-done',
      type: 'button',
      x: bx,
      y: by,
      text: '[закрыть]',
      color: PALETTE.muted,
      onActivate: () => {
        state.modal = null;
        draw();
      },
    });
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: m.title || 'артефакт',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: modalItems,
    };
  }

  if (m.kind === 'ask-question' && Array.isArray(m.questions) && m.questions.length) {
    const w = Math.min(state.cols - 4, 72);
    const innerW = Math.max(24, w - 6);
    const scrollItems = [];
    let sy = 0;

    m.questions.forEach((q, qi) => {
      const sel = m.answers[qi] || (q.multiSelect ? [] : '');
      const otherVal = m.others[qi] || '';
      const qTitle = `${m.questions.length > 1 ? `${qi + 1}. ` : ''}${q.question}${q.multiSelect ? ' (можно несколько)' : ''}`;
      const qLines = wrapWords(qTitle, innerW - 2);
      qLines.forEach((ql, li) => {
        scrollItems.push({
          id: `aq-q-${qi}-${li}`,
          type: 'rich',
          x: 1,
          y: sy++,
          width: innerW - 2,
          runs: [{ text: ql, color: PALETTE.positive, bold: true }],
        });
      });

      (q.options || []).forEach((opt, oi) => {
        const isPicked = q.multiSelect ? Array.isArray(sel) && sel.includes(opt) : sel === opt;
        const prefix = q.multiSelect ? (isPicked ? '[✓] ' : '[ ] ') : isPicked ? '(●) ' : '( ) ';
        const optTxt = fitText(`${prefix}${opt}`, innerW - 3, true);
        scrollItems.push({
          id: `aq-opt-${qi}-${oi}`,
          type: 'button',
          x: 2,
          y: sy++,
          width: innerW - 2,
          fullHitWidth: true,
          text: optTxt,
          color: isPicked ? PALETTE.positive : PALETTE.foreground,
          bg: isPicked ? PALETTE.activeBg : undefined,
          onActivate: () => {
            if (q.multiSelect) {
              const cur = Array.isArray(m.answers[qi]) ? [...m.answers[qi]] : [];
              const idx = cur.indexOf(opt);
              if (idx >= 0) cur.splice(idx, 1);
              else cur.push(opt);
              m.answers[qi] = cur;
            } else {
              m.answers[qi] = opt;
              m.others[qi] = '';
            }
            draw();
          },
        });
      });

      scrollItems.push(
        { id: `aq-ol-${qi}`, type: 'text', x: 2, y: sy, width: 8, text: 'Другое:', color: PALETTE.dim },
        {
          id: `aq-other-${qi}`,
          type: 'input',
          x: 11,
          y: sy,
          width: Math.max(12, innerW - 12),
          value: otherVal,
          placeholder: 'свой вариант…',
          label: `свой ответ на вопрос ${qi + 1}`,
          maxLength: 200,
          onInput: (v) => {
            m.others[qi] = v;
            if (!q.multiSelect && v.trim()) m.answers[qi] = '';
          },
        }
      );
      sy += 2;
    });

    const maxModalH = Math.max(12, state.rows - 4);
    const h = Math.min(maxModalH, Math.max(12, sy + 6));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);

    const submitAnswers = async () => {
      const lines = [];
      m.questions.forEach((q, qi) => {
        const picked = m.answers[qi];
        const custom = (m.others[qi] || '').trim();
        let ans = '';
        if (q.multiSelect) {
          const arr = Array.isArray(picked) ? [...picked] : [];
          if (custom) arr.push(custom);
          ans = arr.join(', ');
        } else {
          ans = custom || (typeof picked === 'string' ? picked : '');
        }
        if (ans) {
          lines.push(m.questions.length > 1 ? `${qi + 1}. ${q.question}: ${ans}` : ans);
        }
      });
      if (!lines.length) {
        showNotice('Выбери хотя бы один вариант или введи свой ответ');
        return;
      }
      state.modal = null;
      state.pendingQuestion = null;
      draw();
      await sendMessage(lines.join('\n'));
    };

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'вопрос от агента',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'aq-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'вопрос от агента', color: PALETTE.positive, dividers: [h - 4] },
        modalCloseBtn('aq-close', w),
        {
          id: 'aq-scroll',
          type: 'scroll',
          x: 2,
          y: 2,
          width: w - 4,
          height: Math.max(4, h - 6),
          label: 'варианты ответа',
          contentRows: Math.max(4, sy),
          items: scrollItems,
        },
        { id: 'aq-send', type: 'button', x: 3, y: h - 2, text: '[отправить ответ]', color: PALETTE.positive, onActivate: submitAnswers },
        { id: 'aq-hide', type: 'button', x: 24, y: h - 2, text: '[свернуть]', color: PALETTE.muted, onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'approval') {
    const w = Math.min(state.cols - 4, 74);
    const cmdLines = wrapWords(m.command || '', w - 8).slice(0, 6);
    const h = 11 + cmdLines.length;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const reply = (dec) => {
      if (dec === 'session') {
        const cur = activeSession();
        if (cur && !cur.autoApprove) {
          patchActiveSession({ autoApprove: true });
        }
      }
      getNative()?.respondApproval(m.id, dec);
      state.modal = null;
      draw();
    };
    const items = [
      { id: 'ap-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'подтверждение команды на пк', color: PALETTE.amber },
      modalCloseBtn('ap-close', w, () => reply('deny')),
      { id: 'ap-dir', type: 'text', x: 3, y: 2, width: w - 6, text: `Папка: ${m.root || 'проект'}`, color: PALETTE.muted, marquee: true },
      { id: 'ap-cbox', type: 'box', x: 3, y: 4, width: w - 6, height: cmdLines.length + 2, color: PALETTE.line, bg: PALETTE.codeBg },
    ];
    cmdLines.forEach((line, i) => {
      items.push({ id: `ap-cl-${i}`, type: 'text', x: 5, y: 5 + i, width: w - 10, text: line, color: PALETTE.codeInk, bg: PALETTE.codeBg });
    });
    const by = h - 3;
    items.push(
      { id: 'ap-once', type: 'button', x: 3, y: by, text: '[разрешить 1 раз]', color: PALETTE.positive, onActivate: () => reply('once') },
      { id: 'ap-sess', type: 'button', x: 23, y: by, text: '[на всю сессию]', color: PALETTE.positive, onActivate: () => reply('session') },
      { id: 'ap-deny', type: 'button', x: 42, y: by, text: '[отклонить]', color: PALETTE.muted, intent: 'danger', onActivate: () => reply('deny') }
    );
    return { id: 'modal-overlay', type: 'overlay', x, y, width: w, height: h, label: 'подтверждение команды', onDismiss: () => reply('deny'), items };
  }

  if (m.kind === 'limits') {
    const w = Math.max(46, Math.min(state.cols - 4, 72));
    const h = Math.max(14, Math.min(state.rows - 4, 24));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const scrollW = Math.max(24, w - 4);
    const scrollH = Math.max(6, h - 3);
    const bodyW = Math.max(20, scrollW - 3);
    const lim = state.limits;
    const d = lim.data;
    const sItems = [];
    let sy = 0;

    const pushRich = (id, runs) => {
      sItems.push({ id, type: 'rich', x: 1, y: sy++, width: bodyW, runs });
    };
    const pushText = (id, text, color = PALETTE.foreground) => {
      sItems.push({ id, type: 'text', x: 1, y: sy++, width: bodyW, text: fitText(text, bodyW, true), color });
    };
    const pushQuotaRow = (id, title, remPct, resetAt) => {
      const col = quotaColor(remPct);
      const lbl = fitText(title, 12, true).padEnd(12, ' ');
      const bar = quotaBar(remPct, 14);
      const pctStr = `${String(remPct).padStart(3, ' ')}%`;
      const rst = formatResetInfo(resetAt);
      const runs = [
        { text: '  ' + lbl + ' ', color: PALETTE.muted },
        { text: bar, color: col },
        { text: ` ${pctStr}`, color: col, bold: true },
      ];
      if (rst && 2 + 13 + 14 + 5 + 2 + textWidth(rst) <= bodyW) {
        runs.push({ text: '  ' + rst, color: PALETTE.dim });
      }
      pushRich(id, runs);
      if (rst && 2 + 13 + 14 + 5 + 2 + textWidth(rst) > bodyW) {
        pushText(`${id}-rst`, '    ' + rst, PALETTE.dim);
      }
    };

    if (lim.loading && !d) {
      pushText('lm-load', 'Загрузка лимитов Codex, AGY и статистики…', PALETTE.muted);
    } else if (lim.error && !d) {
      pushText('lm-err', `Ошибка: ${lim.error}`, PALETTE.negative);
    } else if (d) {
      // 1. Codex / OpenAI
      const codexProv = d.codex?.providers?.[0];
      const planSuffix = codexProv?.plan ? ` (${codexProv.plan})` : '';
      pushRich('lm-h-codex', [{ text: `CODEX${planSuffix}`, color: PALETTE.positive, bold: true }]);
      if (d.codex?.ok && codexProv?.windows?.length) {
        codexProv.windows.forEach((win, wi) => {
          pushQuotaRow(`lm-cx-${wi}`, localizeWindowLabel(win.label), win.remainingPercent, win.resetAt);
        });
      } else {
        pushText('lm-cx-err', '  ' + (d.codex?.error || 'Нет данных о лимитах Codex'), PALETTE.dim);
      }
      sy++;

      // 2. AGY (Antigravity)
      if (d.agy?.enabled) {
        pushRich('lm-h-agy', [{ text: 'AGY (Antigravity)', color: PALETTE.positive, bold: true }]);
        if (d.agy.ok && d.agy.items?.length) {
          const byGroup = new Map();
          for (const it of d.agy.items) {
            if (!byGroup.has(it.group)) byGroup.set(it.group, []);
            byGroup.get(it.group).push(it);
          }
          let gi = 0;
          for (const [grp, list] of byGroup) {
            pushText(`lm-ag-g-${gi}`, `  ${grp}:`, PALETTE.foreground);
            list.forEach((it, ii) => {
              pushQuotaRow(`lm-ag-${gi}-${ii}`, localizeWindowLabel(it.label), it.remainingPercent, it.resetAt);
            });
            gi++;
          }
        } else {
          pushText('lm-ag-err', '  ' + (d.agy.error || 'Не удалось получить лимиты AGY'), PALETTE.dim);
        }
        sy++;
      }

      // 3. Personal usage (last 7 days)
      const p = d.personal || {};
      pushRich('lm-h-me', [{ text: `ЛИЧНЫЙ РАСХОД (7 ДНЕЙ) · ${state.me?.username || state.me?.owner || ''}`, color: PALETTE.positive, bold: true }]);
      pushRich('lm-me-tok', [
        { text: '  Токены Codex: ', color: PALETTE.muted },
        { text: formatTokensShort(p.totalTokens), color: PALETTE.green, bold: true },
        { text: ` (вх ${formatTokensShort(p.inputTokens)} / исх ${formatTokensShort(p.outputTokens)})`, color: PALETTE.dim },
      ]);
      const agyPart = d.agy?.enabled
        ? ` · AGY: ${p.agySessionsCount || 0} чат. / ${p.agyMessagesCount || 0} сообщ.`
        : '';
      pushRich('lm-me-cnt', [
        { text: '  Диалоги: ', color: PALETTE.muted },
        { text: `${p.sessionsCount || 0} чат. / ${p.messagesCount || 0} сообщ.`, color: PALETTE.foreground },
        ...(agyPart ? [{ text: agyPart, color: PALETTE.dim }] : []),
      ]);
      pushRich('lm-me-disk', [
        { text: '  Хранилище: ', color: PALETTE.muted },
        { text: `${formatBytes(p.storageUsedBytes || 0)} / ${formatBytes(p.storageQuotaBytes || 0)}`, color: PALETTE.foreground },
        { text: `  ·  Активность: ${formatDateTimeFull(p.lastActiveAt)}`, color: PALETTE.dim },
      ]);
      if (d.updatedAt) {
        sy++;
        pushText('lm-upd', `Обновлено: ${formatDateTimeFull(d.updatedAt)}`, PALETTE.dim);
      }
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'лимиты и расход',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'lm-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'лимиты и расход', color: PALETTE.positive },
        {
          id: 'lm-ref',
          type: 'button',
          x: Math.max(2, w - 9),
          y: 0,
          text: '[↻]',
          disabled: Boolean(lim.loading),
          color: lim.loading ? PALETTE.dim : PALETTE.muted,
          bg: PALETTE.overlayBg,
          label: 'обновить лимиты',
          onActivate: () => loadLimits(true),
        },
        modalCloseBtn('lm-close', w),
        {
          id: 'lm-scroll',
          type: 'scroll',
          x: 2,
          y: 2,
          width: scrollW,
          height: scrollH,
          label: 'лимиты и личный расход',
          contentRows: Math.max(scrollH, sy + 1),
          items: sItems,
        },
      ],
    };
  }

  if (m.kind === 'workspace') {
    const s = activeSession();
    const tab = m.tab || 'pc';
    const ws = s?.workspace || { mode: 'none' };
    const devFullName = getDeviceDisplayName();
    const devTabName = fitText(devFullName, 20, true);
    const activeSet = new Set((state.me?.activeDevices || []).map((d) => d.label));
    const pairedList = Array.isArray(state.me?.pairedDevices) ? state.me.pairedDevices : [];
    const hasMultiDevices = pairedList.length > 1;
    const w = Math.min(state.cols - 4, 74);
    const h = tab === 'vm' ? Math.min(state.rows - 4, 19) : tab === 'pc' ? (hasMultiDevices ? 14 : 12) : 10;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);

    const currentFullPath =
      ws.mode === 'pc'
        ? ws.localPath || ws.name || 'не задан'
        : ws.mode === 'vm'
          ? ws.absPath || ws.relPath || ws.name || 'не задан'
          : 'не задана';

    const noneLbl = tab === 'none' ? '[● без среды]' : '[без среды]';
    const pcLbl = tab === 'pc' ? `[● ${devTabName}]` : `[${devTabName}]`;
    const vmLbl = tab === 'vm' ? '[● сервер Амадеус]' : '[сервер Амадеус]';
    const xNone = 3;
    const xPc = xNone + textWidth(noneLbl) + 2;
    const xVm = xPc + textWidth(pcLbl) + 2;

    const items = [
      { id: 'ws-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'среда работы и исполнения', color: PALETTE.positive, dividers: [3] },
      modalCloseBtn('ws-close', w),
      { id: 'ws-tab-none', type: 'button', x: xNone, y: 2, text: noneLbl, color: tab === 'none' ? PALETTE.positive : PALETTE.muted, onActivate: () => { m.tab = 'none'; draw(); } },
      { id: 'ws-tab-pc', type: 'button', x: xPc, y: 2, text: pcLbl, color: tab === 'pc' ? PALETTE.positive : PALETTE.muted, onActivate: () => { m.tab = 'pc'; draw(); } },
      { id: 'ws-tab-vm', type: 'button', x: xVm, y: 2, text: vmLbl, color: tab === 'vm' ? PALETTE.positive : PALETTE.muted, onActivate: () => { m.tab = 'vm'; loadVmDirs(state.vmBrowse.rootId, state.vmBrowse.relPath); draw(); } },
    ];

    if (tab === 'none') {
      items.push(
        { id: 'wsn-cur', type: 'text', x: 3, y: 5, width: w - 6, text: `Текущий путь: ${currentFullPath}`, marquee: true, color: PALETTE.muted },
        { id: 'wsn-apply', type: 'button', x: 3, y: 7, text: '[отключить среду]', color: PALETTE.positive, onActivate: () => bindWorkspace({ mode: 'none' }) }
      );
    } else if (tab === 'pc') {
      const native = getNative();
      const devOnline = Boolean(state.pcMount?.connected || state.me?.folder?.connected || activeSet.has(devFullName));
      items.push(
        {
          id: 'wsp-dev',
          type: 'rich',
          x: 3,
          y: 5,
          width: w - 6,
          runs: [
            { text: 'Устройство: ', color: PALETTE.muted },
            { text: fitText(devFullName, Math.max(10, w - 28), true), color: PALETTE.foreground, bold: true },
            { text: devOnline ? '  ● онлайн' : '  ○ офлайн', color: devOnline ? PALETTE.green : PALETTE.dim },
          ],
        },
        { id: 'wsp-cur', type: 'text', x: 3, y: 6, width: w - 6, text: `Текущий путь: ${currentFullPath}`, marquee: true, color: ws.mode === 'pc' ? PALETTE.green : PALETTE.muted }
      );
      if (hasMultiDevices) {
        const listStr = pairedList
          .map((d) => `${d.label}${activeSet.has(d.label) ? ' (онлайн)' : ''}`)
          .join(', ');
        items.push({
          id: 'wsp-devs',
          type: 'text',
          x: 3,
          y: 8,
          width: w - 6,
          text: `Устройства: ${listStr}`,
          marquee: true,
          color: PALETTE.dim,
        });
      }
      const btnY = hasMultiDevices ? 10 : 8;
      if (native) {
        const pickTxt = fitText(
          ws.mode === 'pc' ? `[изменить папку на ${devTabName}]` : `[выбрать папку на ${devTabName}]`,
          w - 6,
          true
        );
        items.push({
          id: 'wsp-pick',
          type: 'button',
          x: 3,
          y: btnY,
          text: pickTxt,
          color: PALETTE.positive,
          onActivate: async () => {
            try {
              const st = await native.pickFolder();
              if (st) updatePcStatus(st);
              if (st?.localPath) await bindWorkspace({ mode: 'pc', localPath: st.localPath, name: st.name });
            } catch (err) {
              showNotice('Ошибка выбора папки: ' + err.message);
            }
          },
        });
      } else {
        items.push({
          id: 'wsp-webhint',
          type: 'text',
          x: 3,
          y: btnY,
          width: w - 6,
          wrap: true,
          height: 2,
          text: `Локальная папка на устройстве «${devFullName}» выбирается в десктоп-приложении Amadeus.`,
          color: PALETTE.amber,
        });
      }
    } else if (tab === 'vm') {
      const vb = state.vmBrowse;
      items.push({ id: 'vm-cur', type: 'text', x: 3, y: 4, width: w - 6, text: `Текущий путь: ${currentFullPath}`, marquee: true, color: ws.mode === 'vm' ? PALETTE.green : PALETTE.muted });
      if ((vb.roots || []).length > 1) {
        let rx = 3;
        (vb.roots || []).forEach((r) => {
          const activeRoot = r.id === vb.rootId;
          const cleanLabel = r.id === 'repos' ? 'проекты' : 'личная';
          const lbl = activeRoot ? `[● ${cleanLabel}]` : `[${cleanLabel}]`;
          items.push({ id: `vmr-${r.id}`, type: 'button', x: rx, y: 6, text: lbl, color: activeRoot ? PALETTE.positive : PALETTE.foreground, onActivate: () => loadVmDirs(r.id, '.') });
          rx += textWidth(lbl) + 2;
        });
      } else {
        items.push({ id: 'vmr-only', type: 'text', x: 3, y: 6, width: Math.max(10, w - 33), text: 'личная папка', color: PALETTE.positive });
      }
      if (vb.relPath && vb.relPath !== '.') {
        items.push({
          id: 'vm-up',
          type: 'button',
          x: w - 28,
          y: 6,
          text: '[↑ вверх]',
          onActivate: () => {
            const parts = vb.relPath.split('/').filter(Boolean);
            parts.pop();
            loadVmDirs(vb.rootId, parts.length ? parts.join('/') : '.');
          },
        });
      }
      items.push(
        { id: 'vm-select-here', type: 'button', x: w - 17, y: 6, text: '[✓ выбрать эту]', onActivate: () => bindWorkspace({ mode: 'vm', rootId: vb.rootId, relPath: vb.relPath }) },
        { id: 'vm-path', type: 'text', x: 3, y: 7, width: w - 6, text: `Обзор: ${vb.relPath === '.' ? '/' : '/' + vb.relPath}`, marquee: true, color: PALETTE.dim }
      );

      const listH = Math.max(4, h - 12);
      const dirItems = [];
      if (vb.loading) {
        dirItems.push({ id: 'vmload', type: 'text', x: 1, y: 0, width: w - 8, text: 'загрузка…', color: PALETTE.muted });
      } else if (vb.error) {
        dirItems.push({ id: 'vmerr', type: 'text', x: 1, y: 0, width: w - 8, text: vb.error, color: PALETTE.negative });
      } else if (!vb.dirs.length) {
        dirItems.push({ id: 'vmempty', type: 'text', x: 1, y: 0, width: w - 8, text: 'подпапок нет', color: PALETTE.dim });
      } else {
        vb.dirs.forEach((d, di) => {
          const nextRel = vb.relPath === '.' ? d.name : `${vb.relPath}/${d.name}`;
          dirItems.push(
            { id: `vmd-${di}`, type: 'button', x: 1, y: di, width: w - 22, text: `[▸ ${d.name}/]`, onActivate: () => loadVmDirs(vb.rootId, nextRel) },
            { id: `vmpick-${di}`, type: 'button', x: w - 19, y: di, text: '[✓ выбрать]', color: PALETTE.green, onActivate: () => bindWorkspace({ mode: 'vm', rootId: vb.rootId, relPath: nextRel }) }
          );
        });
      }

      items.push({ id: 'vm-dir-scroll', type: 'scroll', x: 3, y: 9, width: w - 6, height: listH, label: 'папки на сервере', items: dirItems });
      const mkY = h - 2;
      const doMkdir = async () => {
        const name = (vb.newDirName || '').trim();
        if (!name) return;
        try {
          await api('/app/api/vm/mkdir', { method: 'POST', body: JSON.stringify({ rootId: vb.rootId, parentRel: vb.relPath, name }) });
          vb.newDirName = '';
          await loadVmDirs(vb.rootId, vb.relPath);
          showNotice(`Папка «${name}» создана`);
        } catch (err) {
          showNotice(err.message);
        }
      };
      items.push(
        { id: 'vm-mkdir-in', type: 'input', x: 3, y: mkY, width: Math.max(14, w - 24), value: vb.newDirName || '', placeholder: 'Новая папка…', label: 'имя новой папки на вм', onInput: (v) => { vb.newDirName = v; }, onSubmit: doMkdir },
        { id: 'vm-mkdir-btn', type: 'button', x: w - 18, y: mkY, text: '[+ создать]', onActivate: doMkdir }
      );
    }

    return { id: 'modal-overlay', type: 'overlay', x, y, width: w, height: h, label: 'настройка среды', onDismiss: () => { state.modal = null; draw(); }, items };
  }

  return null;
}

function buildArtifactsPaneItems(rightX, panelTop, rightW, panelH) {
  const items = [];
  const tab = state.artifactsTab || 'media';
  const isStorage = tab === 'storage';
  const dividers = isStorage ? [2, 4] : [2];

  items.push({
    id: 'box-artifacts',
    type: 'box',
    x: rightX,
    y: panelTop,
    width: rightW,
    height: panelH,
    color: PALETTE.line,
    dividers,
  });

  // Single header row: title + all 3 tabs + quota + refresh
  const yHdr = panelTop + 1;
  const innerX = rightX + 2;
  const innerMax = rightX + rightW - 2;
  const titleTxt = rightW >= 62 ? 'артефакты' : 'арт.';
  items.push({ id: 'art-title', type: 'text', x: innerX, y: yHdr, width: textWidth(titleTxt), text: titleTxt, color: PALETTE.positive });

  let tx = innerX + textWidth(titleTxt) + 2;
  const tabsDef = [
    { id: 'media', label: 'медиа' },
    { id: 'files', label: 'упомянутые файлы' },
    { id: 'storage', label: 'хранилище' },
  ];
  for (const t of tabsDef) {
    const active = tab === t.id;
    const lbl = active ? `[● ${t.label}]` : `[${t.label}]`;
    const w = textWidth(lbl);
    if (tx + w < innerMax - 4) {
      items.push({
        id: `art-tab-${t.id}`,
        type: 'button',
        x: tx,
        y: yHdr,
        text: lbl,
        color: active ? PALETTE.positive : PALETTE.muted,
        onActivate: () => openArtifactsView(t.id),
      });
      tx += w + 1;
    }
  }

  const refTxt = '[↻]';
  const refX = innerMax - textWidth(refTxt);
  items.push({
    id: 'art-refresh',
    type: 'button',
    x: refX,
    y: yHdr,
    text: refTxt,
    color: PALETTE.muted,
    label: 'обновить',
    onActivate: () => (isStorage ? loadStorageDir(state.storage.currentRel || '.') : loadArtifacts()),
  });

  const u = state.artifactsUsage || { usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 };
  const quotaTxt = `${formatBytes(u.usedBytes)} / ${formatBytes(u.quotaBytes)}`;
  const qW = textWidth(quotaTxt);
  if (refX - qW - 2 > tx) {
    items.push({
      id: 'art-quota',
      type: 'text',
      x: refX - qW - 2,
      y: yHdr,
      width: qW,
      text: quotaTxt,
      color: u.usedBytes / Math.max(1, u.quotaBytes) > 0.85 ? PALETTE.amber : PALETTE.muted,
    });
  }

  const scrollX = rightX + 1;
  const scrollW = Math.max(20, rightW - 1);
  const innerW = scrollW - 1;

  if (tab === 'media') {
    const scrollY = panelTop + 3;
    const scrollH = Math.max(4, panelH - 4);
    const mediaList = state.artifacts.filter((a) => a.kind === 'image' || a.kind === 'video');
    const scrollItems = [];
    let contentRows = scrollH;

    if (state.artifactsLoading && !mediaList.length) {
      scrollItems.push({ id: 'art-m-load', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'Загрузка медиа…', color: PALETTE.muted });
    } else if (!mediaList.length) {
      scrollItems.push({
        id: 'art-m-empty',
        type: 'text',
        x: 2,
        y: 1,
        width: innerW - 4,
        text: 'Пока нет изображений и видео. Прикрепи файл в чат или попроси Курису создать картинку.',
        wrap: true,
        height: 2,
        color: PALETTE.dim,
      });
    } else {
      const m = getCellMetrics();
      const tileH = 10; // ~160px tall at 14pt
      const tileW = Math.max(16, Math.min(24, Math.round((tileH * m.cellHeight) / Math.max(1, m.cellWidth))));
      const gapX = 1;
      const gapY = 1;
      const perRow = Math.max(1, Math.floor((innerW - 2 + gapX) / (tileW + gapX)));

      mediaList.forEach((art, idx) => {
        const colIdx = idx % perRow;
        const rowIdx = Math.floor(idx / perRow);
        const bx = 1 + colIdx * (tileW + gapX);
        const by = 1 + rowIdx * (tileH + gapY);
        const isCloud = art.source === 'cloud';
        const tag = isCloud ? 'облако' : 'пк';
        const prefix = art.kind === 'video' ? '▶ ' : '';
        const capW = Math.max(6, tileW - 2);
        const capTxt = fitText(prefix + (art.name || 'медиа'), capW, true);

        scrollItems.push({
          id: `tile-box-${idx}`,
          type: 'box',
          x: bx,
          y: by,
          width: tileW,
          height: tileH,
          color: PALETTE.line,
          bg: PALETTE.cardBg,
        });

        const previewH = Math.max(3, tileH - 4);
        if (isCloud && art.url) {
          scrollItems.push({
            id: `tile-med-${idx}`,
            type: art.kind === 'video' ? 'video' : 'image',
            x: bx + 1,
            y: by + 1,
            width: tileW - 2,
            height: previewH,
            src: art.url,
            fit: 'cover',
            muted: true,
            controls: false,
            label: art.name || 'медиа',
            bg: PALETTE.background,
            onActivate: () => {
              state.modal = { kind: 'artifact-detail', artifact: art };
              draw();
            },
          });
        } else {
          scrollItems.push({
            id: `tile-loc-${idx}`,
            type: 'button',
            x: bx + 1,
            y: by + Math.floor(previewH / 2) + 1,
            width: tileW - 2,
            text: fitText('[📂 файл на пк]', tileW - 2, true),
            color: PALETTE.muted,
            onActivate: () => {
              state.modal = { kind: 'artifact-detail', artifact: art };
              draw();
            },
          });
        }

        scrollItems.push(
          {
            id: `tile-cap-${idx}`,
            type: 'button',
            x: bx + 1,
            y: by + tileH - 3,
            width: capW,
            fullHitWidth: true,
            text: capTxt,
            color: PALETTE.positive,
            bg: PALETTE.cardBg,
            onActivate: () => {
              state.modal = { kind: 'artifact-detail', artifact: art };
              draw();
            },
          },
          {
            id: `tile-sub-${idx}`,
            type: 'text',
            x: bx + 1,
            y: by + tileH - 2,
            width: capW,
            text: fitText(`${tag}${art.size ? ' · ' + formatBytes(art.size) : ''}`, capW, true),
            color: PALETTE.dim,
            bg: PALETTE.cardBg,
          }
        );
      });

      const totalRows = Math.ceil(mediaList.length / perRow);
      contentRows = Math.max(scrollH, 1 + totalRows * (tileH + gapY) + 1);
    }

    items.push({
      id: 'scroll-artifacts',
      type: 'scroll',
      x: scrollX,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'галерея медиа',
      contentRows,
      items: scrollItems,
    });
    return items;
  }

  if (tab === 'files') {
    const scrollY = panelTop + 3;
    const scrollH = Math.max(4, panelH - 4);
    const fileList = state.artifacts.filter((a) => a.kind !== 'image' && a.kind !== 'video');
    const scrollItems = [];
    let y = 1;

    if (state.artifactsLoading && !fileList.length) {
      scrollItems.push({ id: 'art-f-load', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'Загрузка файлов…', color: PALETTE.muted });
    } else if (!fileList.length) {
      scrollItems.push({
        id: 'art-f-empty',
        type: 'text',
        x: 2,
        y: 1,
        width: innerW - 4,
        text: 'Других файлов пока нет.',
        color: PALETTE.dim,
      });
    } else {
      fileList.forEach((art, idx) => {
        const isCloud = art.source === 'cloud';
        const tag = isCloud ? '[облако]' : '[пк]';
        const sz = art.size ? formatBytes(art.size) : '';
        const dt = art.createdAt ? formatShortTime(art.createdAt) : '';
        const rightMeta = [tag, sz, dt].filter(Boolean).join(' ');
        const metaW = textWidth(rightMeta);
        const nameW = Math.max(12, innerW - metaW - 5);
        const icon = art.kind === 'audio' ? '♪ ' : '📄 ';

        scrollItems.push(
          {
            id: `af-btn-${idx}`,
            type: 'button',
            x: 2,
            y,
            width: nameW,
            fullHitWidth: true,
            text: `[${fitText(icon + (art.name || 'файл'), nameW - 2, true)}]`,
            color: PALETTE.positive,
            onActivate: () => {
              state.modal = { kind: 'artifact-detail', artifact: art };
              draw();
            },
          },
          {
            id: `af-meta-${idx}`,
            type: 'text',
            x: Math.max(2 + nameW + 1, innerW - metaW - 1),
            y,
            width: metaW,
            text: rightMeta,
            color: PALETTE.muted,
          }
        );
        const dlgTitle = art.sessionTitle || (state.sessions.find((s) => s.key === art.sessionKey)?.title) || '';
        if (dlgTitle) {
          scrollItems.push({
            id: `af-dlg-${idx}`,
            type: 'text',
            x: 4,
            y: y + 1,
            width: Math.max(10, innerW - 6),
            text: `диалог: ${fitText(dlgTitle, Math.max(10, innerW - 16), true)}`,
            color: PALETTE.dim,
          });
          y += 3;
        } else {
          y += 2;
        }
      });
    }

    items.push({
      id: 'scroll-artifacts',
      type: 'scroll',
      x: scrollX,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'список файлов',
      contentRows: Math.max(scrollH, y + 1),
      items: scrollItems,
    });
    return items;
  }

  // Tab 3: Storage Explorer ('storage')
  const st = state.storage;
  const yBar = panelTop + 3;
  const upBtn = st.parentRel !== null ? '[↑ вверх]' : '';
  const mkBtn = '[+ папка]';
  const ulBtn = '[↑ загрузить]';
  let rx = innerMax;

  rx -= textWidth(ulBtn);
  items.push({
    id: 'st-exp-upfile',
    type: 'button',
    x: rx,
    y: yBar,
    text: ulBtn,
    color: PALETTE.positive,
    label: 'загрузить файл в эту папку',
    onActivate: () => openFilePicker('storage'),
  });
  rx -= 1 + textWidth(mkBtn);
  items.push({
    id: 'st-exp-mkdir',
    type: 'button',
    x: rx,
    y: yBar,
    text: mkBtn,
    color: PALETTE.muted,
    onActivate: () => {
      state.modal = { kind: 'storage-mkdir', name: '' };
      draw();
      setTimeout(() => frame.focus('smk-in'), 0);
    },
  });
  if (upBtn) {
    rx -= 1 + textWidth(upBtn);
    items.push({
      id: 'st-exp-up',
      type: 'button',
      x: rx,
      y: yBar,
      text: upBtn,
      color: PALETTE.muted,
      onActivate: () => loadStorageDir(st.parentRel || '.', ''),
    });
  }
  const pathStr = `📂 /${st.currentRel === '.' ? '' : st.currentRel}`;
  items.push({
    id: 'st-exp-path',
    type: 'text',
    x: innerX,
    y: yBar,
    width: Math.max(8, rx - innerX - 2),
    text: pathStr,
    color: PALETTE.foreground,
    marquee: true,
  });

  const scrollY = panelTop + 5;
  const scrollH = Math.max(4, panelH - 6);
  const scrollItems = [];
  let y = 1;

  if (st.loading && !st.dirs.length && !st.files.length) {
    scrollItems.push({ id: 'se-load', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'Чтение хранилища…', color: PALETTE.muted });
  } else if (st.error) {
    scrollItems.push({ id: 'se-err', type: 'text', x: 2, y: 1, width: innerW - 4, text: st.error, color: PALETTE.negative });
  } else if (!st.dirs.length && !st.files.length) {
    scrollItems.push({ id: 'se-empty', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'Папка пуста. Перетащи сюда файлы или нажми (↑ загрузить).', color: PALETTE.dim });
  } else {
    st.dirs.forEach((d, idx) => {
      const delW = 3;
      const szTxt = `${formatBytes(d.size)} · ${d.fileCount} ф.`;
      const szW = textWidth(szTxt);
      const nameW = Math.max(10, innerW - szW - delW - 6);
      scrollItems.push(
        {
          id: `sed-${idx}`,
          type: 'button',
          x: 2,
          y,
          width: nameW,
          fullHitWidth: true,
          text: `[▸ ${fitText(d.name + '/', nameW - 4, true)}]`,
          color: PALETTE.positive,
          onActivate: () => loadStorageDir(d.relPath, ''),
        },
        {
          id: `sedsz-${idx}`,
          type: 'text',
          x: innerW - szW - delW - 3,
          y,
          width: szW,
          text: szTxt,
          color: PALETTE.muted,
        },
        {
          id: `sedel-${idx}`,
          type: 'button',
          x: innerW - delW - 1,
          y,
          text: '[X]',
          color: PALETTE.muted,
          intent: 'danger',
          label: `удалить папку ${d.name}`,
          onActivate: () => {
            state.modal = { kind: 'confirm-delete-storage', relPath: d.relPath, label: d.name + '/', isDir: true };
            draw();
          },
        }
      );
      y++;
    });

    if (st.dirs.length && st.files.length) y++;

    st.files.forEach((f, idx) => {
      const hl = st.highlightRel && st.highlightRel === f.relPath;
      const bg = hl ? PALETTE.activeBg : undefined;
      const dlW = 3;
      const delW = 3;
      const szTxt = formatBytes(f.size);
      const szW = textWidth(szTxt);
      const nameW = Math.max(10, innerW - szW - dlW - delW - 7);
      const icon = f.kind === 'image' ? '🖼 ' : f.kind === 'video' ? '▶ ' : f.kind === 'audio' ? '♪ ' : '📄 ';
      scrollItems.push(
        {
          id: `sef-${idx}`,
          type: 'button',
          x: 2,
          y,
          width: nameW,
          fullHitWidth: true,
          text: fitText(icon + f.name, nameW, true),
          color: hl ? PALETTE.positive : PALETTE.foreground,
          bg,
          onActivate: () => {
            const art = state.artifacts.find((a) => a.source === 'cloud' && a.relPath === f.relPath) || {
              id: f.token || f.relPath,
              source: 'cloud',
              inStorage: true,
              name: f.name,
              kind: f.kind,
              mime: f.mime,
              size: f.size,
              relPath: f.relPath,
              dirRel: f.dirRel,
              url: f.url,
              downloadUrl: f.downloadUrl,
              createdAt: f.mtime,
            };
            state.modal = { kind: 'artifact-detail', artifact: art };
            draw();
          },
        },
        {
          id: `sefsz-${idx}`,
          type: 'text',
          x: innerW - szW - dlW - delW - 4,
          y,
          width: szW,
          text: szTxt,
          color: PALETTE.muted,
          bg,
        },
        {
          id: `sefdl-${idx}`,
          type: 'button',
          x: innerW - dlW - delW - 2,
          y,
          text: '[↓]',
          color: PALETTE.muted,
          label: `скачать ${f.name}`,
          bg,
          onActivate: () => downloadMediaFile(f),
        },
        {
          id: `sefdel-${idx}`,
          type: 'button',
          x: innerW - delW - 1,
          y,
          text: '[X]',
          color: PALETTE.muted,
          intent: 'danger',
          label: `удалить ${f.name}`,
          bg,
          onActivate: () => {
            state.modal = { kind: 'confirm-delete-storage', relPath: f.relPath, label: f.name, isDir: false };
            draw();
          },
        }
      );
      y++;
    });
  }

  items.push({
    id: 'scroll-artifacts',
    type: 'scroll',
    x: scrollX,
    y: scrollY,
    width: scrollW,
    height: scrollH,
    label: 'файлы хранилища',
    contentRows: Math.max(scrollH, y + 1),
    items: scrollItems,
  });
  return items;
}

function buildMainItems() {
  const cols = state.cols;
  const rows = state.rows;
  const panelTop = 1;
  const statusY = rows - 1;
  const panelBottom = statusY - 1;
  const panelH = Math.max(10, panelBottom - panelTop + 1);

  const collapsed = Boolean(state.sidebarCollapsed);
  const sidebarW = collapsed ? 0 : clampSidebar(state.sidebarCols);
  const splitterX = sidebarW;
  const rightX = collapsed ? 1 : splitterX + 1;
  const rightW = Math.max(30, cols - rightX);

  // Dynamic expandable composer (4 -> up to 8 rows based on wrapped lines, then scrolls)
  const isStreamingNow = Boolean(state.streamingRunId);
  const attachBtnText = '[прикрепить]';
  const sendBtnText = isStreamingNow ? '[стоп]' : '[отправить]';
  const sendNowBtnText = '[отправить сейчас]';
  const sendLaterBtnText = '[отправить после]';
  const attachBtnW = textWidth(attachBtnText);
  const sendBtnW = textWidth(sendBtnText);
  const sendNowBtnW = textWidth(sendNowBtnText);
  const sendLaterBtnW = textWidth(sendLaterBtnText);
  const rightBtnsW = isStreamingNow
    ? Math.max(attachBtnW, sendBtnW, sendNowBtnW, sendLaterBtnW)
    : Math.max(attachBtnW, sendBtnW);
  const inputW = Math.max(12, rightW - rightBtnsW - 6);
  const wrappedLines = state.composerText ? wrapWords(state.composerText, inputW).length : 1;
  const composerRows = Math.min(8, Math.max(4, wrappedLines));
  const hasAtts = state.pendingAttachments.length > 0;
  const attachRows = hasAtts ? 2 : 0;
  const composerBoxH = composerRows + attachRows + 2;
  const composerBoxY = panelBottom - composerBoxH + 1;
  const chatBoxH = Math.max(8, composerBoxY - panelTop);

  const items = [...buildTitlebarItems()];

  if (collapsed) {
    // 1-char vertical strip of '>' that expands the left sidebar back when clicked
    items.push({
      id: 'btn-expand-sidebar',
      type: 'button',
      x: 0,
      y: panelTop,
      width: 1,
      height: panelH,
      wrap: true,
      fullHitWidth: true,
      text: Array(panelH).fill('>').join('\n'),
      color: PALETTE.dim,
      label: 'развернуть панель диалогов',
      onActivate: () => setSidebarCollapsed(false),
    });
  } else {
    // 1. Left Rounded Panel (Sidebar)
    items.push({
      id: 'box-sidebar',
      type: 'box',
      x: 0,
      y: panelTop,
      width: sidebarW,
      height: panelH,
      color: PALETTE.line,
      dividers: [2, panelH - 7, panelH - 5, panelH - 3],
    });

    // Refresh button: "обновить" when space allows, compact "↻" when sidebar is narrow
    const refTxt = sidebarW >= 30 ? '[обновить]' : '[↻]';
    const refW = textWidth(refTxt);
    const artActive = state.rightView === 'artifacts';
    items.push(
      {
        id: 'btn-new-proj',
        type: 'button',
        x: 2,
        y: panelTop + 1,
        text: '[новый диалог]',
        color: PALETTE.positive,
        onActivate: () => {
          state.modal = { kind: 'new-project', title: '' };
          draw();
          setTimeout(() => frame.focus('np-input'), 0);
        },
      },
      {
        id: 'btn-refresh',
        type: 'button',
        x: Math.max(17, sidebarW - refW - 2),
        y: panelTop + 1,
        text: refTxt,
        color: PALETTE.muted,
        label: 'обновить список чатов',
        onActivate: async () => {
          await refreshSessions();
          if (state.rightView === 'artifacts') {
            if (state.artifactsTab === 'storage') await loadStorageDir(state.storage.currentRel || '.');
            else await loadArtifacts();
          } else if (state.activeKey) {
            await refreshActiveHistory(true);
          }
          showNotice('Обновлено');
        },
      }
    );

    // Integrate scrollbar into right border of box-sidebar (x=1, width=sidebarW-1 -> rail on col sidebarW-1)
    const sessScrollW = Math.max(10, sidebarW - 1);
    const sessH = Math.max(3, panelH - 10);
    const sessBuilt = buildSessionItems(sessScrollW - 1);
    const selfActive = isSelfChatActive();
    const limitsOpen = state.modal?.kind === 'limits';
    items.push(
      {
        id: 'scroll-sessions',
        type: 'scroll',
        x: 1,
        y: panelTop + 3,
        width: sessScrollW,
        height: sessH,
        label: 'список диалогов',
        contentRows: sessBuilt.contentRows,
        items: sessBuilt.items,
      },
      {
        id: 'btn-selfchat',
        type: 'button',
        x: 2,
        y: panelTop + panelH - 6,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        text: selfActive ? '[● самочат]' : '[самочат]',
        color: selfActive ? PALETTE.positive : PALETTE.muted,
        bg: selfActive ? PALETTE.activeBg : undefined,
        onActivate: () => openSelfChat(),
      },
      {
        id: 'btn-limits',
        type: 'button',
        x: 2,
        y: panelTop + panelH - 4,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        text: limitsOpen ? '[● лимиты]' : '[лимиты]',
        color: limitsOpen ? PALETTE.positive : PALETTE.muted,
        bg: limitsOpen ? PALETTE.activeBg : undefined,
        onActivate: () => openLimitsModal(),
      },
      {
        id: 'btn-artifacts',
        type: 'button',
        x: 2,
        y: panelTop + panelH - 2,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        text: artActive ? '[● артефакты]' : '[артефакты]',
        color: artActive ? PALETTE.positive : PALETTE.muted,
        bg: artActive ? PALETTE.activeBg : undefined,
        onActivate: () => openArtifactsView(),
      }
    );

    // 2. Draggable Vertical Splitter (squeezing below 15 cols collapses sidebar into '>' strip)
    items.push({
      id: 'sidebar-splitter',
      type: 'splitter',
      x: splitterX,
      y: panelTop + 1,
      height: Math.max(2, panelH - 2),
      color: PALETTE.dim,
      onDrag: (colX) => {
        if (colX < 15) {
          setSidebarCollapsed(true);
          return;
        }
        const next = clampSidebar(colX);
        if (next !== state.sidebarCols) {
          state.sidebarCols = next;
          savePref(SIDEBAR_PREF_KEY, next);
          draw();
        }
      },
    });
  }

  // 3. Right Panel: either Artifacts/Storage view OR Chat + Composer
  const s = activeSession();
  if (state.rightView === 'artifacts') {
    items.push(...buildArtifactsPaneItems(rightX, panelTop, rightW, panelH));
  } else {
  const innerRightX = rightX + 2;
  const innerRightMax = rightX + rightW - 2;
  const availHeaderW = innerRightMax - innerRightX;

  let envText = '[среда:без среды]';
  let envColor = PALETTE.muted;
  let modelLbl = '';
  let modelMenuW = 0;
  let modelOptions = [];
  let thinkOpts = [];
  let curThink = '—';
  let thinkLbl = '[усердие:—]';
  let thinkW = 0;
  let isTg = false;
  let tgTxt = '[начат не в тг]';
  let autoTxt = '[автоапрув:выкл]';
  const renTxt = '[переименовать]';
  const delTxt = '[удалить]';
  let pinTxt = '[закрепить]';

  if (s) {
    const ws = s.workspace || { mode: 'none' };
    if (ws.mode === 'pc') {
      const devShort = fitText(getDeviceDisplayName(), 12, true);
      envText = `[среда:${devShort}\\${fitText(ws.name || 'папка', 10, true)}]`;
      envColor = PALETTE.positive;
    } else if (ws.mode === 'vm') {
      envText = `[среда:сервер Амадеус/${fitText(ws.name || ws.relPath || 'папка', 12, true)}]`;
      envColor = PALETTE.positive;
    }

    const isAgySess = s.source === 'agy';
    const eligibleModels = state.models.filter((m) => (isAgySess ? m.engine === 'agy' || m.provider === 'agy' : m.engine !== 'agy' && m.provider !== 'agy'));
    const curModelId = s.model || (isAgySess ? eligibleModels[0]?.id || 'agy/gemini-4-neon' : state.defaultModel || 'gpt-6.2-astra');
    const curModelShort = curModelId.includes('/') ? curModelId.split('/').pop() : curModelId;
    modelLbl = `[модель:${fitText(curModelShort, 15, true)}]`;
    modelMenuW = textWidth(modelLbl) + 2;
    modelOptions = (eligibleModels.length ? eligibleModels : [{ id: curModelId, shortId: curModelShort }]).map((m) => ({
      text: (m.id === curModelId || m.shortId === curModelShort ? '● ' : '  ') + m.shortId,
      onActivate: () => patchActiveSession({ model: m.id }),
    }));

    thinkOpts = activeThinkingOptions();
    curThink = thinkOpts.includes(state.thinking) ? state.thinking : thinkOpts[0] || '—';
    thinkLbl = thinkOpts.length ? `[усердие:${curThink}]` : '[усердие:—]';
    thinkW = textWidth(thinkLbl) + 2;

    isTg = s.source === 'telegram';
    tgTxt = isTg ? (state.mirrorTelegram ? '[дублировать в тг:вкл]' : '[дублировать в тг:выкл]') : '[начат не в тг]';
    autoTxt = s.autoApprove ? '[автоапрув:вкл]' : '[автоапрув:выкл]';
    pinTxt = s.pinned ? '[открепить]' : '[закрепить]';
  }

  const leftBtnsW = s ? textWidth(renTxt) + 1 + textWidth(pinTxt) + 1 + textWidth(delTxt) : 0;
  const rightBtnsW = s ? textWidth(envText) + 1 + textWidth(autoTxt) + 1 + modelMenuW + 1 + thinkW + 1 + textWidth(tgTxt) : 0;
  const allFitSingleRow = !s || availHeaderW >= leftBtnsW + rightBtnsW + 18;
  const dividerOffset = 2;

  items.push({
    id: 'box-chat',
    type: 'box',
    x: rightX,
    y: panelTop,
    width: rightW,
    height: chatBoxH,
    color: PALETTE.line,
    dividers: [dividerOffset],
  });

  if (isSelfChatActive()) {
    const yRow1 = panelTop + 1;
    const titleStr = 'самочат';
    const subStr = 'личные заметки · синхронизация между устройствами';
    const subW = textWidth(subStr);
    items.push({ id: 'chat-title', type: 'text', x: innerRightX, y: yRow1, width: textWidth(titleStr), text: titleStr, color: PALETTE.positive });
    if (innerRightMax - subW > innerRightX + textWidth(titleStr) + 2) {
      items.push({ id: 'chat-self-sub', type: 'text', x: innerRightMax - subW, y: yRow1, width: subW, text: subStr, color: PALETTE.dim });
    }
  } else if (s) {
    const yRow1 = panelTop + 1;
    const rawTitle = `${s.pinned ? '◆ ' : ''}${s.forkedFrom ? '⑂ ' : ''}${s.title}`;

    if (allFitSingleRow) {
      let rx = innerRightMax;
      const tgW = textWidth(tgTxt);
      rx -= tgW;
      const tgX = rx;
      rx -= 1 + thinkW;
      const thinkX = rx;
      rx -= 1 + modelMenuW;
      const modelX = rx;
      rx -= 1 + textWidth(autoTxt);
      const autoX = rx;
      rx -= 1 + textWidth(envText);
      const envX = rx;

      const maxTitleW = Math.max(8, envX - 2 - innerRightX - leftBtnsW - 2);
      const fittedTitle = fitText(rawTitle, maxTitleW, true);
      const titleW = textWidth(fittedTitle);
      const renX = innerRightX + titleW + 2;
      const pinX = renX + textWidth(renTxt) + 1;
      const delX = pinX + textWidth(pinTxt) + 1;

      items.push(
        { id: 'chat-title', type: 'text', x: innerRightX, y: yRow1, width: titleW, text: fittedTitle, color: PALETTE.positive },
        {
          id: 'btn-rename',
          type: 'button',
          x: renX,
          y: yRow1,
          text: renTxt,
          color: PALETTE.muted,
          onActivate: () => {
            state.modal = { kind: 'rename', title: s.title || '' };
            draw();
            setTimeout(() => frame.focus('np-input'), 0);
          },
        },
        { id: 'btn-pin-cur', type: 'button', x: pinX, y: yRow1, text: pinTxt, color: s.pinned ? PALETTE.positive : PALETTE.muted, onActivate: () => togglePinSession(s) },
        {
          id: 'btn-del-cur',
          type: 'button',
          x: delX,
          y: yRow1,
          text: delTxt,
          color: PALETTE.muted,
          intent: 'danger',
          onActivate: () => {
            state.modal = { kind: 'confirm-delete', sessionKey: s.key, title: s.title };
            draw();
          },
        },
        { id: 'btn-workspace', type: 'button', x: envX, y: yRow1, text: envText, color: envColor, onActivate: () => openWorkspaceModal() },
        { id: 'btn-auto-approve', type: 'button', x: autoX, y: yRow1, text: autoTxt, color: s.autoApprove ? PALETTE.positive : PALETTE.muted, onActivate: () => toggleAutoApprove(s) },
        { id: 'menu-model', type: 'menu', x: modelX, y: yRow1, text: modelLbl, width: modelMenuW, label: 'выбор модели', options: modelOptions },
        {
          id: 'menu-thinking',
          type: 'menu',
          x: thinkX,
          y: yRow1,
          text: thinkLbl,
          width: thinkW,
          disabled: thinkOpts.length === 0,
          label: 'уровень усердия рассуждений',
          options: thinkOpts.map((lvl) => ({
            text: lvl === curThink ? `● ${lvl}` : `  ${lvl}`,
            onActivate: () => {
              state.thinking = lvl;
              patchActiveSession({ thinkingLevel: lvl });
            },
          })),
        },
        {
          id: 'btn-mirror',
          type: 'button',
          x: tgX,
          y: yRow1,
          text: tgTxt,
          disabled: !isTg,
          color: isTg ? (state.mirrorTelegram ? PALETTE.positive : PALETTE.muted) : PALETTE.dim,
          onActivate: () => {
            if (!isTg) return;
            state.mirrorTelegram = !state.mirrorTelegram;
            draw();
          },
        }
      );
    } else {
      // Compact 1-row header with 3 equal elements: Title | (среда:…) | (···) -> modal
      const moreTxt = '[···]';
      const moreW = textWidth(moreTxt);
      const moreX = innerRightMax - moreW;
      const maxEnvW = Math.max(10, Math.min(textWidth(envText), availHeaderW - moreW - 12));
      const compactEnv = textWidth(envText) > maxEnvW ? `[${fitText(envText.slice(1, -1), maxEnvW - 2, true)}]` : envText;
      const envW = textWidth(compactEnv);
      const envX = Math.max(innerRightX + 8, moreX - 2 - envW);
      const maxTitleW = Math.max(6, envX - 2 - innerRightX);
      const fittedTitle = fitText(rawTitle, maxTitleW, true);

      items.push(
        { id: 'chat-title', type: 'text', x: innerRightX, y: yRow1, width: textWidth(fittedTitle), text: fittedTitle, color: PALETTE.positive },
        { id: 'btn-workspace', type: 'button', x: envX, y: yRow1, text: compactEnv, color: envColor, onActivate: () => openWorkspaceModal() },
        {
          id: 'btn-chat-more',
          type: 'button',
          x: moreX,
          y: yRow1,
          text: moreTxt,
          color: PALETTE.positive,
          label: 'настройки диалога',
          onActivate: () => {
            state.modal = { kind: 'chat-settings' };
            draw();
          },
        }
      );
    }
  } else {
    items.push({
      id: 'chat-title',
      type: 'text',
      x: innerRightX,
      y: panelTop + 1,
      width: Math.max(10, availHeaderW),
      text: 'выбери диалог слева',
      color: PALETTE.muted,
    });
  }

  // Integrate scrollbar into right border of box-chat (x=rightX+1, width=rightW-1 -> rail on col rightX+rightW-1)
  const msgTop = panelTop + dividerOffset + 1;
  const msgScrollW = Math.max(20, rightW - 1);
  const msgH = Math.max(3, panelTop + chatBoxH - 1 - msgTop);
  const msgBuilt = buildMessageItems(msgScrollW - 1, msgH);
  items.push({
    id: 'scroll-messages',
    type: 'scroll',
    x: rightX + 1,
    y: msgTop,
    width: msgScrollW,
    height: msgH,
    label: 'сообщения чата',
    contentRows: msgBuilt.contentRows,
    items: msgBuilt.items,
  });

  // 4. Rounded Composer Box (NO background fill, NO underline, 2x auto-expand, ASCII scrollbar)
  items.push({
    id: 'box-composer',
    type: 'box',
    x: rightX,
    y: composerBoxY,
    width: rightW,
    height: composerBoxH,
    color: PALETTE.line,
    ...(hasAtts ? { dividers: [2] } : {}),
  });

  if (hasAtts) {
    let ax = rightX + 2;
    const ay = composerBoxY + 1;
    const maxAx = rightX + rightW - 2;
    state.pendingAttachments.forEach((att, idx) => {
      const icon = att.status === 'uploading' ? '↑ ' : att.status === 'error' ? '! ' : att.kind === 'image' ? '🖼 ' : '📎 ';
      const suffix = att.status === 'uploading' ? ` ${att.progress || 0}%` : att.status === 'error' ? ' ×' : ` ${formatBytes(att.size)} ×`;
      const lbl = `[${icon}${fitText(att.name || 'файл', 16, true)}${suffix}]`;
      const lw = textWidth(lbl);
      if (ax + lw > maxAx) return;
      items.push({
        id: `patt-${idx}`,
        type: 'button',
        x: ax,
        y: ay,
        text: lbl,
        color: att.status === 'error' ? PALETTE.muted : att.status === 'uploading' ? PALETTE.muted : PALETTE.positive,
        label: `убрать файл ${att.name}`,
        onActivate: () => {
          state.pendingAttachments = state.pendingAttachments.filter((x) => x.id !== att.id);
          draw();
        },
      });
      ax += lw + 1;
    });
  }

  items.push({
    id: 'composer',
    type: 'textarea',
    x: rightX + 2,
    y: composerBoxY + 1 + attachRows,
    width: inputW,
    height: composerRows,
    value: state.composerText,
    forceClear: state.composerClearFlag,
    noUnderline: true,
    placeholder: isSelfChatActive() ? 'Записать в самочат' : 'Ответить Курису',
    label: 'поле ввода сообщения',
    disabled: !state.activeKey,
    onInput: (v) => {
      const prevRows = Math.min(8, Math.max(4, state.composerText ? wrapWords(state.composerText, inputW).length : 1));
      state.composerText = v;
      state.composerClearFlag = false;
      const nextRows = Math.min(8, Math.max(4, v ? wrapWords(v, inputW).length : 1));
      if (nextRows !== prevRows) draw();
    },
    onSubmit: () => (state.streamingRunId ? enqueueComposerMessage() : sendMessage()),
  });
  state.composerClearFlag = false;

  // Right-side composer controls:
  // Idle:      [прикрепить] + [отправить]
  // Streaming: [прикрепить] + [отправить сейчас] + [отправить после] + [стоп]
  if (isStreamingNow) {
    items.push(
      {
        id: 'btn-attach',
        type: 'button',
        x: rightX + rightW - attachBtnW - 2,
        y: composerBoxY + composerBoxH - 5,
        text: attachBtnText,
        color: PALETTE.positive,
        disabled: !state.activeKey,
        label: 'прикрепить файл (также работает Ctrl+V и перетаскивание)',
        onActivate: () => openFilePicker('chat'),
      },
      {
        id: 'btn-send-now',
        type: 'button',
        x: rightX + rightW - sendNowBtnW - 2,
        y: composerBoxY + composerBoxH - 4,
        text: sendNowBtnText,
        color: PALETTE.positive,
        disabled: !state.activeKey,
        label: 'остановить текущий ответ и отправить сразу',
        onActivate: () => sendNowFromComposer(),
      },
      {
        id: 'btn-send-later',
        type: 'button',
        x: rightX + rightW - sendLaterBtnW - 2,
        y: composerBoxY + composerBoxH - 3,
        text: sendLaterBtnText,
        color: PALETTE.positive,
        disabled: !state.activeKey,
        label: 'поставить сообщение в очередь после текущего ответа',
        onActivate: () => enqueueComposerMessage(),
      },
      {
        id: 'btn-send',
        type: 'button',
        x: rightX + rightW - sendBtnW - 2,
        y: composerBoxY + composerBoxH - 2,
        text: sendBtnText,
        color: PALETTE.positive,
        intent: 'danger',
        disabled: !state.activeKey,
        onActivate: () => abortRun(),
      }
    );
  } else {
    items.push(
      {
        id: 'btn-attach',
        type: 'button',
        x: rightX + rightW - attachBtnW - 2,
        y: composerBoxY + composerBoxH - 3,
        text: attachBtnText,
        color: PALETTE.positive,
        disabled: !state.activeKey,
        label: 'прикрепить файл (также работает Ctrl+V и перетаскивание)',
        onActivate: () => openFilePicker('chat'),
      },
      {
        id: 'btn-send',
        type: 'button',
        x: rightX + rightW - sendBtnW - 2,
        y: composerBoxY + composerBoxH - 2,
        text: sendBtnText,
        color: PALETTE.positive,
        intent: 'positive',
        disabled: !state.activeKey,
        onActivate: () => sendMessage(),
      }
    );
  }
  }

  // 5. Bottom Footer Status Bar:
  //    Left: ONLY status (connection status / notice / pairing approval)
  //    Right: ALL footer buttons inline when space permits, otherwise collapsed into [···] -> modal (just like dialog header)
  const userTag = state.me ? state.me.username || state.me.owner : 'подключение…';
  const sfxTxt = state.sfxEnabled ? '[звуки:вкл]' : '[звуки:выкл]';
  const midiTxt = state.midiWanted ? '[♪ миди:вкл]' : '[♪ миди:выкл]';
  const splashTxt = '[приветствие]';
  const reloadFooterTxt = '[↻ обновить]';
  const fsValStr = String(state.fontSize);
  const isMinFs = state.fontSize <= FONT_SIZES[0];
  const isMaxFs = state.fontSize >= FONT_SIZES[FONT_SIZES.length - 1];
  const curTheme = activeTheme();
  const thFullLbl = curTheme.label;
  const curFont = activeFont();
  const ffFullLbl = curFont.label;

  let sxRight = cols - 1;
  const showUserInline = cols >= 54;
  if (showUserInline) {
    sxRight -= textWidth(userTag);
    items.push({ id: 'st-user', type: 'text', x: sxRight, y: statusY, width: Math.max(1, textWidth(userTag)), text: userTag, color: PALETTE.muted });
    sxRight -= 2;
  }

  const fullFooterBtnsW =
    textWidth(splashTxt) + 1 +
    textWidth(reloadFooterTxt) + 1 +
    textWidth(midiTxt) + 1 +
    textWidth(sfxTxt) + 1 +
    (6 + textWidth(fsValStr)) + 1 +
    (6 + textWidth(thFullLbl)) + 1 +
    (6 + textWidth(ffFullLbl));
  const minLeftReserve = state.pendingPairing ? 52 : 24;
  const footerFitsFull = sxRight - fullFooterBtnsW > minLeftReserve;

  if (footerFitsFull) {
    sxRight -= textWidth(splashTxt);
    items.push({
      id: 'st-splash',
      type: 'button',
      x: sxRight,
      y: statusY,
      text: splashTxt,
      color: PALETTE.muted,
      onActivate: () => {
        state.screen = 'splash';
        syncMinWindowSize();
        const next = computeGridSize();
        if (next.cols !== state.cols || next.rows !== state.rows) {
          state.cols = next.cols;
          state.rows = next.rows;
          frame.resizeGrid(state.cols, state.rows);
        }
        draw();
      },
    });

    sxRight -= 1 + textWidth(reloadFooterTxt);
    items.push({
      id: 'st-reload',
      type: 'button',
      x: sxRight,
      y: statusY,
      text: reloadFooterTxt,
      color: PALETTE.muted,
      label: 'обновить интерфейс Amadeus',
      onActivate: () => reloadApp(),
    });

    sxRight -= 1 + textWidth(midiTxt);
    items.push({ id: 'st-midi', type: 'button', x: sxRight, y: statusY, text: midiTxt, color: state.midiWanted ? PALETTE.positive : PALETTE.muted, onActivate: () => toggleMidi() });

    sxRight -= 1 + textWidth(sfxTxt);
    items.push({ id: 'st-sfx', type: 'button', x: sxRight, y: statusY, text: sfxTxt, color: state.sfxEnabled ? PALETTE.positive : PALETTE.muted, onActivate: () => toggleSfx() });

    sxRight -= 1 + 3; // [+]
    items.push({ id: 'st-fs-plus', type: 'button', x: sxRight, y: statusY, text: '[+]', disabled: isMaxFs, color: PALETTE.muted, label: 'увеличить кегль', onActivate: () => stepFontSize(1) });
    sxRight -= textWidth(fsValStr);
    items.push({ id: 'st-fs-val', type: 'text', x: sxRight, y: statusY, width: Math.max(1, textWidth(fsValStr)), text: fsValStr, color: state.fontSize !== DEFAULT_FONT_SIZE ? PALETTE.positive : PALETTE.muted });
    sxRight -= 3; // [-]
    items.push({ id: 'st-fs-minus', type: 'button', x: sxRight, y: statusY, text: '[-]', disabled: isMinFs, color: PALETTE.muted, label: 'уменьшить кегль', onActivate: () => stepFontSize(-1) });

    sxRight -= 1 + 3; // [>]
    items.push({ id: 'st-th-next', type: 'button', x: sxRight, y: statusY, text: '[>]', color: PALETTE.muted, label: 'следующая цветовая схема', onActivate: () => stepTheme(1) });
    sxRight -= textWidth(thFullLbl);
    items.push({ id: 'st-th-val', type: 'text', x: sxRight, y: statusY, width: Math.max(1, textWidth(thFullLbl)), text: thFullLbl, color: state.themeId !== THEMES[0].id ? PALETTE.positive : PALETTE.muted });
    sxRight -= 3; // [<]
    items.push({ id: 'st-th-prev', type: 'button', x: sxRight, y: statusY, text: '[<]', color: PALETTE.muted, label: 'предыдущая цветовая схема', onActivate: () => stepTheme(-1) });

    sxRight -= 1 + 3; // [>]
    items.push({ id: 'st-ff-next', type: 'button', x: sxRight, y: statusY, text: '[>]', color: PALETTE.muted, label: 'следующий шрифт', onActivate: () => stepFontFamily(1) });
    sxRight -= textWidth(ffFullLbl);
    items.push({ id: 'st-ff-val', type: 'text', x: sxRight, y: statusY, width: Math.max(1, textWidth(ffFullLbl)), text: ffFullLbl, color: state.fontId !== MONO_FONTS[0].id ? PALETTE.positive : PALETTE.muted });
    sxRight -= 3; // [<]
    items.push({ id: 'st-ff-prev', type: 'button', x: sxRight, y: statusY, text: '[<]', color: PALETTE.muted, label: 'предыдущий шрифт', onActivate: () => stepFontFamily(-1) });
  } else {
    const moreTxt = '[···]';
    sxRight -= textWidth(moreTxt);
    items.push({
      id: 'st-footer-more',
      type: 'button',
      x: sxRight,
      y: statusY,
      text: moreTxt,
      color: PALETTE.positive,
      label: 'настройки интерфейса',
      onActivate: () => {
        state.modal = { kind: 'footer-settings' };
        draw();
      },
    });
  }

  // Left: purely status (+ 1-click pairing confirm if a new PC is awaiting enrollment)
  const pcConnected = Boolean(state.pcMount?.connected);
  const curWsMode = s?.workspace?.mode || 'none';
  const statusText = state.notice
    ? `✦ ${state.notice}`
    : pcConnected
      ? '● туннель активен'
      : state.pcMount?.status
        ? `○ туннель: ${state.pcMount.status}`
        : curWsMode === 'pc'
          ? '○ туннель не активен'
          : curWsMode === 'vm'
            ? '● среда: сервер Амадеус'
            : '○ среда не выбрана';
  const statusColor = state.notice
    ? PALETTE.amber
    : pcConnected || curWsMode === 'vm'
      ? PALETTE.green
      : state.pcMount?.match
        ? PALETTE.amber
        : PALETTE.muted;

  const maxStatusW = Math.max(12, sxRight - (state.pendingPairing ? 28 : 3));
  const clippedStatus = fitText(statusText, maxStatusW, true);
  items.push({ id: 'st-status', type: 'text', x: 1, y: statusY, width: textWidth(clippedStatus), text: clippedStatus, color: statusColor });

  if (!state.notice && state.pendingPairing) {
    const req = state.pendingPairing;
    const appTxt = `[✓ подтвердить ${req.match}]`;
    const px = 1 + textWidth(clippedStatus) + 2;
    if (px + textWidth(appTxt) + 5 < sxRight) {
      items.push(
        { id: 'st-pair-ok', type: 'button', x: px, y: statusY, text: appTxt, color: PALETTE.positive, onActivate: () => approvePendingDevice(req, true) },
        { id: 'st-pair-no', type: 'button', x: px + textWidth(appTxt) + 1, y: statusY, text: '[X]', color: PALETTE.muted, intent: 'danger', onActivate: () => approvePendingDevice(req, false) }
      );
    }
  }

  if (state.dragOver) {
    const dw = Math.min(cols - 6, 48);
    const dh = 5;
    const dx = Math.floor((cols - dw) / 2);
    const dy = Math.floor((rows - dh) / 2);
    const dMsg = state.rightView === 'artifacts' && state.artifactsTab === 'storage'
      ? 'отпусти файлы чтобы загрузить в хранилище'
      : 'отпусти файлы чтобы прикрепить к диалогу';
    items.push(
      { id: 'drop-box', type: 'box', x: dx, y: dy, width: dw, height: dh, color: PALETTE.positive, bg: PALETTE.overlayBg },
      { id: 'drop-txt', type: 'text', x: dx + Math.max(2, Math.floor((dw - textWidth(dMsg)) / 2)), y: dy + 2, width: dw - 4, text: fitText(dMsg, dw - 4, true), color: PALETTE.positive, bg: PALETTE.overlayBg }
    );
  }

  const overlay = buildModalOverlay();
  if (overlay) items.push(overlay);
  return items;
}

function syncBlinkTimer() {
  const anyWorking = Boolean(state.streamingRunId) || Boolean(state.loadingHistory) || state.sessions.some((s) => s.hasActiveRun);
  if (anyWorking && !state.blinkTimer) {
    state.blinkTimer = setInterval(() => {
      if (state.screen === 'main' && !document.hidden) {
        state.animFrame = (state.animFrame + 1) % 40;
        state.blinkOn = state.animFrame % 2 === 0;
        draw();
      }
    }, 320);
  } else if (!anyWorking && state.blinkTimer) {
    clearInterval(state.blinkTimer);
    state.blinkTimer = null;
    state.blinkOn = true;
    state.animFrame = 0;
  }
}

function normalizeButtonColorsAndBounds(items) {
  for (const item of items) {
    item.x = Math.round(item.x || 0);
    item.y = Math.round(item.y || 0);
    if (item.width !== undefined) {
      item.width = Math.max(item.type === 'scroll' ? 2 : 1, Math.round(item.width));
    }
    if (item.height !== undefined) {
      item.height = Math.max(1, Math.round(item.height));
    }
    if (item.type === 'button' || item.type === 'menu') {
      // Strictly unify all buttons to EITHER pinkish (PALETTE.positive) OR muted (PALETTE.muted / PALETTE.dim)
      if (item.color !== PALETTE.positive && item.color !== PALETTE.muted && item.color !== PALETTE.dim) {
        item.color = PALETTE.muted;
      }
    }
    if (Array.isArray(item.items)) {
      normalizeButtonColorsAndBounds(item.items);
    }
  }
  return items;
}

function draw() {
  syncBlinkTimer();
  const items = normalizeButtonColorsAndBounds(
    state.screen === 'splash' ? buildSplashItems() : buildMainItems()
  );
  frame.render(items);
}

// --- Actions ---

async function logoutApp() {
  state.authEpoch++;
  state.authChecking = false;
  state.pendingEnter = false;
  try {
    await api('/app/logout', { method: 'POST', body: '{}' });
  } catch {}
  try {
    await getNative()?.logout?.();
  } catch {}
  try {
    if (state.es) {
      state.es.close();
      state.es = null;
    }
  } catch {}
  state.authed = false;
  state.me = null;
  state.sessions = [];
  state.activeKey = null;
  state.messages = [];
  state.artifacts = [];
  state.pendingAttachments = [];
  state.queuedBySession = {};
  state.pendingPairing = null;
  state.streamingRunId = null;
  state.streamingText = '';
  state.rightView = 'chat';
  state.modal = null;
  state.screen = 'splash';
  showNotice('Вы вышли из аккаунта');
}

function enterWorkspace() {
  if (state.screen === 'main') return;
  if (state.authChecking) {
    state.pendingEnter = true;
    draw();
    return;
  }
  if (!state.authed) {
    state.modal = {
      kind: 'login-code',
      step: 'target',
      target: '',
      display: '',
      code: '',
      error: '',
      info: '',
      canRequestAccess: false,
      accessSent: false,
      busy: false,
    };
    draw();
    setTimeout(() => frame.focus('lc-target'), 0);
    return;
  }
  state.screen = 'main';
  syncMinWindowSize();
  const next = computeGridSize();
  if (next.cols !== state.cols || next.rows !== state.rows) {
    state.cols = next.cols;
    state.rows = next.rows;
    frame.resizeGrid(state.cols, state.rows);
  }
  draw();
  if (state.activeKey) {
    frame.scrollToBottom('scroll-messages');
    setTimeout(() => frame.focus('composer'), 0);
  }
}

async function startMidiIfWanted() {
  if (!state.midiWanted || !window.AmadeusMIDI) return;
  try {
    const running = await window.AmadeusMIDI.start();
    state.midiPlaying = Boolean(running);
    draw();
  } catch {}
}

async function toggleMidi() {
  if (!window.AmadeusMIDI) return;
  try {
    if (state.midiWanted && window.AmadeusMIDI.isPlaying()) {
      window.AmadeusMIDI.stop();
      state.midiWanted = false;
      state.midiPlaying = false;
    } else {
      state.midiWanted = true;
      const running = await window.AmadeusMIDI.start();
      state.midiPlaying = Boolean(running);
    }
    savePref(MIDI_PREF_KEY, state.midiWanted ? '1' : '0');
    draw();
  } catch (err) {
    showNotice('MIDI: ' + err.message);
  }
}

const unlockAudioOnce = async () => {
  if (!state.midiWanted || !window.AmadeusMIDI) return;
  if (!window.AmadeusMIDI.isPlaying()) {
    await startMidiIfWanted();
  } else if (!window.AmadeusMIDI.isAudioRunning()) {
    const ok = await window.AmadeusMIDI.unlockIfWanted();
    if (ok) {
      state.midiPlaying = true;
      draw();
    }
  }
};
window.addEventListener('pointerdown', unlockAudioOnce, { passive: true });
window.addEventListener('keydown', unlockAudioOnce, { passive: true });

function updatePcStatus(st) {
  state.pcMount = st || { connected: false };
  if (state.pcMount.connected) {
    state.pendingPairing = null;
  } else if (state.pcMount.match && !state.pendingPairing) {
    pollPendingPairing();
  }
  draw();
}

async function pollPendingPairing() {
  if (state.pairingPollInFlight) return;
  state.pairingPollInFlight = true;
  try {
    const data = await api('/app/api/devices/pending');
    const reqs = Array.isArray(data.requests) ? data.requests : [];
    const matched = state.pcMount.match ? reqs.find((r) => r.match === state.pcMount.match) || reqs[0] : reqs[0];
    if (matched) {
      state.pendingPairing = matched;
      draw();
    }
  } catch {
  } finally {
    state.pairingPollInFlight = false;
  }
}

async function approvePendingDevice(req, approve) {
  try {
    await api(approve ? '/app/api/devices/approve' : '/app/api/devices/deny', {
      method: 'POST',
      body: JSON.stringify({ id: req.id, topic: req.topic ?? 0 }),
    });
    state.pendingPairing = null;
    showNotice(approve ? `ПК «${req.label || 'PC'}» подтверждён!` : 'Запрос подключения отклонён');
  } catch (err) {
    if (String(err?.message || '').toLowerCase().includes('unavailable')) {
      state.pendingPairing = null;
      draw();
      pollPendingPairing();
      showNotice('Запрос устарел — проверяю актуальный…');
      return;
    }
    showNotice('Ошибка подтверждения: ' + err.message);
  }
}

async function syncDesktopFolderForSession(session) {
  if (!session || state.streamingRunId) return;
  const native = getNative();
  const ws = session.workspace || { mode: 'none' };
  if (ws.mode === 'pc' && ws.localPath && native?.connectFolder) {
    if (!state.pcMount.connected || state.pcMount.localPath !== ws.localPath) {
      try {
        const st = await native.connectFolder(ws.localPath);
        if (st) updatePcStatus(st);
      } catch {}
    }
  }
}

async function refreshSessions() {
  const data = await api('/app/api/sessions');
  state.sessions = data.sessions || [];
  draw();
}

async function patchSession(key, patch) {
  try {
    await api('/app/api/sessions/patch', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: key, ...patch }),
    });
    await refreshSessions();
    if (patch.title) showNotice(`Переименовано: ${patch.title}`);
    else if (patch.pinned !== undefined) showNotice(patch.pinned ? 'Диалог закреплён' : 'Диалог откреплён');
    else if (patch.autoApprove !== undefined) showNotice(patch.autoApprove ? 'Автоапрув команд для диалога: ВКЛ' : 'Автоапрув команд для диалога: ВЫКЛ');
    else if (patch.model) showNotice(`Модель: ${patch.model.split('/').pop()}`);
    else if (patch.thinkingLevel) showNotice(`Усердие: ${patch.thinkingLevel}`);
  } catch (err) {
    showNotice('Ошибка обновления: ' + err.message);
  }
}

async function patchActiveSession(patch) {
  if (!state.activeKey) return;
  await patchSession(state.activeKey, patch);
}

async function togglePinSession(session) {
  await patchSession(session.key, { pinned: !session.pinned });
}

async function toggleAutoApprove(session) {
  const next = !session.autoApprove;
  session.autoApprove = next;
  if (session.key === state.activeKey) {
    getNative()?.setAutoApprove(next);
  }
  draw();
  await patchSession(session.key, { autoApprove: next });
}

async function deleteSession(key) {
  if (!key) return;
  try {
    await api('/app/api/sessions/delete', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: key }),
    });
    if (state.activeKey === key) {
      stopStreamWatchdog();
      state.activeKey = null;
      state.messages = [];
      state.streamingRunId = null;
      state.streamingText = '';
    }
    await refreshSessions();
    if (!state.activeKey && state.sessions.length) {
      await selectSession(state.sessions[0].key);
    }
    showNotice('Диалог удалён');
  } catch (err) {
    showNotice('Ошибка удаления: ' + err.message);
  }
}

async function refreshActiveHistory(forceClearIfIdle = false) {
  const key = state.activeKey;
  if (!key) return;
  try {
    const hist = await api(`/app/api/sessions/history?key=${encodeURIComponent(key)}&limit=600`);
    if (state.activeKey !== key) return;
    const stickBottom = state.screen === 'main' && frame.isNearBottom('scroll-messages');
    const prevCount = state.messages.length;
    state.messages = hist.messages || [];
    state.pendingQuestion = hist.pendingQuestion || null;
    const s = activeSession();
    if (hist.workspace && s) s.workspace = hist.workspace;
    if (!hist.hasActiveRun && (forceClearIfIdle || state.streamingRunId)) {
      stopStreamWatchdog();
      state.streamingRunId = null;
      state.streamingText = '';
      state.streamingSteps = [];
      state.activeTools = [];
    }
    draw();
    if (state.screen === 'main' && (stickBottom || state.messages.length > prevCount)) {
      frame.scrollToBottom('scroll-messages');
    }
  } catch (err) {
    if (forceClearIfIdle) showNotice('Ошибка истории: ' + err.message);
  }
}

function stopStreamWatchdog() {
  if (state.streamWatchdog) {
    clearInterval(state.streamWatchdog);
    state.streamWatchdog = null;
  }
}

function startStreamWatchdog() {
  stopStreamWatchdog();
  state.lastStreamEventAt = Date.now();
  state.streamWatchdog = setInterval(() => {
    if (!state.streamingRunId) {
      stopStreamWatchdog();
      return;
    }
    if (Date.now() - state.lastStreamEventAt >= 3000) {
      refreshActiveHistory(false).catch(() => {});
    }
  }, 2500);
}

async function selectSession(key) {
  stopStreamWatchdog();
  state.rightView = 'chat';
  state.activeKey = key;
  state.messages = [];
  state.loadingHistory = true;
  state.streamingRunId = null;
  state.streamingText = '';
  state.streamingSteps = [];
  state.pendingQuestion = null;
  state.activeTools = [];
  const s = activeSession();
  if (s?.thinkingLevel) state.thinking = s.thinkingLevel;
  getNative()?.setAutoApprove(Boolean(s?.autoApprove));
  if (s && s.unread) {
    s.unread = false;
    api('/app/api/sessions/read', { method: 'POST', body: JSON.stringify({ sessionKey: key }) }).catch(() => {});
  }
  draw();
  if (state.screen === 'main') frame.scrollTo('scroll-messages', 0);

  syncDesktopFolderForSession(s);

  try {
    const hist = await api(`/app/api/sessions/history?key=${encodeURIComponent(key)}&limit=600`);
    if (state.activeKey !== key) return;
    state.loadingHistory = false;
    state.messages = hist.messages || [];
    state.pendingQuestion = hist.pendingQuestion || null;
    if (hist.workspace && s) s.workspace = hist.workspace;
    if (hist.hasActiveRun) {
      state.streamingRunId = 'active';
      startStreamWatchdog();
    }
    draw();
    if (state.screen === 'main') frame.scrollToBottom('scroll-messages');
  } catch (err) {
    if (state.activeKey === key) {
      state.loadingHistory = false;
      draw();
    }
    showNotice('Ошибка истории: ' + err.message);
  }
}

async function createProject(title, engine = 'openclaw') {
  try {
    const res = await api('/app/api/sessions', { method: 'POST', body: JSON.stringify({ title, engine }) });
    await refreshSessions();
    if (res.session?.key) await selectSession(res.session.key);
    showNotice(
      engine === 'agy'
        ? 'Диалог AGY создан'
        : res.telegramCreated
          ? 'Диалог создан и добавлен в Telegram'
          : 'Диалог создан (только в Amadeus)'
    );
    frame.focus('composer');
  } catch (err) {
    showNotice('Не удалось создать диалог: ' + err.message);
  }
}

function openForkModal(entryId, excerpt) {
  const s = activeSession();
  state.modal = {
    kind: 'fork',
    entryId,
    excerpt: String(excerpt || '').replace(/\s+/g, ' ').slice(0, 80),
    title: `Дивергенция: ${s?.title || 'диалог'}`.slice(0, 64),
  };
  draw();
  setTimeout(() => frame.focus('fk-input'), 0);
}

async function performFork(entryId, title) {
  try {
    const res = await api('/app/api/sessions/fork', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, entryId, title }),
    });
    await refreshSessions();
    if (res.session?.key) {
      await selectSession(res.session.key);
      if (res.editorText) {
        state.composerText = res.editorText;
        draw();
      }
      frame.focus('composer');
      playSfx('timeleap');
      showNotice(`Новая мировая линия «${res.session.title}»`);
    }
  } catch (err) {
    showNotice('Ошибка дивергенции: ' + err.message);
  }
}

async function performTimeLeap(entryId) {
  if (!state.activeKey || !entryId) return;
  try {
    const res = await api('/app/api/sessions/rewind', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, entryId }),
    });
    await selectSession(state.activeKey);
    if (res.editorText) {
      state.composerText = res.editorText;
      draw();
    }
    frame.focus('composer');
    playSfx('timeleap');
    showNotice('Скачок в прошлое выполнен — нажми Enter чтобы повторить');
  } catch (err) {
    showNotice('Ошибка скачка в прошлое: ' + err.message);
  }
}

function selfChatKey() {
  return state.me?.owner ? `self:${state.me.owner}` : '';
}

function isSelfChatActive() {
  const k = selfChatKey();
  return Boolean(k && state.rightView === 'chat' && state.activeKey === k);
}

async function openSelfChat() {
  const k = selfChatKey();
  if (!k) return;
  await selectSession(k);
}

async function deleteSelfChatMessage(entryId) {
  if (!entryId) return;
  try {
    await api('/app/api/selfchat/delete', {
      method: 'POST',
      body: JSON.stringify({ entryId }),
    });
    state.messages = state.messages.filter((m) => m.entryId !== entryId);
    draw();
  } catch (err) {
    showNotice('Ошибка удаления: ' + err.message);
  }
}

async function openLimitsModal() {
  state.modal = { kind: 'limits' };
  draw();
  await loadLimits(false);
}

async function loadLimits(force = false) {
  state.limits.loading = true;
  state.limits.error = '';
  draw();
  try {
    const data = await api(force ? '/app/api/limits?refresh=1' : '/app/api/limits');
    state.limits.data = data;
  } catch (err) {
    state.limits.error = err?.message || 'Не удалось загрузить лимиты';
  } finally {
    state.limits.loading = false;
    draw();
  }
}

async function openWorkspaceModal() {
  const s = activeSession();
  if (!s) return;
  const ws = s.workspace || { mode: 'none' };
  const initialTab = ws.mode === 'vm' ? 'vm' : ws.mode === 'pc' ? 'pc' : getNative() ? 'pc' : 'vm';
  state.modal = { kind: 'workspace', tab: initialTab };
  draw();
  if (initialTab === 'vm') {
    await loadVmDirs(ws.rootId || state.vmBrowse.rootId, ws.relPath || '.');
  }
}

async function loadVmDirs(rootId, relPath) {
  state.vmBrowse.loading = true;
  state.vmBrowse.error = '';
  draw();
  try {
    const qs = new URLSearchParams();
    if (rootId) qs.set('root', rootId);
    if (relPath) qs.set('path', relPath);
    const data = await api(`/app/api/vm/dirs?${qs.toString()}`);
    state.vmBrowse.roots = data.roots || [];
    state.vmBrowse.rootId = data.activeRoot || data.root?.id || rootId || 'personal';
    state.vmBrowse.relPath = data.currentRel || data.relPath || '.';
    state.vmBrowse.dirs = data.dirs || [];
  } catch (err) {
    state.vmBrowse.error = err.message;
  } finally {
    state.vmBrowse.loading = false;
    draw();
  }
}

async function bindWorkspace(payload) {
  if (!state.activeKey) return;
  try {
    const res = await api('/app/api/sessions/workspace', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, ...payload }),
    });
    const s = activeSession();
    if (s) s.workspace = res.workspace;
    state.modal = null;
    draw();
    showNotice(
      res.workspace.mode === 'none'
        ? 'Среда отвязана от чата'
        : `Среда: ${res.workspace.mode === 'pc' ? `${getDeviceDisplayName()}\\` : 'сервер Амадеус/'}${res.workspace.name || ''}`
    );
  } catch (err) {
    showNotice('Ошибка привязки: ' + err.message);
  }
}

// --- Uploads, Artifacts & Personal Storage ---

let hiddenFileInput = null;
let pendingFilePickTarget = 'chat';

function openFilePicker(target = 'chat') {
  pendingFilePickTarget = target;
  if (!hiddenFileInput) {
    hiddenFileInput = document.createElement('input');
    hiddenFileInput.type = 'file';
    hiddenFileInput.multiple = true;
    hiddenFileInput.style.display = 'none';
    document.body.appendChild(hiddenFileInput);
    hiddenFileInput.addEventListener('change', () => {
      const files = Array.from(hiddenFileInput.files || []);
      hiddenFileInput.value = '';
      if (files.length) handleIncomingFiles(files, pendingFilePickTarget);
    });
  }
  hiddenFileInput.click();
}

async function uploadFileChunked(file, { targetDir = '', sessionKey = '', sessionTitle = '', recordArtifact = true, onProgress = null } = {}) {
  const filename = file.name || `clipboard-${Date.now()}.${(file.type || 'image/png').split('/')[1] || 'bin'}`;
  const initRes = await api('/app/api/storage/upload/init', {
    method: 'POST',
    body: JSON.stringify({
      filename,
      totalSize: file.size,
      mime: file.type || '',
      targetDir,
    }),
  });
  const uploadId = initRes.uploadId;
  const chunkSize = initRes.chunkSize || 8 * 1024 * 1024;
  let offset = 0;
  if (file.size === 0) {
    onProgress?.(100);
  } else {
    while (offset < file.size) {
      const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
      const res = await fetch(`/app/api/storage/upload/chunk?uploadId=${encodeURIComponent(uploadId)}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: slice,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      offset += slice.size;
      onProgress?.(Math.min(99, Math.round((offset / file.size) * 100)));
    }
  }
  const fin = await api('/app/api/storage/upload/finish', {
    method: 'POST',
    body: JSON.stringify({ uploadId, sessionKey, sessionTitle, recordArtifact }),
  });
  onProgress?.(100);
  if (fin.usage) state.artifactsUsage = fin.usage;
  return fin;
}

async function handleIncomingFiles(files, target = 'chat') {
  if (!files || !files.length) return;
  if (target === 'storage') {
    const dir = state.storage.currentRel || '.';
    let okCount = 0;
    for (const f of files) {
      showNotice(`Загрузка ${f.name || 'файла'}…`, 10000);
      try {
        await uploadFileChunked(f, {
          targetDir: dir,
          recordArtifact: true,
          onProgress: (pct) => {
            showNotice(`Загрузка ${f.name || 'файла'}: ${pct}%`, 10000);
          },
        });
        okCount++;
      } catch (err) {
        showNotice(`Ошибка загрузки ${f.name}: ${err.message}`, 6000);
      }
    }
    if (okCount > 0) {
      showNotice(`Загружено файлов: ${okCount}`);
      await loadStorageDir(dir);
    }
    return;
  }

  // Chat attachment mode
  if (!state.activeKey) {
    showNotice('Сначала выбери диалог слева');
    return;
  }
  const s = activeSession();
  for (const f of files) {
    const localId = 'att_' + Math.random().toString(36).slice(2, 10);
    const entry = {
      id: localId,
      name: f.name || `clipboard-${Date.now()}.${(f.type || 'image/png').split('/')[1] || 'png'}`,
      size: f.size,
      mime: f.type || '',
      kind: (f.type || '').startsWith('image/') ? 'image' : (f.type || '').startsWith('video/') ? 'video' : 'file',
      relPath: '',
      url: '',
      downloadUrl: '',
      status: 'uploading',
      progress: 0,
      error: '',
    };
    state.pendingAttachments.push(entry);
    draw();
    uploadFileChunked(f, {
      sessionKey: state.activeKey,
      sessionTitle: s?.title || '',
      recordArtifact: true,
      onProgress: (pct) => {
        entry.progress = pct;
        draw();
      },
    })
      .then((fin) => {
        if (fin?.file) {
          entry.name = fin.file.name;
          entry.size = fin.file.size;
          entry.mime = fin.file.mime;
          entry.kind = fin.file.kind;
          entry.relPath = fin.file.relPath;
          entry.url = fin.file.url;
          entry.downloadUrl = fin.file.downloadUrl;
          entry.status = 'ready';
          entry.progress = 100;
        }
        draw();
      })
      .catch((err) => {
        entry.status = 'error';
        entry.error = err.message || 'ошибка';
        showNotice(`Не удалось загрузить ${entry.name}: ${entry.error}`, 6000);
        draw();
      });
  }
}

async function loadArtifacts() {
  state.artifactsLoading = true;
  draw();
  try {
    const data = await api('/app/api/artifacts');
    state.artifacts = Array.isArray(data.items) ? data.items : [];
    if (data.usage) state.artifactsUsage = data.usage;
  } catch (err) {
    showNotice('Ошибка загрузки артефактов: ' + err.message);
  } finally {
    state.artifactsLoading = false;
    draw();
  }
}

async function loadStorageDir(relPath = '.', highlightRel = '') {
  state.storage.loading = true;
  state.storage.error = '';
  if (highlightRel !== undefined) state.storage.highlightRel = highlightRel;
  draw();
  try {
    const data = await api(`/app/api/storage/list?path=${encodeURIComponent(relPath || '.')}`);
    state.storage.currentRel = data.currentRel || '.';
    state.storage.parentRel = data.parentRel ?? null;
    state.storage.dirs = Array.isArray(data.dirs) ? data.dirs : [];
    state.storage.files = Array.isArray(data.files) ? data.files : [];
    if (data.usage) state.artifactsUsage = data.usage;
  } catch (err) {
    state.storage.error = err.message || 'Ошибка чтения хранилища';
  } finally {
    state.storage.loading = false;
    draw();
  }
}

async function openArtifactsView(tab = null) {
  state.rightView = 'artifacts';
  if (tab) state.artifactsTab = tab;
  draw();
  if (state.artifactsTab === 'storage') {
    await loadStorageDir(state.storage.currentRel || '.');
  } else {
    await loadArtifacts();
  }
}

async function openCloudLocationInStorage(art) {
  state.modal = null;
  state.rightView = 'artifacts';
  state.artifactsTab = 'storage';
  const dir = art.dirRel || '.';
  await loadStorageDir(dir, art.relPath || '');
}

async function deleteArtifactById(art) {
  try {
    const res = await api('/app/api/artifacts/delete', {
      method: 'POST',
      body: JSON.stringify({ id: art.id }),
    });
    if (res.usage) state.artifactsUsage = res.usage;
    state.artifacts = state.artifacts.filter((a) => a.id !== art.id);
    state.modal = null;
    draw();
    showNotice(`Артефакт «${art.name}» удалён из хранилища`);
  } catch (err) {
    showNotice('Ошибка удаления: ' + err.message);
  }
}

async function deleteStorageItem(relPath, label) {
  try {
    const res = await api('/app/api/storage/delete', {
      method: 'POST',
      body: JSON.stringify({ relPath }),
    });
    if (res.usage) state.artifactsUsage = res.usage;
    state.modal = null;
    showNotice(`Удалено: ${label}`);
    await loadStorageDir(state.storage.currentRel || '.');
  } catch (err) {
    showNotice('Ошибка удаления: ' + err.message);
  }
}

async function openMarkdownArtifactModal(art) {
  if (!art?.url) return;
  const modal = {
    kind: 'artifact-md',
    title: art.title || art.name || 'artifact.md',
    name: art.name || 'artifact.md',
    url: art.url,
    downloadUrl: art.downloadUrl || art.url,
    loading: true,
    error: '',
    content: '',
  };
  state.modal = modal;
  draw();
  try {
    const res = await fetch(art.url, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    modal.content = await res.text();
    modal.loading = false;
    draw();
  } catch (err) {
    modal.loading = false;
    modal.error = err?.message || 'Не удалось загрузить файл';
    draw();
  }
}

async function openMarkdownArtifactByPath(absPath, label = '') {
  const modal = {
    kind: 'artifact-md',
    title: label || absPath.split('/').pop() || 'document.md',
    name: absPath.split('/').pop() || 'document.md',
    url: '',
    downloadUrl: '',
    loading: true,
    error: '',
    content: '',
  };
  state.modal = modal;
  draw();
  try {
    const data = await api(`/app/api/artifact-text?path=${encodeURIComponent(absPath)}`);
    modal.name = data.name || modal.name;
    modal.url = data.url || '';
    modal.downloadUrl = data.downloadUrl || '';
    modal.content = data.content || '';
    modal.loading = false;
    draw();
  } catch (err) {
    modal.loading = false;
    modal.error = err?.message || 'Файл недоступен';
    draw();
  }
}

function openAskQuestionModal(qPayload) {
  if (!qPayload || !Array.isArray(qPayload.questions) || !qPayload.questions.length) return;
  const answers = qPayload.questions.map((q) => (q.multiSelect ? [] : ''));
  const others = qPayload.questions.map(() => '');
  state.modal = {
    kind: 'ask-question',
    id: qPayload.id || '',
    questions: qPayload.questions,
    answers,
    others,
  };
  draw();
}

function getQueueForSession(key) {
  if (!key) return [];
  const list = state.queuedBySession[key];
  return Array.isArray(list) ? list : [];
}

function enqueueComposerMessage() {
  if (!state.activeKey || isSelfChatActive()) return;
  if (state.pendingAttachments.some((a) => a.status === 'uploading')) {
    showNotice('Дождись окончания загрузки файлов…');
    return;
  }
  const text = state.composerText.trim();
  const readyAtts = state.pendingAttachments.filter((a) => a.status === 'ready' && a.relPath);
  if (!text && !readyAtts.length) {
    showNotice('Введи текст или прикрепи файл');
    setTimeout(() => frame.focus('composer'), 0);
    return;
  }
  const key = state.activeKey;
  if (!Array.isArray(state.queuedBySession[key])) state.queuedBySession[key] = [];
  state.queuedBySession[key].push({
    id: 'q_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    text,
    attachments: readyAtts.map((a) => ({ ...a })),
    files: readyAtts.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime, size: a.size, url: a.url, downloadUrl: a.downloadUrl })),
    createdAt: Date.now(),
  });
  state.composerText = '';
  state.composerClearFlag = true;
  state.pendingAttachments = [];
  playSfx('send');
  draw();
  frame.scrollToBottom('scroll-messages');
  setTimeout(() => frame.focus('composer'), 0);
}

async function sendNowFromComposer() {
  if (!state.activeKey || isSelfChatActive()) return;
  if (state.pendingAttachments.some((a) => a.status === 'uploading')) {
    showNotice('Дождись окончания загрузки файлов…');
    return;
  }
  const text = state.composerText.trim();
  const readyAtts = state.pendingAttachments.filter((a) => a.status === 'ready' && a.relPath);
  const key = state.activeKey;
  if (!text && !readyAtts.length) {
    if (getQueueForSession(key).length > 0) {
      await abortRun({ skipHistoryRefresh: true });
      await flushQueueForSession(key);
    } else {
      showNotice('Введи текст или прикрепи файл');
      setTimeout(() => frame.focus('composer'), 0);
    }
    return;
  }
  state.composerText = '';
  state.composerClearFlag = true;
  state.pendingAttachments = [];
  await abortRun({ skipHistoryRefresh: true });
  await sendMessage(text, {
    attachments: readyAtts,
    files: readyAtts.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime, size: a.size, url: a.url, downloadUrl: a.downloadUrl })),
  });
}

async function sendQueuedItemNow(sessionKey, qId) {
  const list = getQueueForSession(sessionKey);
  const idx = list.findIndex((x) => x.id === qId);
  if (idx < 0) return;
  const [item] = list.splice(idx, 1);
  if (!list.length) delete state.queuedBySession[sessionKey];
  draw();
  if (state.activeKey === sessionKey) {
    if (state.streamingRunId) {
      await abortRun({ skipHistoryRefresh: true });
    }
    await sendMessage(item.text, { attachments: item.attachments, files: item.files });
  }
}

function restoreQueuedItemToComposer(sessionKey, qId) {
  const list = getQueueForSession(sessionKey);
  const idx = list.findIndex((x) => x.id === qId);
  if (idx < 0) return;
  const [item] = list.splice(idx, 1);
  if (!list.length) delete state.queuedBySession[sessionKey];
  if (item.text) {
    state.composerText = state.composerText.trim()
      ? `${state.composerText.trim()}\n\n${item.text}`
      : item.text;
    state.composerClearFlag = false;
  }
  if (Array.isArray(item.attachments) && item.attachments.length) {
    const existing = new Set(state.pendingAttachments.map((a) => a.relPath));
    for (const att of item.attachments) {
      if (att.relPath && !existing.has(att.relPath)) {
        state.pendingAttachments.push({ ...att, status: 'ready' });
      }
    }
  }
  draw();
  setTimeout(() => frame.focus('composer'), 0);
}

function removeQueuedItem(sessionKey, qId) {
  const list = getQueueForSession(sessionKey);
  const next = list.filter((x) => x.id !== qId);
  if (next.length) state.queuedBySession[sessionKey] = next;
  else delete state.queuedBySession[sessionKey];
  draw();
}

const flushingQueues = new Set();
async function flushQueueForSession(sessionKey) {
  if (!sessionKey || flushingQueues.has(sessionKey)) return false;
  const list = getQueueForSession(sessionKey);
  if (!list.length) return false;
  flushingQueues.add(sessionKey);
  const batch = list.splice(0, list.length);
  delete state.queuedBySession[sessionKey];
  const combinedText = batch.map((x) => x.text).filter(Boolean).join('\n\n');
  const combinedAtts = batch.flatMap((x) => x.attachments || []);
  const combinedFiles = batch.flatMap((x) => x.files || []);
  try {
    if (state.activeKey === sessionKey) {
      await sendMessage(combinedText, { attachments: combinedAtts, files: combinedFiles });
    } else {
      const targetSess = state.sessions.find((s) => s.key === sessionKey);
      const deliver = Boolean(targetSess && targetSess.source === 'telegram' && state.mirrorTelegram);
      await api('/app/api/sessions/send', {
        method: 'POST',
        body: JSON.stringify({
          sessionKey,
          sessionTitle: targetSess?.title || '',
          message: combinedText,
          attachments: combinedAtts.map((a) => ({ relPath: a.relPath, mime: a.mime })),
          thinking: targetSess?.thinkingLevel || undefined,
          deliver,
        }),
      });
      refreshSessions().catch(() => {});
    }
    return true;
  } catch (err) {
    // Put batch back at the front if sending failed
    state.queuedBySession[sessionKey] = [...batch, ...getQueueForSession(sessionKey)];
    showNotice('Ошибка отправки очереди: ' + err.message);
    draw();
    return false;
  } finally {
    flushingQueues.delete(sessionKey);
  }
}

async function sendMessage(overrideText = null, opts = null) {
  if (!state.activeKey || state.streamingRunId) return;
  const isOverride = typeof overrideText === 'string';
  const text = (isOverride ? overrideText : state.composerText).trim();
  if (!isOverride && /^\/artifact\b/i.test(text)) {
    state.composerText = '';
    state.composerClearFlag = true;
    let latestArt = null;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const arts = state.messages[i]?.artifacts;
      if (Array.isArray(arts) && arts.length) {
        latestArt = arts[arts.length - 1];
        break;
      }
    }
    if (latestArt) {
      openMarkdownArtifactModal(latestArt);
    } else {
      showNotice('В этом диалоге пока нет .md-артефактов');
      draw();
    }
    return;
  }
  if (!isOverride && state.pendingAttachments.some((a) => a.status === 'uploading')) {
    showNotice('Дождись окончания загрузки файлов…');
    return;
  }
  const readyAtts = Array.isArray(opts?.attachments)
    ? opts.attachments.filter((a) => a && a.relPath)
    : isOverride
      ? []
      : state.pendingAttachments.filter((a) => a.status === 'ready' && a.relPath);
  const displayFiles = Array.isArray(opts?.files)
    ? opts.files
    : readyAtts.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime, size: a.size, url: a.url, downloadUrl: a.downloadUrl }));
  if (!text && !readyAtts.length) return;

  if (isSelfChatActive()) {
    if (!isOverride) {
      state.composerText = '';
      state.composerClearFlag = true;
      state.pendingAttachments = [];
    }
    const optimistic = {
      role: 'user',
      text,
      entryId: null,
      files: readyAtts.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime, size: a.size, url: a.url, downloadUrl: a.downloadUrl })),
      timestamp: Date.now(),
    };
    state.messages.push(optimistic);
    playSfx('send');
    draw();
    frame.scrollToBottom('scroll-messages');
    try {
      const res = await api('/app/api/sessions/send', {
        method: 'POST',
        body: JSON.stringify({
          sessionKey: state.activeKey,
          sessionTitle: 'Самочат',
          message: text,
          attachments: readyAtts.map((a) => ({ relPath: a.relPath, mime: a.mime })),
        }),
      });
      if (res?.message?.entryId) {
        const dupIdx = state.messages.findIndex((m) => m !== optimistic && m.entryId === res.message.entryId);
        if (dupIdx >= 0) {
          state.messages = state.messages.filter((m) => m !== optimistic);
        } else {
          optimistic.entryId = res.message.entryId;
          optimistic.timestamp = res.message.timestamp || optimistic.timestamp;
          if (res.message.files) optimistic.files = res.message.files;
        }
        draw();
      }
    } catch (err) {
      state.messages = state.messages.filter((m) => m !== optimistic);
      showNotice('Ошибка отправки: ' + err.message);
      draw();
    }
    return;
  }

  const s = activeSession();
  const deliver = Boolean(s && s.source === 'telegram' && state.mirrorTelegram);
  const thinkOpts = activeThinkingOptions();
  const thinking = thinkOpts.length ? (thinkOpts.includes(state.thinking) ? state.thinking : thinkOpts[0]) : undefined;

  if (!isOverride) {
    state.composerText = '';
    state.composerClearFlag = true;
    state.pendingAttachments = [];
  }
  state.pendingQuestion = null;
  state.messages.push({
    role: 'user',
    text,
    files: displayFiles,
    timestamp: Date.now(),
  });
  state.streamingRunId = 'pending';
  state.streamingText = '';
  state.streamingSteps = [];
  state.activeTools = [];
  startStreamWatchdog();
  playSfx('send');
  draw();
  frame.scrollToBottom('scroll-messages');

  try {
    const res = await api('/app/api/sessions/send', {
      method: 'POST',
      body: JSON.stringify({
        sessionKey: state.activeKey,
        sessionTitle: s?.title || '',
        message: text,
        attachments: readyAtts.map((a) => ({ relPath: a.relPath, mime: a.mime })),
        thinking,
        deliver,
      }),
    });
    state.streamingRunId = res.runId || 'active';
    state.lastStreamEventAt = Date.now();
    draw();
  } catch (err) {
    stopStreamWatchdog();
    state.streamingRunId = null;
    state.messages.push({ role: 'assistant', text: `Ошибка отправки: ${err.message}` });
    draw();
    frame.scrollToBottom('scroll-messages');
  }
}

async function abortRun({ skipHistoryRefresh = false } = {}) {
  if (!state.activeKey || !state.streamingRunId) return;
  const prevRunId = state.streamingRunId;
  stopStreamWatchdog();
  state.streamingRunId = null;
  state.streamingText = '';
  state.streamingSteps = [];
  state.pendingQuestion = null;
  state.activeTools = [];
  draw();
  try {
    await api('/app/api/sessions/abort', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, runId: prevRunId === 'pending' ? undefined : prevRunId }),
    });
  } catch {}
  if (skipHistoryRefresh) {
    await new Promise((r) => setTimeout(r, 120));
    return;
  }
  await refreshActiveHistory(true);
}

function extractText(msg) {
  if (!msg) return '';
  if (typeof msg === 'string') return msg;
  if (typeof msg.text === 'string') return msg.text;
  if (Array.isArray(msg.content)) {
    return msg.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  }
  return '';
}

async function handleStreamEvent(eventName, rawData) {
  try {
    const p = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    if (!p || typeof p !== 'object') return;
    if (eventName === 'selfchat') {
      if (p.sessionKey !== state.activeKey) return;
      const stickBottom = state.screen === 'main' && frame.isNearBottom('scroll-messages');
      if (p.action === 'append' && p.message) {
        const eid = p.message.entryId;
        if (eid && state.messages.some((m) => m.entryId === eid)) return;
        const optIdx = state.messages.findIndex(
          (m) => !m.entryId && m.role === 'user' && m.text === p.message.text && Math.abs((m.timestamp || 0) - (p.message.timestamp || 0)) < 10_000
        );
        if (optIdx >= 0) {
          state.messages[optIdx] = p.message;
        } else {
          state.messages.push(p.message);
        }
        draw();
        if (stickBottom) frame.scrollToBottom('scroll-messages');
      } else if (p.action === 'delete' && p.entryId) {
        state.messages = state.messages.filter((m) => m.entryId !== p.entryId);
        draw();
      }
      return;
    }
    if (eventName === 'steps') {
      if (p.sessionKey !== state.activeKey) return;
      state.lastStreamEventAt = Date.now();
      state.streamingSteps = Array.isArray(p.steps) ? p.steps : [];
      draw();
      return;
    }
    if (eventName === 'question') {
      if (p.sessionKey !== state.activeKey || !p.question?.questions?.length) return;
      state.pendingQuestion = p.question;
      playSfx('approval');
      openAskQuestionModal(p.question);
      return;
    }
    if (eventName === 'tool') {
      if (p.sessionKey !== state.activeKey) return;
      state.lastStreamEventAt = Date.now();
      const name = p.data?.name || p.data?.tool;
      if (name && !state.activeTools.includes(name)) {
        state.activeTools.push(name);
        draw();
      }
      return;
    }
    if (eventName === 'chat') {
      if (p.sessionKey !== state.activeKey) {
        if (p.state === 'final') {
          playSfx('reply');
          const preview = extractText(p.message).replace(/\s+/g, ' ').trim().slice(0, 140) || 'Новый ответ от Курису';
          notifyUser('Amadeus · Курису ответила', preview);
          if (getQueueForSession(p.sessionKey).length) {
            flushQueueForSession(p.sessionKey).catch(() => {});
          }
        }
        refreshSessions().catch(() => {});
        return;
      }
      state.lastStreamEventAt = Date.now();
      const stickBottom = state.screen === 'main' && frame.isNearBottom('scroll-messages');
      if (p.state === 'delta') {
        if (p.runId && state.streamingRunId && state.streamingRunId !== 'pending' && state.streamingRunId !== 'active' && p.runId !== state.streamingRunId) {
          return;
        }
        state.streamingRunId = p.runId || state.streamingRunId || 'active';
        const t = extractText(p.message);
        if (t) state.streamingText = t;
        draw();
        if (stickBottom) frame.scrollToBottom('scroll-messages');
      } else if (p.state === 'final' || p.state === 'aborted' || p.state === 'error') {
        if (p.state === 'aborted' && state.streamingRunId === 'pending') return;
        if (p.runId && state.streamingRunId && state.streamingRunId !== 'pending' && state.streamingRunId !== 'active' && p.runId !== state.streamingRunId) {
          return;
        }
        stopStreamWatchdog();
        state.streamingRunId = null;
        state.streamingText = '';
        state.activeTools = [];
        if (p.state === 'final') {
          playSfx('reply');
          const preview = extractText(p.message).replace(/\s+/g, ' ').trim().slice(0, 140) || 'Ответ готов';
          notifyUser('Amadeus · Курису ответила', preview);
        } else {
          playSfx('error');
        }
        if (p.state === 'error' && p.errorMessage) showNotice('Ошибка: ' + p.errorMessage);
        if (state.activeKey) {
          api('/app/api/sessions/read', { method: 'POST', body: JSON.stringify({ sessionKey: state.activeKey }) }).catch(() => {});
        }
        await refreshActiveHistory(true);
        refreshSessions().catch(() => {});
        if (p.state === 'final' && getQueueForSession(p.sessionKey).length) {
          await flushQueueForSession(p.sessionKey);
        }
      }
    }
  } catch {}
}

function connectSSE() {
  // Desktop Wails app streams SSE directly from Go via runtime.EventsEmit("amadeus:sse")
  // (bypasses Wails AssetServer's buffered HTTP ResponseWriter!).
  if (getNative() && window.runtime?.EventsOn) {
    if (!state.nativeSseWired) {
      state.nativeSseWired = true;
      window.runtime.EventsOn('amadeus:sse', (msg) => {
        if (!state.authed) return;
        if (msg && msg.event) handleStreamEvent(msg.event, msg.data);
      });
    }
    return;
  }
  if (state.es) state.es.close();
  const es = new EventSource('/app/api/events', { withCredentials: true });
  state.es = es;
  es.addEventListener('tool', (ev) => handleStreamEvent('tool', ev.data));
  es.addEventListener('chat', (ev) => handleStreamEvent('chat', ev.data));
  es.addEventListener('steps', (ev) => handleStreamEvent('steps', ev.data));
  es.addEventListener('question', (ev) => handleStreamEvent('question', ev.data));
  es.addEventListener('selfchat', (ev) => handleStreamEvent('selfchat', ev.data));
}

function wireWindowEdgeGrips() {
  let activeEdge = null;
  let rafPending = false;
  document.querySelectorAll('.win-edge').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const native = getNative();
      if (!native || state.maximized) return;
      e.preventDefault();
      activeEdge = el.dataset.edge;
      el.setPointerCapture(e.pointerId);
      native.beginResize(activeEdge);
    });
    el.addEventListener('pointermove', () => {
      if (!activeEdge || rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        if (activeEdge) getNative()?.updateResize();
      });
    });
    const finish = () => {
      if (!activeEdge) return;
      activeEdge = null;
      getNative()?.endResize();
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    el.addEventListener('lostpointercapture', finish);
  });
}

window.addEventListener('paste', (e) => {
  if (state.screen !== 'main' || !state.authed || state.modal) return;
  const cd = e.clipboardData;
  if (!cd) return;
  const files = [];
  if (cd.files && cd.files.length) {
    for (const f of cd.files) files.push(f);
  } else if (cd.items) {
    for (const it of cd.items) {
      if (it.kind === 'file') {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (!files.length) return;
  e.preventDefault();
  const target = state.rightView === 'artifacts' && state.artifactsTab === 'storage' ? 'storage' : 'chat';
  handleIncomingFiles(files, target);
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (state.screen !== 'main' || !state.authed) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  dragDepth++;
  if (!state.dragOver) {
    state.dragOver = true;
    draw();
  }
});
window.addEventListener('dragover', (e) => {
  if (state.screen !== 'main' || !state.authed) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', () => {
  if (dragDepth > 0) dragDepth--;
  if (dragDepth === 0 && state.dragOver) {
    state.dragOver = false;
    draw();
  }
});
window.addEventListener('drop', (e) => {
  dragDepth = 0;
  if (state.dragOver) {
    state.dragOver = false;
    draw();
  }
  if (state.screen !== 'main' || !state.authed) return;
  const files = Array.from(e.dataTransfer?.files || []);
  if (!files.length) return;
  e.preventDefault();
  const target = state.rightView === 'artifacts' && state.artifactsTab === 'storage' ? 'storage' : 'chat';
  handleIncomingFiles(files, target);
});

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      stepFontSize(1);
      return;
    }
    if (e.key === '-') {
      e.preventDefault();
      stepFontSize(-1);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      applyFontSize(DEFAULT_FONT_SIZE);
      return;
    }
  }
  if (state.screen === 'splash' && !state.modal && (e.key === 'Enter' || e.key === ' ')) {
    const active = document.activeElement;
    if (active && active.tagName === 'BUTTON') return;
    e.preventDefault();
    enterWorkspace();
    return;
  }
  if (e.key === 'Escape' && state.modal) {
    e.preventDefault();
    if (state.modal.kind === 'approval') getNative()?.respondApproval(state.modal.id, 'deny');
    state.modal = null;
    draw();
  }
});

async function syncWindowMaximized() {
  const native = getNative();
  if (!native) return;
  try {
    const next = Boolean(await native.isMaximized());
    if (next !== state.maximized) {
      state.maximized = next;
      updateResizeHandlesVisibility();
      draw();
    }
  } catch {}
}

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const next = computeGridSize();
    if (next.cols !== state.cols || next.rows !== state.rows) {
      state.cols = next.cols;
      state.rows = next.rows;
      frame.resizeGrid(state.cols, state.rows);
      draw();
    }
    syncWindowMaximized();
  }, 40);
});
window.addEventListener('pointerup', () => setTimeout(syncWindowMaximized, 80), { passive: true });
window.addEventListener('focus', () => setTimeout(syncWindowMaximized, 80), { passive: true });

let lastAnim = 0;
function animTick(now) {
  requestAnimationFrame(animTick);
  if (document.hidden || state.screen !== 'splash') return;
  if (now - lastAnim < 50) return;
  lastAnim = now;
  frame.repaint();
}

async function loadAuthenticatedData({ epoch = state.authEpoch, openWorkspaceIfPending = true } = {}) {
  const native = getNative();
  const meRes = await api('/app/api/me');
  if (epoch !== state.authEpoch) return false;
  state.authed = true;
  state.authChecking = false;
  state.me = meRes;
  if (state.me.thinkingDefault) state.thinking = state.me.thinkingDefault;
  if (!native && state.me.folder?.connected) {
    state.pcMount = {
      connected: true,
      name: state.me.folder.name,
      deviceLabel: state.me.folder.deviceLabel || '',
    };
  }
  if (state.modal?.kind === 'login-code') {
    state.modal = null;
  }
  const shouldEnter = openWorkspaceIfPending && state.pendingEnter;
  state.pendingEnter = false;
  if (shouldEnter) {
    enterWorkspace();
  } else {
    draw();
  }

  connectSSE();
  api('/app/api/models')
    .then((modelsRes) => {
      if (epoch !== state.authEpoch || !state.authed) return;
      state.models = modelsRes.models || [];
      state.defaultModel = modelsRes.defaultModel || '';
      draw();
    })
    .catch(() => {});

  try {
    await refreshSessions();
    if (epoch !== state.authEpoch || !state.authed) return true;
    if (state.sessions.length && !state.activeKey) {
      await selectSession(state.sessions[0].key);
    }
  } catch {}
  return true;
}

function finishUnauthenticatedCheck(epoch) {
  if (epoch !== state.authEpoch) return;
  state.authed = false;
  state.authChecking = false;
  if (state.pendingEnter) {
    state.pendingEnter = false;
    enterWorkspace();
  } else {
    draw();
  }
}

async function init() {
  await frame.fontReady;
  if (state.fontId !== 'pt-mono') {
    applyFontFamily(state.fontId, { persist: false, repaint: false });
  }
  wireWindowEdgeGrips();

  const native = getNative();
  let desktopHasAuth = true;
  if (native) {
    try {
      state.platform = (await native.getPlatform()) || 'windows';
      state.maximized = Boolean(await native.isMaximized());
      desktopHasAuth = Boolean(await native.hasAuth());
    } catch {
      state.platform = 'windows';
    }
    updateResizeHandlesVisibility();
    syncMinWindowSize();
    native.getFolderStatus().then(updatePcStatus).catch(() => {});
    window.runtime?.EventsOn('amadeus:folder', (st) => updatePcStatus(st));
    window.runtime?.EventsOn('amadeus:approval', (req) => {
      if (activeSession()?.autoApprove) {
        native.respondApproval(req.id, 'once');
        showNotice(`Автоапрув: ${fitText(req.command || '', 48, true)}`);
        return;
      }
      state.screen = 'main';
      state.modal = { kind: 'approval', id: req.id, root: req.root, command: req.command };
      playSfx('approval');
      notifyUser('Amadeus · запрос подтверждения', `Курису хочет выполнить: ${req.command || ''}`);
      draw();
    });
  } else {
    state.platform = 'web';
  }

  const epoch = state.authEpoch;
  if (native && !desktopHasAuth) {
    state.authed = false;
    state.authChecking = false;
  }

  draw();
  requestAnimationFrame(animTick);

  window.AmadeusKAS1?.loadReel().catch(() => {});
  startMidiIfWanted();

  if (native && !desktopHasAuth) {
    return;
  }

  try {
    await loadAuthenticatedData({ epoch });
  } catch (err) {
    if (epoch !== state.authEpoch) return;
    if (err?.status === 401 && native?.ensureAuth) {
      try {
        await native.ensureAuth();
        if (epoch !== state.authEpoch) return;
        await loadAuthenticatedData({ epoch });
        return;
      } catch {
        finishUnauthenticatedCheck(epoch);
        return;
      }
    }
    if (err?.status === 401) {
      finishUnauthenticatedCheck(epoch);
      return;
    }
    state.authChecking = false;
    state.pendingEnter = false;
    draw();
    showNotice('Ошибка загрузки: ' + err.message, 10000);
  }
}

init();
