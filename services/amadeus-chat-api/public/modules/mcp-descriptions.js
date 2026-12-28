// Shared by the picker, the settings API and the agent catalog.
export const builtinDescriptions = Object.freeze({
  amadeus: 'управление диалогами и подключениями Amadeus',
  pc: 'работа с файлами и консолью пк',
  plugins: 'создание и управление плагинами Amadeus',
  clients: 'создание и управление веб-клиентами Amadeus',
  pages: 'публикация и управление пейджес Amadeus',
  mcp: 'подключение и настройка локальных мсп-серверов на пк',
});

export const MAX_MCP_DESCRIPTION_LEN = 240;
export const MAX_MCP_DESCRIPTION_WORDS = 30;

export function shortDescription(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  if (
    !text ||
    text.length > MAX_MCP_DESCRIPTION_LEN ||
    text.split(' ').length > MAX_MCP_DESCRIPTION_WORDS ||
    !/[\p{L}\p{N}]/u.test(text)
  ) {
    return '';
  }
  return text;
}

export function mcpDescription(server, saved = {}) {
  const { name, bindingId, deviceId } = server;
  if (bindingId === 'amadeus') return builtinDescriptions[name] || name;
  return shortDescription(saved[(bindingId || deviceId) + '/' + name])
    || (deviceId && shortDescription(saved[deviceId + '/' + name]))
    || shortDescription(server.description)
    || (name === 'cinema4d' ? 'работа со сценами CINEMA 4D' : name);
}
