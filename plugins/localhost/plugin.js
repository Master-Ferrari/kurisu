// @amadeus isolated
// @amadeus native
export default async function (amadeus) {
  if (!amadeus.native.available) {
    await amadeus.showNotice('для локальных страниц нужен Amadeus на компьютере')
    return
  }

  const connection = await amadeus.native.connect()
  if (!Array.isArray(await connection.call('list_pages', { key: '0'.repeat(32) }))) {
    throw new Error('программа localhost не ответила')
  }
  const key = { type: 'string', pattern: '^[a-f0-9]{32}$', description: 'ключ группы из create_page' }
  const id = { ...key, description: 'идентификатор страницы' }
  const html = { type: 'string', minLength: 1, description: 'полный текст index.html' }
  const files = {
    type: 'array', maxItems: 128,
    description: 'ресурсы по относительным путям. укажите text для css, js и текста либо base64 для двоичных данных',
    items: {
      type: 'object', additionalProperties: false, required: ['path'],
      properties: { path: { type: 'string' }, text: { type: 'string' }, base64: { type: 'string' } },
    },
  }

  function tool(name, description, properties, required) {
    return {
      name, description, readOnly: name === 'list_pages',
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      async handler(args) {
        if (!args || typeof args !== 'object' || Array.isArray(args) ||
            Object.keys(args).some(k => !Object.hasOwn(properties, k)) ||
            required.some(k => !Object.hasOwn(args, k))) throw new Error('неверные аргументы')
        for (const k of ['key', 'id']) {
          if (k in args && (typeof args[k] !== 'string' || !/^[a-f0-9]{32}$/.test(args[k]))) {
            throw new Error('неверный ключ или id')
          }
        }
        if (properties.html && (typeof args.html !== 'string' || !args.html)) throw new Error('нужен html')
        if ('files' in args && (!Array.isArray(args.files) || args.files.length > 128 ||
            args.files.some(f => !f || typeof f.path !== 'string' ||
              Object.keys(f).some(k => !Object.hasOwn(files.items.properties, k) || typeof f[k] !== 'string') ||
              ('text' in f) === ('base64' in f)))) throw new Error('проверьте ресурсы страницы')

        return connection.call(name, args)
      },
    }
  }

  await amadeus.mcp.register({
    name: 'localhost',
    description: 'локальные веб-страницы на этом компьютере',
    tools: [
      tool('create_page', 'создать локальную страницу на компьютере пользователя. вернёт url, id и ключ. сохраните ключ для управления, передайте его для новой страницы той же группы. до 1 миб с учётом экранирования json. если пользователю будет полезен просмотр в Amadeus, предложи открыть созданную страницу в плагине «браузер». с согласия пользователя передай только url в browser.open_url. если browser не подключён, запроси подключение через amadeus.request_mcp.',
        { html, files, key }, ['html']),
      tool('update_page', 'заменить html и все ресурсы с сохранением url. обновите вкладку браузера',
        { key, id, html, files }, ['key', 'id', 'html']),
      tool('list_pages', 'список запущенных страниц по ключу группы', { key }, ['key']),
      tool('stop_page', 'остановить страницу и освободить порт', { key, id }, ['key', 'id']),
    ],
  })
}
