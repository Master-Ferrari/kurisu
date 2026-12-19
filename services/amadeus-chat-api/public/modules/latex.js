// Pure LaTeX parsing helpers and Unicode converter for inline math ($...$, \(...\))
// and plain-text fallback (table sizing, search, offline).

const SUPERSCRIPT_MAP = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴',
  '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  'a': 'ᵃ', 'b': 'ᵇ', 'c': 'ᶜ', 'd': 'ᵈ', 'e': 'ᵉ', 'f': 'ᶠ',
  'g': 'ᵍ', 'h': 'ʰ', 'i': 'ⁱ', 'j': 'ʲ', 'k': 'ᵏ', 'l': 'ˡ',
  'm': 'ᵐ', 'n': 'ⁿ', 'o': 'ᵒ', 'p': 'ᵖ', 'r': 'ʳ', 's': 'ˢ',
  't': 'ᵗ', 'u': 'ᵘ', 'v': 'ᵛ', 'w': 'ʷ', 'x': 'ˣ', 'y': 'ʸ', 'z': 'ᶻ',
  'A': 'ᴬ', 'B': 'ᴮ', 'D': 'ᴰ', 'E': 'ᴱ', 'G': 'ᴳ', 'H': 'ᴴ',
  'I': 'ᴵ', 'J': 'ᴶ', 'K': 'ᴷ', 'L': 'ᴸ', 'M': 'ᴹ', 'N': 'ᴺ',
  'O': 'ᴼ', 'P': 'ᴾ', 'R': 'ᴿ', 'T': 'ᵀ', 'U': 'ᵁ', 'V': 'ⱽ', 'W': 'ᵂ',
  'α': 'ᵅ', 'β': 'ᵝ', 'γ': 'ᵞ', 'δ': 'ᵟ', 'ε': 'ᵋ', 'θ': 'ᶿ',
  'ι': 'ᶥ', 'φ': 'ᵠ', 'χ': 'ᵡ',
};

const SUBSCRIPT_MAP = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄',
  '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎',
  'a': 'ₐ', 'e': 'ₑ', 'h': 'ₕ', 'i': 'ᵢ', 'j': 'ⱼ', 'k': 'ₖ',
  'l': 'ₗ', 'm': 'ₘ', 'n': 'ₙ', 'o': 'ₒ', 'p': 'ₚ', 'r': 'ᵣ',
  's': 'ₛ', 't': 'ₜ', 'u': 'ᵤ', 'v': 'ᵥ', 'x': 'ₓ',
  'β': 'ᵦ', 'γ': 'ᵧ', 'ρ': 'ᵨ', 'φ': 'ᵩ', 'χ': 'ᵪ',
};

const BLACKBOARD_MAP = {
  C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ',
  c: 'ℂ', h: 'ℍ', n: 'ℕ', p: 'ℙ', q: 'ℚ', r: 'ℝ', z: 'ℤ',
};

const COMBINING_ACCENTS = {
  bar: '\u0304',
  overline: '\u0304',
  hat: '\u0302',
  widehat: '\u0302',
  tilde: '\u0303',
  widetilde: '\u0303',
  vec: '\u20D7',
  dot: '\u0307',
  ddot: '\u0308',
  acute: '\u0301',
  grave: '\u0300',
  check: '\u030C',
  breve: '\u0306',
};

const TEXT_COMMANDS = new Set([
  'text', 'textrm', 'textsf', 'texttt', 'textbf', 'textit',
  'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'mathcal', 'mathfrak',
  'boldsymbol', 'bm', 'operatorname', 'mbox', 'hbox', 'rm', 'bf', 'it', 'sf', 'tt',
]);

const STRIP_COMMANDS = new Set([
  'left', 'right', 'middle',
  'big', 'Big', 'bigg', 'Bigg',
  'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr', 'Biggl', 'Biggr',
  'bigm', 'Bigm', 'biggm', 'Biggm',
  'limits', 'nolimits', 'displaystyle', 'textstyle', 'scriptstyle', 'scriptscriptstyle',
  'phantom', 'vphantom', 'hphantom', 'notag', 'nonumber',
]);

const SPACE_COMMANDS = new Set([
  ',', ':', ';', ' ', 'quad', 'qquad', 'enspace', 'thinspace', 'medspace', 'thickspace', 'enskip',
]);

const FUNCTION_COMMANDS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc',
  'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh', 'coth',
  'log', 'ln', 'lg', 'exp', 'lim', 'limsup', 'liminf',
  'sup', 'inf', 'max', 'min', 'arg', 'argmin', 'argmax',
  'det', 'dim', 'ker', 'deg', 'gcd', 'lcm', 'hom', 'Pr', 'mod', 'bmod',
]);

const SYMBOL_MAP = {
  // Greek lowercase
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ',
  epsilon: 'ϵ', varepsilon: 'ε', zeta: 'ζ', eta: 'η',
  theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', varkappa: 'ϰ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο',
  pi: 'π', varpi: 'ϖ', rho: 'ρ', varrho: 'ϱ',
  sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ',
  phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  // Greek uppercase
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ',
  Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ',
  Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  // Relations
  le: '≤', leq: '≤', leqq: '≦', ge: '≥', geq: '≥', geqq: '≧',
  ne: '≠', neq: '≠', approx: '≈', equiv: '≡', cong: '≅',
  sim: '∼', simeq: '≃', propto: '∝', asymp: '≍', doteq: '≐',
  ll: '≪', gg: '≫', prec: '≺', succ: '≻', preceq: '≼', succeq: '≽',
  subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇',
  nsubseteq: '⊈', nsupseteq: '⊉', subsetneq: '⊊', supsetneq: '⊋',
  in: '∈', notin: '∉', ni: '∋', owns: '∋',
  mid: '∣', nmid: '∤', parallel: '∥', perp: '⊥',
  // Operators
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓',
  ast: '∗', star: '⋆', circ: '∘', bullet: '•',
  oplus: '⊕', ominus: '⊖', otimes: '⊗', oslash: '⊘', odot: '⊙',
  cup: '∪', cap: '∩', bigcup: '⋃', bigcap: '⋂', setminus: '∖', smallsetminus: '∖',
  wedge: '∧', land: '∧', vee: '∨', lor: '∨', bigwedge: '⋀', bigvee: '⋁',
  neg: '¬', lnot: '¬',
  // Big operators & calculus
  sum: '∑', prod: '∏', coprod: '∐',
  int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  partial: '∂', nabla: '∇', infty: '∞',
  // Logic & sets
  forall: '∀', exists: '∃', nexists: '∄',
  emptyset: '∅', varnothing: '∅',
  therefore: '∴', because: '∵',
  top: '⊤', bot: '⊥', vdash: '⊢', dashv: '⊣', models: '⊨',
  // Arrows
  to: '→', rightarrow: '→', gets: '←', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', implies: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⇔',
  longleftarrow: '⟵', longrightarrow: '⟶', longleftrightarrow: '⟷',
  Longleftarrow: '⟸', Longrightarrow: '⟹', Longleftrightarrow: '⟺',
  mapsto: '↦', longmapsto: '⟼', hookrightarrow: '↪', hookleftarrow: '↩',
  uparrow: '↑', downarrow: '↓', updownarrow: '↕',
  Uparrow: '⇑', Downarrow: '⇓', Updownarrow: '⇕',
  nearrow: '↗', searrow: '↘', swarrow: '↙', nwarrow: '↖',
  // Dots & delimiters
  ldots: '…', dots: '…', dotsc: '…', dotsb: '⋯', dotsm: '⋯', dotsi: '⋯',
  cdots: '⋯', vdots: '⋮', ddots: '⋱',
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  lvert: '|', rvert: '|', lVert: '‖', rVert: '‖', vert: '|', Vert: '‖',
  backslash: '\\',
  // Misc
  degree: '°', angle: '∠', measuredangle: '∡', triangle: '△',
  square: '□', Box: '□', diamond: '◇', lozenge: '◊',
  checkmark: '✓', dagger: '†', ddagger: '‡',
  ell: 'ℓ', hbar: 'ℏ', aleph: 'ℵ', beth: 'ℶ',
  Re: 'ℜ', Im: 'ℑ', wp: '℘', prime: '′',
  sharp: '♯', flat: '♭', natural: '♮',
  colon: ':',
};

function stripLatexComments(src) {
  const lines = String(src || '').split('\n');
  return lines.map((line) => {
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\') { i++; continue; }
      if (line[i] === '%') return line.slice(0, i);
    }
    return line;
  }).join('\n');
}

function skipWs(s, i) {
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++;
  return i;
}

function readBraced(s, start) {
  let i = skipWs(s, start);
  if (s[i] !== '{') return null;
  let depth = 0;
  let j = i;
  while (j < s.length) {
    if (s[j] === '\\' && j + 1 < s.length) { j += 2; continue; }
    if (s[j] === '{') depth++;
    else if (s[j] === '}') {
      depth--;
      if (depth === 0) return { content: s.slice(i + 1, j), next: j + 1 };
    }
    j++;
  }
  return { content: s.slice(i + 1), next: s.length };
}

function readBracketed(s, start) {
  let i = skipWs(s, start);
  if (s[i] !== '[') return null;
  let depth = 0;
  let j = i;
  while (j < s.length) {
    if (s[j] === '\\' && j + 1 < s.length) { j += 2; continue; }
    if (s[j] === '[') depth++;
    else if (s[j] === ']') {
      depth--;
      if (depth === 0) return { content: s.slice(i + 1, j), next: j + 1 };
    }
    j++;
  }
  return null;
}

function readArg(s, start) {
  const i = skipWs(s, start);
  if (i >= s.length) return { content: '', next: i };
  if (s[i] === '{') return readBraced(s, i);
  if (s[i] === '\\') {
    const m = s.slice(i + 1).match(/^([a-zA-Z]+|.)/);
    if (m) return { content: '\\' + m[1], next: i + 1 + m[1].length };
  }
  return { content: s[i], next: i + 1 };
}

function mapScript(str, table) {
  const clean = str.trim();
  if (!clean) return null;
  let out = '';
  for (const ch of clean) {
    if (ch === ' ') continue;
    const mapped = table[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

function needsFracParens(expr) {
  const t = expr.trim();
  if (t.length <= 1) return false;
  // Already wrapped in a single matching (...) pair
  if (t.startsWith('(') && t.endsWith(')')) {
    let d = 0;
    let wrapsAll = true;
    for (let i = 0; i < t.length - 1; i++) {
      if (t[i] === '(') d++;
      else if (t[i] === ')') d--;
      if (d === 0) { wrapsAll = false; break; }
    }
    if (wrapsAll) return false;
  }
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ' +-−*/=<>≤≥≠≈,'.includes(ch)) return true;
  }
  return false;
}

function convertTextArg(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if ('_%$&#{}'.includes(next)) {
        out += next;
        i += 2;
        continue;
      }
      if (next === ' ' || next === ',' || next === ';' || next === ':') {
        out += ' ';
        i += 2;
        continue;
      }
      const m = raw.slice(i + 1).match(/^([a-zA-Z]+)/);
      if (m) {
        const cmd = m[1];
        if (SYMBOL_MAP[cmd]) {
          out += SYMBOL_MAP[cmd];
          i += 1 + cmd.length;
          continue;
        }
      }
    }
    if (raw[i] === '{' || raw[i] === '}') {
      i++;
      continue;
    }
    out += raw[i];
    i++;
  }
  return out;
}

function convertEnv(envName, body) {
  const name = envName.replace(/\*$/, '');
  const rows = body
    .split(/\\\\(?:\s*\[[^\]]*\])?/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (name === 'cases' || name === 'dcases' || name === 'rcases') {
    const renderedRows = rows.map((row) =>
      row.split('&').map((cell) => convertTex(cell.trim())).filter(Boolean).join(' ')
    );
    return `{ ${renderedRows.join('; ')} }`;
  }
  if (name === 'pmatrix' || name === 'bmatrix' || name === 'Bmatrix' || name === 'vmatrix' || name === 'Vmatrix' || name === 'matrix' || name === 'smallmatrix') {
    const open = name === 'pmatrix' ? '(' : name === 'bmatrix' ? '[' : name === 'Bmatrix' ? '{' : name === 'vmatrix' ? '|' : name === 'Vmatrix' ? '‖' : '[';
    const close = name === 'pmatrix' ? ')' : name === 'bmatrix' ? ']' : name === 'Bmatrix' ? '}' : name === 'vmatrix' ? '|' : name === 'Vmatrix' ? '‖' : ']';
    const renderedRows = rows.map((row) =>
      row.split('&').map((cell) => convertTex(cell.trim())).join(', ')
    );
    return `${open}${renderedRows.join('; ')}${close}`;
  }
  const renderedRows = rows.map((row) =>
    row.split('&').map((cell) => convertTex(cell.trim())).filter(Boolean).join(' ')
  );
  return renderedRows.join('; ');
}

function convertTex(raw) {
  const s = stripLatexComments(raw);
  let out = '';
  let i = 0;

  while (i < s.length) {
    const ch = s[i];

    // Collapse whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (out.length && !out.endsWith(' ')) out += ' ';
      i++;
      continue;
    }

    // Group {...}
    if (ch === '{') {
      const grp = readBraced(s, i);
      if (grp) {
        out += convertTex(grp.content);
        i = grp.next;
        continue;
      }
      i++;
      continue;
    }
    if (ch === '}') {
      i++;
      continue;
    }

    // Non-breaking space ~
    if (ch === '~') {
      if (out.length && !out.endsWith(' ')) out += ' ';
      i++;
      continue;
    }

    // Alignment tab &
    if (ch === '&') {
      if (out.length && !out.endsWith(' ')) out += ' ';
      i++;
      continue;
    }

    // Superscript ^
    if (ch === '^') {
      const arg = readArg(s, i + 1);
      const rendered = convertTex(arg.content).trim();
      const sup = mapScript(rendered, SUPERSCRIPT_MAP);
      if (sup) {
        out = out.trimEnd() + sup;
      } else if (rendered) {
        out = out.trimEnd() + (rendered.length === 1 ? `^${rendered}` : `^(${rendered})`);
      }
      i = arg.next;
      continue;
    }

    // Subscript _
    if (ch === '_') {
      const arg = readArg(s, i + 1);
      const rendered = convertTex(arg.content).trim();
      const sub = mapScript(rendered, SUBSCRIPT_MAP);
      if (sub) {
        out = out.trimEnd() + sub;
      } else if (rendered) {
        out = out.trimEnd() + (rendered.length === 1 ? `_${rendered}` : `_(${rendered})`);
      }
      i = arg.next;
      continue;
    }

    // Backslash command
    if (ch === '\\') {
      if (i + 1 >= s.length) { i++; continue; }
      const nextCh = s[i + 1];

      // Line break \\
      if (nextCh === '\\') {
        const opt = readBracketed(s, i + 2);
        out = out.trimEnd() + '; ';
        i = opt ? opt.next : i + 2;
        continue;
      }

      // Escaped single non-letter symbol
      if (!/[a-zA-Z]/.test(nextCh)) {
        if (nextCh === '!') { i += 2; continue; }
        if (SPACE_COMMANDS.has(nextCh)) {
          if (out.length && !out.endsWith(' ')) out += ' ';
          i += 2;
          continue;
        }
        if (nextCh === '|') { out += '‖'; i += 2; continue; }
        if ('{}_%$&#'.includes(nextCh)) { out += nextCh; i += 2; continue; }
        out += nextCh;
        i += 2;
        continue;
      }

      const cmdM = s.slice(i + 1).match(/^([a-zA-Z]+)/);
      const cmd = cmdM ? cmdM[1] : '';
      let afterCmd = i + 1 + cmd.length;

      // Environment \begin{...}...\end{...}
      if (cmd === 'begin') {
        const envArg = readBraced(s, afterCmd);
        if (envArg) {
          const envName = envArg.content.trim();
          const endToken = `\\end{${envName}}`;
          const endIdx = s.indexOf(endToken, envArg.next);
          if (endIdx >= 0) {
            const body = s.slice(envArg.next, endIdx);
            out += convertEnv(envName, body);
            i = endIdx + endToken.length;
            continue;
          }
        }
      }

      // Optional star (e.g. \operatorname*{...})
      const hasStar = s[afterCmd] === '*';
      if (hasStar && (cmd === 'operatorname' || cmd === 'text' || cmd === 'xrightarrow')) {
        afterCmd++;
      }

      // Strip sizing/layout commands
      if (STRIP_COMMANDS.has(cmd)) {
        // \left. and \right. emit invisible delimiter
        if (cmd === 'left' || cmd === 'right' || cmd === 'middle') {
          const afterWs = skipWs(s, afterCmd);
          if (s[afterWs] === '.') {
            i = afterWs + 1;
            continue;
          }
        }
        i = afterCmd;
        continue;
      }

      // Spacing commands
      if (SPACE_COMMANDS.has(cmd)) {
        if (out.length && !out.endsWith(' ')) out += ' ';
        i = afterCmd;
        continue;
      }

      // Fractions: \frac{a}{b}, \dfrac{a}{b}, \tfrac{a}{b}, \cfrac{a}{b}
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
        const numArg = readArg(s, afterCmd);
        const denArg = readArg(s, numArg.next);
        const num = convertTex(numArg.content).trim();
        const den = convertTex(denArg.content).trim();
        const nStr = needsFracParens(num) ? `(${num})` : num;
        const dStr = needsFracParens(den) ? `(${den})` : den;
        out += `${nStr}/${dStr}`;
        i = denArg.next;
        continue;
      }

      // Binomial: \binom{n}{k}
      if (cmd === 'binom' || cmd === 'dbinom' || cmd === 'tbinom') {
        const a1 = readArg(s, afterCmd);
        const a2 = readArg(s, a1.next);
        out += `C(${convertTex(a1.content).trim()}, ${convertTex(a2.content).trim()})`;
        i = a2.next;
        continue;
      }

      // Square root: \sqrt[n]{x}
      if (cmd === 'sqrt') {
        const deg = readBracketed(s, afterCmd);
        const radArg = readArg(s, deg ? deg.next : afterCmd);
        const rad = convertTex(radArg.content).trim();
        const degStr = deg ? (mapScript(convertTex(deg.content).trim(), SUPERSCRIPT_MAP) || `${convertTex(deg.content).trim()}`) : '';
        const body = rad.length <= 1 ? rad : `(${rad})`;
        out += `${degStr}√${body}`;
        i = radArg.next;
        continue;
      }

      // \pmod{n}
      if (cmd === 'pmod') {
        const arg = readArg(s, afterCmd);
        out += ` (mod ${convertTex(arg.content).trim()})`;
        i = arg.next;
        continue;
      }

      // \mathbb{R}
      if (cmd === 'mathbb') {
        const arg = readArg(s, afterCmd);
        const inner = convertTex(arg.content).trim();
        out += [...inner].map((c) => BLACKBOARD_MAP[c] || c).join('');
        i = arg.next;
        continue;
      }

      // Text / font wrappers
      if (TEXT_COMMANDS.has(cmd)) {
        const braced = readBraced(s, afterCmd);
        if (braced) {
          if (cmd === 'text' || cmd === 'textrm' || cmd === 'textsf' || cmd === 'texttt' || cmd === 'textbf' || cmd === 'textit' || cmd === 'mbox' || cmd === 'hbox' || cmd === 'operatorname') {
            out += convertTextArg(braced.content);
          } else {
            out += convertTex(braced.content);
          }
          i = braced.next;
          continue;
        }
        i = afterCmd;
        continue;
      }

      // Accents (\bar, \hat, \tilde, \vec, \dot, \ddot, \overline)
      if (COMBINING_ACCENTS[cmd]) {
        const arg = readArg(s, afterCmd);
        const inner = convertTex(arg.content).trim();
        if (inner.length === 1) {
          out += inner + COMBINING_ACCENTS[cmd];
        } else if (inner) {
          out += `${cmd}(${inner})`;
        }
        i = arg.next;
        continue;
      }

      // \not\in, \not=, \not\subset, etc.
      if (cmd === 'not') {
        const j = skipWs(s, afterCmd);
        if (s[j] === '=') { out += '≠'; i = j + 1; continue; }
        if (s.startsWith('\\in', j)) { out += '∉'; i = j + 3; continue; }
        if (s.startsWith('\\subset', j)) { out += '⊄'; i = j + 7; continue; }
        if (s.startsWith('\\equiv', j)) { out += '≢'; i = j + 6; continue; }
        out += '¬';
        i = afterCmd;
        continue;
      }

      // \color{...} or \textcolor{...}{...}
      if (cmd === 'color') {
        const cArg = readBraced(s, afterCmd);
        i = cArg ? cArg.next : afterCmd;
        continue;
      }
      if (cmd === 'textcolor') {
        const cArg = readBraced(s, afterCmd);
        const tArg = cArg ? readArg(s, cArg.next) : null;
        if (tArg) {
          out += convertTex(tArg.content);
          i = tArg.next;
          continue;
        }
      }

      // Known symbol
      if (SYMBOL_MAP[cmd]) {
        const sym = SYMBOL_MAP[cmd];
        // Add subtle spacing if glued directly to alphanumeric word on left
        if (/[a-zA-Z0-9а-яА-ЯёЁ]$/.test(out) && /^[≤≥≠≈≡∼≃∝∈∉⊂⊃⊆⊇⇒⇐⇔→←↔±×÷·∧∨∪∩]$/.test(sym)) {
          out += ' ';
        }
        out += sym;
        i = afterCmd;
        continue;
      }

      // Standard math function name
      if (FUNCTION_COMMANDS.has(cmd)) {
        if (/[a-zA-Z0-9а-яА-ЯёЁ]$/.test(out)) out += ' ';
        out += cmd;
        i = afterCmd;
        continue;
      }

      // Unknown macro: drop leading backslash to keep text readable
      out += cmd;
      i = afterCmd;
      continue;
    }

    // Plain character
    out += ch;
    i++;
  }

  return out
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+([,;:])/g, '$1')
    .trim();
}

export function latexToUnicode(tex) {
  return convertTex(String(tex || ''));
}

export function findClosingLatexParen(s, from) {
  for (let i = from; i < s.length - 1; i++) {
    if (s[i] === '\\' && s[i + 1] === '\\') { i++; continue; }
    if (s[i] === '\\' && s[i + 1] === ')') return i;
  }
  return -1;
}

/**
 * Matches inline $...$ or inline $$...$$ starting at index `start` (where s[start] === '$').
 * Follows Pandoc/GitHub rules to avoid false positives on currency like "$5 and $10".
 */
export function matchInlineDollarMath(s, start) {
  if (s[start] !== '$') return null;

  // Inline $$...$$ (single line)
  if (s[start + 1] === '$') {
    const close = s.indexOf('$$', start + 2);
    if (close > start + 2) {
      const tex = s.slice(start + 2, close).trim();
      if (tex && !tex.includes('\n')) {
        return { tex, nextIndex: close + 2 };
      }
    }
    return null;
  }

  // Single $...$ inline math
  if (start > 0 && /[0-9a-zA-Zа-яА-ЯёЁ$]/.test(s[start - 1])) return null;
  const first = s[start + 1];
  if (!first || first === ' ' || first === '\t' || first === '\n' || first === '$') return null;

  let j = start + 1;
  while (j < s.length) {
    if (s[j] === '\n') return null;
    if (s[j] === '\\' && j + 1 < s.length) { j += 2; continue; }
    if (s[j] === '$') {
      if (j > start + 1) {
        const prev = s[j - 1];
        const next = s[j + 1];
        if (prev !== ' ' && prev !== '\t' && (!next || !/[0-9]/.test(next))) {
          const tex = s.slice(start + 1, j);
          if (tex.trim()) return { tex, nextIndex: j + 1 };
        }
      }
      return null;
    }
    j++;
  }
  return null;
}

/**
 * Replaces inline LaTeX ($...$, $$...$$, \(...\)) outside backtick code spans with Unicode.
 * Used for plain-text width estimation (e.g. markdown tables).
 */
export function replaceInlineLatexToUnicode(raw) {
  const s = String(raw || '');
  if (!s.includes('$') && !s.includes('\\(')) return s;
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i) {
        out += s.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (s.startsWith('\\(', i)) {
      const end = findClosingLatexParen(s, i + 2);
      if (end > i + 2) {
        out += latexToUnicode(s.slice(i + 2, end));
        i = end + 2;
        continue;
      }
    }
    if (s[i] === '\\' && s[i + 1] === '$') {
      out += '$';
      i += 2;
      continue;
    }
    if (s[i] === '$') {
      const m = matchInlineDollarMath(s, i);
      if (m) {
        out += latexToUnicode(m.tex);
        i = m.nextIndex;
        continue;
      }
    }
    out += s[i];
    i++;
  }
  return out;
}

const FULL_LATEX_DOC_RE = /\\(?:documentclass|usepackage|begin\{document\})\b/;

export function isMathCodeFence(lang, body = '') {
  const low = String(lang || '').trim().toLowerCase();
  if (low === 'math') return true;
  if (low === 'latex' || low === 'tex') {
    return !FULL_LATEX_DOC_RE.test(String(body || ''));
  }
  return false;
}
