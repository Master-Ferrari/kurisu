// Each help entry has a strictly increasing numeric `id` (never shown in UI).
// When adding a new entry or updating an existing one, assign the next highest `id`
// so returning users automatically see the modal again with a "новое" section.
export const HELP_ITEMS = Object.freeze([
  Object.freeze({
    id: 13,
    pinTop: true,
    text: 'это приложение, (если вы вдруг надеялись), нифига не безопасно. здесь прокинут ssh до ваших файлов с моего сервера, где изоляция сред и агентов всех юзеров существует без полной виртуализации, а плагины буквально могут иметь в своём составе исполняемый на устройстве код. но ,, никто ведь не будет Amadeus ломать. ну в самом же деле.',
  }),
  Object.freeze({
    id: 9,
    pinTop: true,
    text: 'в .exe Amadeus вшиты токены под ваш акк. имейте ввиду',
  }),
  Object.freeze({
    id: 22,
    text: 'ctrl+enter "отправляет сейчас". alt+вверх/вниз переносит строки. скм на диалог - новое окно, скм на заголовок окна - закрыть, пкм - открывает "(···)"',
  }),
  Object.freeze({
    id: 21,
    text: 'плагины офигенные',
  }),
  Object.freeze({
    id: 20,
    text: 'нажимайте на кнопки (···) ну ради интереса хотя бы',
  }),
  Object.freeze({
    id: 19,
    text: 'окно можно разделить на несколько окошек, а на пк к тому же можно запустить несколько инстанций приложения',
  }),
  Object.freeze({
    id: 18,
    text: 'есть мсп',
  }),
  Object.freeze({
    id: 16,
    text: 'Amadeus поддерживает субагентов. можно сказать в духе "запусти несколько агентов, которые..." и всё случится',
  }),
  Object.freeze({
    id: 17,
    text: 'модное радио лейн фм',
  }),
  Object.freeze({
    id: 12,
    text: 'вы можете дать одному чату ссылку на другой: агенты смогут узнать о других, ждать завершения друг друга, читать все или некоторые сообщения и даже запускать новые чаты',
  }),
  Object.freeze({
    id: 14,
    text: 'Ы',
  }),
  Object.freeze({
    id: 11,
    text: 'вы можете делать свои моды и плагины. это короче нужно зайти в списке диалогов в (плагины), скопировать промпт себе в чат и *!* подключить в этом чате мсп "plugins"',
  }),
  Object.freeze({
    id: 5,
    text: 'в мобильном приложении можно зумить и свайпать',
  }),
  Object.freeze({
    id: 6,
    text: 'Amadeus может работать на твоём пк. а управлять сессией с таким доступом можно из других клиентов. даже с телефона',
  }),
  Object.freeze({
    id: 7,
    text: 'во вкладке "лимиты" отображаются общие лимиты всех пользователей',
  }),
  Object.freeze({
    id: 4,
    text: 'чем больше контекст диалога, тем быстрее он тратит лимиты. круто держать контекст меньше 300к',
  }),
  Object.freeze({
    id: 15,
    section: 'у плагинов:',
    items: Object.freeze([
      'есть встроенное мсп (набор команд чтобы агент мог чото делать)',
      'возможность писать js хуйню (как у плагинов в хроме, Amadeus на вебе)',
      'возможность написать сайдкар (чисто отдельная прога с которой плагин может общаться)',
      'личные бд для плагина. одна у тебя на устройстве, другая на сервере личная для юзера и одна на сервере общая для всех юзеров этого плагина',
      'чтобы свой плагин сделать, зайди в раздел и нажми (скопировать промпт). агент сам всё нужное запросит',
    ]),
  }),
]);

export function latestHelpId(items = HELP_ITEMS) {
  let maxId = 0;
  for (const item of items || []) {
    const id = Number(item?.id || 0);
    if (Number.isInteger(id) && id > maxId) maxId = id;
  }
  return maxId;
}

function orderPinnedFirst(items) {
  const pinned = [];
  const rest = [];
  for (const item of items) {
    if (item?.pinTop) pinned.push(item);
    else rest.push(item);
  }
  return [...pinned, ...rest];
}

export function splitHelpItems(seenId = 0, items = HELP_ITEMS) {
  const list = Array.isArray(items) ? items : [];
  const seen = Math.max(0, Math.floor(Number(seenId) || 0));
  const latestId = latestHelpId(list);
  const hasUnseen = latestId > seen;
  if (seen > 0 && hasUnseen) {
    const newItems = orderPinnedFirst(list.filter((item) => Number(item?.id || 0) > seen));
    const regularItems = orderPinnedFirst(list.filter((item) => Number(item?.id || 0) <= seen));
    if (newItems.length > 0 && regularItems.length > 0) {
      return {
        latestId,
        hasUnseen,
        showNewSection: true,
        newItems,
        regularItems,
      };
    }
  }
  return {
    latestId,
    hasUnseen,
    showNewSection: false,
    newItems: [],
    regularItems: orderPinnedFirst(list),
  };
}
