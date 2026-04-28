# mcp-yandex-wiki

MCP-сервер для Yandex Wiki API v1. 28 инструментов: чтение/запись страниц, вложения, комментарии, динамические таблицы, версии, восстановление удалённых страниц.

Работает с Claude Code, Claude Desktop, Cursor и любым другим MCP-клиентом.

## Установка в Claude Code

```bash
claude mcp add ya-wiki -s user \
  -e YANDEX_TOKEN=<your_token> \
  -e YANDEX_CLOUD_ORG_ID=<your_org_id> \
  -- npx -y github:1gory/mcp-yandex-wiki
```

После этого в Claude Code появится сервер `ya-wiki` с 28 тулами.

Для Yandex 360 (вместо Yandex Cloud) используй `YANDEX_ORG_ID` вместо `YANDEX_CLOUD_ORG_ID`.

## Получение токена

1. Зайти на <https://oauth.yandex.ru/>, создать приложение.
2. Тип: **Для доступа к API или отладки**.
3. Разрешения:
   - **Яндекс Вики: чтение и запись данных** (`wiki:write`) — для полного доступа.
   - либо **Яндекс Вики: только чтение** (`wiki:read`).
4. Скопировать **ClientID** из карточки приложения.
5. Открыть `https://oauth.yandex.ru/authorize?response_type=token&client_id=<ClientID>` — после авторизации в URL/на странице будет токен `y0_AgAAAA...`.

Org ID — в Яндекс Трекере: **Администрирование → Организации → Идентификатор** (<https://tracker.yandex.ru/admin/orgs>).

Один токен покрывает Wiki + Tracker, если при создании приложения добавлены оба scope.

## Список инструментов

**Страницы — чтение:**
- `page_get`, `page_get_by_id`
- `page_get_subpages`, `page_get_subpages_by_slug`
- `page_get_url`

**Страницы — запись:**
- `page_create`, `page_update`
- `page_delete` (возвращает `recovery_token`), `page_restore`
- `page_clone`, `page_append_content`

**Вложения:**
- `page_get_attachments`
- `attachment_download_by_id`, `attachment_download_by_slug`
- `page_upload_attachment` (полный pipeline в одной команде)
- `attachment_delete`

**Динамические таблицы:** `page_get_grids`

**Комментарии:** `page_get_comments`, `page_add_comment`, `comment_delete`, `page_get_comment_thread`

**Пользователи:** `users_get_current`, `get_myself`

**Upload sessions (low-level):** `upload_session_create`, `upload_session_get`, `upload_session_finish`, `upload_session_abort`

**Operations:** `operation_get` (статус async-операций — clone/restore)

## Идентификаторы: slug vs id

- **slug** — путь типа `users/foo/bar` или `team/handbook`. Используй для `page_get`, `page_get_subpages_by_slug`, `attachment_download_by_slug`.
- **id** — целое число. Нужно для большинства write-операций (`page_update`, `page_delete`, `page_clone`, `page_append_content`, `page_get_attachments`, `page_upload_attachment`, `page_get_comments`).

Чтобы получить id по slug — вызови `page_get` и возьми поле `id`.

## Использование как CLI

Без MCP-клиента можно дёргать тулы напрямую:

```bash
# с переменными окружения
YANDEX_TOKEN=... YANDEX_CLOUD_ORG_ID=... npx -y github:1gory/mcp-yandex-wiki page_get '{"slug":"users/me/handbook","fields":"content,breadcrumbs"}'

# или через .env (поиск идёт от cwd вверх)
echo "YANDEX_TOKEN=..." > .env
echo "YANDEX_CLOUD_ORG_ID=..." >> .env
npx -y github:1gory/mcp-yandex-wiki list-tools
```

## Локальная разработка

```bash
git clone https://github.com/1gory/mcp-yandex-wiki.git
cd mcp-yandex-wiki
npm install
npm run build
echo "YANDEX_TOKEN=..." > .env
echo "YANDEX_CLOUD_ORG_ID=..." >> .env
node dist/server.js users_get_current '{}'
```

## Как это работает

`npx -y github:1gory/mcp-yandex-wiki`:
1. npm клонирует репо во временную директорию.
2. Запускает `npm install` (включая `prepare` → `tsc` → `dist/server.js`).
3. Запускает бинарь из `bin` поля в `package.json`.

Команды Claude Code → MCP stdio протокол → `dist/server.js` → Yandex Wiki API.

## Безопасность

- Токен передаётся через env, **никогда не пиши его в код или коммиты**.
- Если токен случайно засвечен — отозвать через <https://oauth.yandex.ru/> и выпустить новый.
- Токен с `wiki:write` даёт **полный** доступ к Wiki организации.

## Лицензия

MIT
