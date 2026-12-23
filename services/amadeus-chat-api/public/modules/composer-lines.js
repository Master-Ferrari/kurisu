// Move whole logical lines, preserving the selection's offsets within the block.
export function moveComposerLines(el, up) {
  const { value, selectionStart: start, selectionEnd: end, selectionDirection } = el;
  const first = value.slice(0, start).lastIndexOf('\n') + 1;
  // A selection ending at column zero excludes that next line.
  const lastBreak = value.indexOf('\n', end > start ? end - 1 : end);
  const last = lastBreak < 0 ? value.length : lastBreak;
  if (up ? first === 0 : last === value.length) return;

  const block = value.slice(first, last);
  let from = first, to = last, replacement, offset;
  if (up) {
    from = value.slice(0, first - 1).lastIndexOf('\n') + 1;
    replacement = block + '\n' + value.slice(from, first - 1);
    offset = from - first;
  } else {
    const nextBreak = value.indexOf('\n', last + 1);
    to = nextBreak < 0 ? value.length : nextBreak;
    replacement = value.slice(last + 1, to) + '\n' + block;
    offset = to - last;
  }

  // Native insertion keeps the swap in the textarea's undo history.
  el.setSelectionRange(from, to);
  if (typeof el.insertRichText === 'function') {
    el.setRangeText(replacement, from, to);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } else if (!el.ownerDocument.execCommand?.('insertText', false, replacement)) {
    el.setRangeText(replacement, from, to);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.setSelectionRange(start + offset, end + offset, selectionDirection);
}

export function insertTextAtSelection(el, text) {
  const snippet = String(text ?? '');
  if (!el || !snippet) return false;
  if (el.disabled || el.readOnly) return false;
  if (typeof el.insertRichText === 'function') {
    el.focus?.({ preventScroll: true });
    return Boolean(el.insertRichText(snippet, { fireInput: true }));
  }
  const val = String(el.value ?? '');
  const start =
    typeof el.selectionStart === 'number'
      ? Math.max(0, Math.min(el.selectionStart, val.length))
      : val.length;
  const end =
    typeof el.selectionEnd === 'number'
      ? Math.max(start, Math.min(el.selectionEnd, val.length))
      : start;
  el.focus?.({ preventScroll: true });
  el.setSelectionRange?.(start, end);
  let inserted = false;
  try {
    inserted = Boolean(el.ownerDocument?.execCommand?.('insertText', false, snippet));
  } catch {}
  if (!inserted) {
    if (typeof el.setRangeText === 'function') {
      el.setRangeText(snippet, start, end, 'end');
    } else {
      el.value = val.slice(0, start) + snippet + val.slice(end);
      const caret = start + snippet.length;
      el.setSelectionRange?.(caret, caret);
    }
    el.dispatchEvent?.(new Event('input', { bubbles: true }));
  }
  return true;
}

export function resolveComposerSubmitAction({
  rightView = 'chat',
  consoleReady = false,
  hasConsoleText = false,
  hasText = false,
  hasReadyAttachment = false,
  hasUploadingAttachment = false,
  streaming = false,
  hasQueued = false,
  sendNow = false,
} = {}) {
  if (rightView === 'console') {
    return consoleReady && hasConsoleText ? 'console' : 'none';
  }
  if (rightView !== 'chat') return 'none';
  const hasPayload = Boolean(hasText || hasReadyAttachment || hasUploadingAttachment);
  if (streaming) {
    if (sendNow) return hasPayload || hasQueued ? 'send-now' : 'none';
    return hasPayload ? 'enqueue' : 'none';
  }
  return hasPayload ? 'send' : 'none';
}
