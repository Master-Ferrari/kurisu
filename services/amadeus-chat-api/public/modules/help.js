// Each help entry has a strictly increasing numeric `id` (never shown in UI).
// When adding a new entry or updating an existing one, assign the next highest `id`
// so returning users automatically see the modal again with a "новое" section.
export const HELP_ITEMS = Object.freeze([
  Object.freeze({
    id: 8,
    text: 'во вкладке "плагины" есть общая площадка клиентских модулей от друзей, мастерская и готовый промт для вайбкодинга своих',
  }),
  Object.freeze({
    id: 5,
    text: 'в мобильном приложении можно зумить и свайпать',
  }),
  Object.freeze({
    id: 6,
    text: 'амадеус может работать на твоём пк. а управлять сессией с таким доступом можно из других клиентов. даже с телефона',
  }),
  Object.freeze({
    id: 7,
    text: 'во вкладке "лимиты" отображаются общие лимиты всех пользователей',
  }),
  Object.freeze({
    id: 4,
    text: 'чем больше контекст диалога, тем быстрее он тратит лимиты. круто держать контекст меньше 300к',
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

export function splitHelpItems(seenId = 0, items = HELP_ITEMS) {
  const list = Array.isArray(items) ? items : [];
  const seen = Math.max(0, Math.floor(Number(seenId) || 0));
  const latestId = latestHelpId(list);
  const hasUnseen = latestId > seen;
  const showNewSection = seen > 0 && hasUnseen;
  if (showNewSection) {
    return {
      latestId,
      hasUnseen,
      showNewSection: true,
      newItems: list.filter((item) => Number(item?.id || 0) > seen),
      regularItems: list.filter((item) => Number(item?.id || 0) <= seen),
    };
  }
  return {
    latestId,
    hasUnseen,
    showNewSection: false,
    newItems: [],
    regularItems: [...list],
  };
}
