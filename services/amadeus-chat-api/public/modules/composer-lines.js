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
  if (!el.ownerDocument.execCommand?.('insertText', false, replacement)) {
    el.setRangeText(replacement, from, to);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.setSelectionRange(start + offset, end + offset, selectionDirection);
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
