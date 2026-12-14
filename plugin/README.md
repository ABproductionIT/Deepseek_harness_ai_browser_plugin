# @aibrowser/dsh-browser

Устанавливаемый bundle-плагин DeepSeek Harness для сервиса `AI_BROWSER`. Host-часть регистрирует
28 инструментов `browser_*` на `ctx.tools` и лениво поднимает `browserd` при первом вызове.

Bundle не имеет собственных npm-зависимостей: `plugin/index.js` вызывает локальный REST и при
необходимости запускает `bin/browserd.js` из корня checkout.

## Установка

В сессии с доступом к `plugin_manager`:

```text
plugin_manager { action: "install_bundle", target: "/АБСОЛЮТНЫЙ/ПУТЬ/plugin" }
```

Или укажите абсолютный путь к каталогу `plugin/` в Plugin Manager Web UI. Для установки нужен
`pnpm` в `PATH` хоста.

Bundle объявляет `dsh.bundle.patch` → `cordis.patch.yml`; слой вставляет строку
`aibrowser-chrome` с плагином `@aibrowser/dsh-browser`. Метаданные для Plugin Manager лежат в
`locale/en.json`, `locale/ru.json` и `icon.svg`.

## Конфигурация

По умолчанию плагин использует значения из `cordis.patch.yml` (endpoint `http://127.0.0.1:9333`).
Чтобы переопределить конфигурацию в профиле, добавьте в его `cordis.patch.yml` override с id
`aibrowser-chrome`; он заменяет весь `config`:

```yaml
- id: aibrowser-chrome
  config:
    endpoint: http://127.0.0.1:9333
    autoStart: true
```

| Поле | По умолчанию | Смысл |
|---|---|---|
| `endpoint` | из patch (`9333`) | адрес `browserd` |
| `autoStart` | `true` | запускать `browserd`, если он не отвечает |
| `headless` | `true` | запускать Chrome без окна (в DSH-панели; `false` — показать Chrome) |
| `chromePath` | системный | путь к Chrome |
| `profileDir` | `.browserd/chrome-profile` | постоянный профиль |
| `dataDir` | `.browserd` | логи/pid |
| `root` | родитель каталога плагина | корень checkout с `bin/browserd.js` |
| `token` | — | Bearer-токен |
| `timeoutMs` | `180000` | таймаут одного вызова |

## Правая панель DSH

Пакет содержит client-плагин: он регистрирует вкладку **AI Browser** в правой Sidebar (kind
`browser`) и отключает штатный iframe-браузер DSH. Вкладка открывается в правой панели только при
реальном вызове browser-инструмента в этом чате; отдельное окно не создаётся. Пункт AI Browser также всегда есть в
guide. Ссылки из чата открываются в AI Browser и навигируют реальный Chrome через `/live`, а не
внешний iframe. Chrome по умолчанию headless — внешнее окно/вкладка не открываются. Внутри
live-view: адресная строка, Back/Forward/Reload, Take control (когда AI управляет) / Release
control, клики, колесо, курсор как в Chrome и прямой ввод с клавиатуры. Кнопка ↗ открывает панель
в новом окне только по клику. `browser_open` возвращает `liveUrl`.

## Инструменты

`browser_open`, `browser_navigate`, `browser_search`, `browser_captcha`, `browser_scrape`,
`browser_crawl`, `browser_attach`, `browser_profiles`, `browser_sessions`, `browser_ocr`,
`browser_vision` (локальные модели, ленивая загрузка/автовыгрузка, action enable/disable/status),
`browser_snapshot`, `browser_source`, `browser_parse`, `browser_images`, `browser_download_image`,
`browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_screenshot`,
`browser_tabs`, `browser_close`, `browser_shutdown`, `browser_eval`, `browser_network`, `browser_console`,
`browser_wait`.

Подробности и REST API — в [корневом README](../README.md).

Установка из GitHub (корневой пакет — самодостаточный bundle):

```text
plugin_manager { action: "install_bundle", target: "github:ABproductionIT/Deepseek_harness_ai_browser_plugin" }
```

Если Plugin Manager недоступен, плагин можно подключить вручную записью `file://` в
`cordis.patch.yml`; скрипт `scripts/install-dsh-plugin.mjs` помогает это сделать.
