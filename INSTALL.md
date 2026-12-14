# AI Browser — установка и подключение к DeepSeek Harness

Этот архив — **полностью готовый AI Browser**: настоящий Chrome, REST API, MCP и плагин для
DeepSeek Harness. Внутри уже лежат `node_modules` (включая `@xenova/transformers`, `onnxruntime-web`,
`sharp` и языковые данные Tesseract) и `models/` (YOLOS-tiny + Places365 ResNet18), поэтому для
запуска из архива не нужен `npm install` (нужен только Node.js ≥ 20.11 и установленный Google Chrome / Chromium).

## Установка из GitHub одной ссылкой

Репозиторий — самодостаточный DSH bundle; локальный клон не нужен:

```text
plugin_manager { action: "install_bundle", target: "github:ABproductionIT/Deepseek_harness_ai_browser_plugin" }
```

Для установки одной ссылкой используй `plugin_manager`/Plugin Manager — он одновременно
скачивает пакет и включает bundle. CLI-команда `dsh plugin --profile web add ...` только
скачивает пакет (forward в `pnpm add`) и не добавляет его в `dsh.profile.bundles`.

GitHub: <https://github.com/ABproductionIT/Deepseek_harness_ai_browser_plugin>

`pnpm` поставит зависимости, `models/` и исходники уже в корневом пакете; отдельно скачивать
YOLOS/Places365 не нужно. Нужны Node.js ≥ 20.11, Google Chrome/Chromium и `pnpm` в `PATH`.
При первой установке из git DSH/pnpm может попросить разрешить build-скрипты `sharp`,
`tesseract.js` и `protobufjs` — это штатная защита pnpm, нажми **Allow these scripts and retry**.
Поведение при закрытии: `browser_shutdown` закрывает вкладку AI Browser в DSH и Chrome;
`browser_close` — только одну вкладку Chrome.

> **Если исходники получены из git:** `node_modules` и `dist/` в репозиторий не коммитятся.
> Выполните `npm ci` в корне проекта, затем используйте команды ниже, заменив имя каталога
> `ai-browser-0.7.3` на имя клонированного репозитория. Готовые архивы — в GitHub Releases
> (если они приложены) или собираются локально.

Что внутри:

| Путь | Назначение |
|---|---|
| `bin/browserd.js` | Запуск браузерного сервиса (REST + MCP HTTP) |
| `bin/mcp-stdio.js` | MCP-сервер через stdio для `dsh-mcp-client` |
| `src/` | Chrome/CDP, вкладки, source/snapshot, человеческий ввод и мышь, капча, API |
| `plugin/` | bundle-плагин `@aibrowser/dsh-browser` для DeepSeek Harness |
| `scripts/install-dsh-plugin.mjs` | Ручная установка плагина в профиль DSH (без Plugin Manager) |
| `install.mjs` | Мастер установки: проверки + установка плагина + подсказки |
| `README.md` | Полное описание: API, MCP, инструменты, настройка, безопасность |
| `test/` | E2E, MCP, human-mouse, captcha-demo, scrape, vision |

---

## 1. Распакуйте архив

```bash
tar -xzf ai-browser-0.7.3.tar.gz
cd ai-browser-0.7.3
```

Не перемещайте один только каталог `plugin/`: плагин по умолчанию ищет `bin/browserd.js` в
родительском каталоге относительно `plugin/`. Если переносите, сохраняйте структуру архива.
Каталог можно положить в любое постоянное место, например `~/ai-browser` или `/opt/ai-browser`.

Требования:

- Node.js **≥ 20.11**;
- Google Chrome или Chromium (по умолчанию ищется в стандартных местах Linux/macOS; можно
  задать `CHROME_PATH=/путь/к/chrome`);
- Linux с X-дисплеем (`DISPLAY=:0`) для видимого окна Chrome; на машине без дисплея
  используется headless, но это сильнее палится. На macOS окно работает без `DISPLAY`;
- для установки через Plugin Manager — `pnpm` в `PATH`; для ручной установки он не нужен.

---

## 2. Быстрый запуск сервиса

```bash
node bin/browserd.js --port 9333 --warm
```

Откройте `http://127.0.0.1:9333` — там мини-панель: открыть Chrome, перейти по URL, поиск в
Google/Bing/DuckDuckGo, source/DOM/text/snapshot, скриншот, сеть, консоль.

Проверка из другого терминала:

```bash
curl -s http://127.0.0.1:9333/healthz
curl -s -X POST http://127.0.0.1:9333/v1/open \
  -H 'content-type: application/json' -d '{"url":"https://example.com"}'
curl -s 'http://127.0.0.1:9333/v1/source?format=html&maxChars=2000'
```

Chrome запускается видимым окном с постоянным профилем `.browserd/chrome-profile` (cookies,
история, сессии). Остановка `browserd` не закрывает Chrome; при следующем запуске сервис
подключается к нему по CDP. Закрыть Chrome явно: `curl -X POST http://127.0.0.1:9333/v1/shutdown`.

Если сервис не нужен отдельно — плагин сам запустит его при первом вызове инструмента.

---

## 3. Установка плагина в DeepSeek Harness

Есть два способа. **Выберите один**; иначе в профиле будет две регистрации с одинаковыми
именами `browser_*`.

### Способ A — одной командой (ручная запись `file://`, без Plugin Manager)

```bash
node install.mjs --profile web --endpoint http://127.0.0.1:9333
```

Запускайте из корня распакованного архива. Скрипт:

- проверит Node/deps и найдёт профиль `~/.dsh/profiles/web` (или `$DSH_HOME/profiles/web`);
- сделает backup `cordis.patch.yml`;
- добавит запись `- insert: - id: aibrowser` с абсолютным `file://.../plugin/index.js`;
- ничего не удалит и не изменит в остальных записях;
- выведет путь backup и напомнит перезапустить `dsh web`.

Полезные флаги:

```bash
node install.mjs --help
node install.mjs --profile web --dsh-home /path/to/.dsh
node install.mjs --profile web --endpoint http://127.0.0.1:9333 --start
```

`--start` дополнительно запустит `browserd` и дождётся `/healthz`.

Если профиль ещё не создан, один раз запустите `dsh web` (или `dsh --profile web --help`),
затем повторите команду.

После установки перезапустите `dsh web` (или дождитесь HMR) и откройте новую сессию. В списке
инструментов должны появиться 28 `browser_*`; проверьте:

```text
browser_tabs
```

### Способ B — через Plugin Manager (bundle, рекомендуется для чистых профилей)

В сессии DSH с доступом к `plugin_manager`:

```text
plugin_manager { action: "install_bundle", target: "github:ABproductionIT/Deepseek_harness_ai_browser_plugin" }
```

Или в Web UI: Plugin Manager → установить плагин по абсолютному пути к каталогу `plugin/`.
Для установки Plugin Manager использует `pnpm`, поэтому он должен быть в `PATH` хоста.

Bundle `@aibrowser/dsh-browser` объявляет `dsh.bundle.patch` → `plugin/cordis.patch.yml` и
вставляет запись `aibrowser-chrome` с endpoint `http://127.0.0.1:9333`. Плагин стартует
`browserd` сам (лениво, при первом вызове).

Важно: **не включайте одновременно** bundle `aibrowser-chrome` и ручную запись `aibrowser`.
Если профиль уже содержит одну из них, удалите/отключите вторую.

Проверка профиля:

```bash
dsh --profile web --dump-config | grep -n -A4 aibrowser
```

Если инструменты не появились — перезапустите `dsh web`. HMR не всегда добавляет новые имена
инструментов в уже открытую сессию.

---

## 4. Настройка

### Плагин

Параметры записи плагина (и bundle-патча):

| Поле | По умолчанию | Смысл |
|---|---|---|
| `endpoint` | `http://127.0.0.1:9333` | адрес `browserd` |
| `autoStart` | `true` | запускать `browserd`, если он не отвечает |
| `headless` | `true` | Chrome без окна; `false` — показать видимое окно |
| `chromePath` | поиск стандартных путей | путь к Chrome |
| `profileDir` | `.browserd/chrome-profile` | постоянный профиль Chrome |
| `dataDir` | `.browserd` | логи/PID |
| `root` | родитель каталога плагина | корень с `bin/browserd.js` |
| `token` | — | Bearer-токен для REST/MCP |
| `timeoutMs` | `180000` | таймаут одного вызова |

Пример переопределения в `cordis.patch.yml` профиля:

```yaml
- id: aibrowser-chrome   # или aibrowser для ручной записи
  config:
    endpoint: http://127.0.0.1:9333
    autoStart: true
    headless: true
```

### Chrome

Сервис ищет Chrome в `CHROME_PATH`, затем в стандартных путях (`/usr/bin/google-chrome`,
`/usr/bin/google-chrome-stable`, `/usr/bin/chromium`, `/usr/bin/chromium-browser`,
`/opt/google/chrome/chrome`, macOS-пути). Если браузера нет в списке:

```bash
CHROME_PATH="/путь/к/chrome" node bin/browserd.js --chrome "/путь/к/chrome"
```

Флаги сервиса: `--port`, `--cdp-port`, `--host`, `--data-dir`, `--profile`, `--chrome`,
`--headless`, `--sandbox` / `--no-sandbox`, `--token`, `--warm`. Каталоги скачивания:
`BROWSERD_PAGES_DIR`, `BROWSERD_SCREENSHOTS_DIR`, `BROWSERD_DOWNLOADS_DIR`, `BROWSERD_IMAGES_DIR`;
лимит размера картинки — `BROWSERD_MAX_IMAGE_BYTES` (по умолчанию 30 МБ). Полный список — в `README.md`
и `node bin/browserd.js --help`.

---

## 5. Использование из DSH

После установки агент сам выбирает инструменты:

```text
Открой Google Maps и найди 3 ресторана в центре Еревана
```

Основные инструменты: `browser_open`, `browser_navigate`, `browser_search`,
`browser_snapshot`, `browser_source`, `browser_parse`, `browser_scrape`, `browser_crawl`,
`browser_images`, `browser_download_image`, `browser_ocr`, `browser_vision`, `browser_attach`, `browser_profiles`,
`browser_sessions`, `browser_click`, `browser_type`, `browser_press`, `browser_scroll`,
`browser_screenshot`, `browser_tabs`, `browser_close`, `browser_eval`, `browser_network`,
`browser_console`, `browser_wait`, `browser_captcha`.

Примеры:

```json
browser_open  { "url": "https://news.ycombinator.com" }
browser_snapshot {}
browser_source { "format": "html" }
browser_search { "query": "deepseek harness", "engine": "google" }
browser_captcha { "action": "status" }

# парсинг страницы и картинки
browser_parse  { "maxLinks": 300, "maxImages": 80 }
browser_images { "download": true, "maxDownloads": 20, "minWidth": 400 }
browser_download_image { "index": 0 }
browser_screenshot { "format": "jpeg", "quality": 85, "annotate": true }
browser_ocr    { "lang": "eng+rus+hye" }
browser_vision { "imagePath": "/path/photo.jpg", "includeOcr": true }
# в ответе browser_open есть liveUrl для правой панели Browser

browser_scrape { "url": "https://example.com", "scrollToLoad": true, "downloadImages": true }
browser_crawl  { "url": "https://example.com", "maxPages": 20, "maxDepth": 2, "sameDomain": true }
browser_profiles { "action": "import", "name": "osint", "sourceDir": "/path/to/chrome-profile" }
browser_attach { "action": "attach", "port": 9222 }
```

`browser_source` возвращает полный HTML/DOM/текст; полный исходник сохраняется в `pages/`.
`browser_scrape` — главный инструмент для сбора страницы целиком: `source.html`, `dom.html`,
`text.txt`, `article.md`, `parse.json`, `frames.json`, `network.json` с телами API-ответов,
`cookies.json`, `images.json`, скриншот и `manifest.json` в `scrapes/`. `browser_crawl` обходит
ссылки в ширину с лимитами и regex-фильтрами. `browser_parse` даёт облегчённый структурированный
JSON (meta/OG, заголовки, ссылки, таблицы, формы, JSON-LD, shadow DOM, текст). `browser_images`
перечисляет `img` и CSS background-image, а с `download:true` скачивает их в `images/` через
cookies/Referer страницы. `browser_download_image` сохраняет одну картинку по индексу, URL или
селектору. `browser_ocr` распознаёт текст (Tesseract: eng/rus/hye уже внутри), `browser_vision` локально находит объекты (YOLOS) и сцену (Places365) и по умолчанию добавляет OCR
(модели грузятся лениво, сами выгружаются после 60 с простоя; агенту доступны `action=enable/disable/status`), `browser_screenshot`
умеет `annotate:true` с нумерованными метками. `browser_attach` и `browser_profiles` — для работы
с реальными профилями/логинами без привязки к Google-аккаунту.

### AI Browser в правой панели DSH

Плагин регистрирует собственную вкладку **AI Browser** в правой Sidebar (там же, где Terminal) и
отключает штатный iframe-браузер DSH. Вкладка AI Browser открывается в правой Sidebar только при
реальном вызове browser-инструмента в этом чате (не при клике на чат) и разворачивает панель;
отдельное окно не создаётся. В guide пункт AI Browser
тоже всегда есть. Ссылки из чата и guide открывают AI Browser, который
через `http://127.0.0.1:9333/live` показывает и контролирует реальный Chrome. Внутри панели есть
кнопка **↗ Open in new window** — только она открывает AI Browser в отдельном окне.

Если browserd запущен на другом порту, задайте `localStorage.setItem("aibrowser.liveUrl",
"http://127.0.0.1:9345/live")` и перезагрузите DSH Web. Прямой `/live?url=...` тоже работает.
Отдельная навигация внешнего браузера не используется: штатный iframe DSH отключён, чат-ссылки
обрабатывает AI Browser.

REST и MCP описаны в
`README.md`; MCP можно подключить и без плагина:

```yaml
- insert:
    - id: aibrowser-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: browser
        transport: stdio
        command: node
        args: ["/АБСОЛЮТНЫЙ/ПУТЬ/ai-browser-0.7.3/bin/mcp-stdio.js"]
        failOnStartupError: true
```

Инструменты будут называться `mcp__browser__*`. Не включайте MCP и native-плагин одновременно
с одинаковыми именами.

---

## 6. Капча и «человечность»

Сервис использует настоящий Chrome с постоянным профилем, без automation-флагов, с WebGL и
человеческим вводом/мышью. Встроенный `CaptchaManager` определяет reCAPTCHA v2/enterprise,
hCaptcha, Turnstile, Google `/sorry` и image/slider-капчу, нажимает чекбокс человеческой
траекторией мыши и ждёт исчезновения виджета. Image/slider-челленджи автоматически не решаются:
их нужно пройти руками в видимом окне Chrome, после чего:

```bash
curl -s -X POST http://127.0.0.1:9333/v1/captcha/wait \
  -H 'content-type: application/json' -d '{"timeoutMs":60000}'
```

или `browser_captcha { "action": "wait" }`. Платные CAPTCHA-фермы не используются.

Если IP/аккаунт уже помечены (VPN, датацентр, много запросов), капча возможна. Помогает вход в
Google в этом профиле один раз, обычный домашний IP и паузы между поисками. Несколько запросов
подряд после включения WebGL проходили без капчи; свежий профиль Google один раз попросил
чекбокс — сервис нажал его сам.

---

## 7. Безопасность

- Сервис слушает только `127.0.0.1`; для внешнего доступа используйте `--token` и туннель.
- `browser_eval` выполняет произвольный JS в странице, `browser_source` отдаёт всё содержимое
  страниц (включая токены). Не выставляйте порт наружу.
- На Linux в контейнерах Chrome может требовать `--no-sandbox`, если `chrome-sandbox` не
  принадлежит root. Это снижает изоляцию рендерера — не открывайте недоверенные страницы без
  необходимости. На обычной системе sandbox включается автоматически.
- `.browserd/chrome-profile` содержит cookies и сессии. Не публикуйте его; при передаче архива
  другому человеку профиль в архив не входит.

---

## 8. Проверка и диагностика

```bash
# сервис
curl -s http://127.0.0.1:9333/healthz
curl -s 'http://127.0.0.1:9333/v1/tabs'

# тесты (используют примеры из интернета)
node test/e2e.mjs
node test/mcp-client.mjs
node test/human-mouse.mjs
node test/captcha-demo.mjs
node test/parse-images.mjs
node test/scrape.mjs
node test/vision.mjs
```

Полезные сообщения:

| Симптом | Что делать |
|---|---|
| Chrome не стартует | проверьте `CHROME_PATH`, `echo $DISPLAY`, лог `.browserd/chrome.log`; попробуйте `--no-sandbox` |
| `No usable sandbox` | `--no-sandbox` (в контейнерах это норма) или починить owner/режим `chrome-sandbox` |
| Порт занят | `--port 9343 --cdp-port 9344` и `endpoint` в конфиге плагина |
| Нет `browser_*` в DSH | проверьте запись в `cordis.patch.yml`, перезапустите `dsh web`, не включены ли одновременно bundle и ручная запись |
| Капча не проходит | решите челлендж в видимом окне; проверьте WebGL через `browser_eval` |
| `unknown tab` | `browser_tabs`, затем `browser_open` |
| Профиль заблокирован | закройте все окна Chrome с этим профилем; удалите `Singleton*` только если процесс мёртв |

Логи: `.browserd/browserd.log`, `.browserd/chrome.log`. `BROWSERD_DEBUG=1` добавляет stack trace
в ответы 5xx.

---

## 9. Удаление / обновление

- Ручная запись: удалите блок `- insert: - id: aibrowser` из `cordis.patch.yml` профиля.
- Bundle: удалите пакет `@aibrowser/dsh-browser` через Plugin Manager / `dsh plugin remove` и
  уберите его из `dsh.profile.bundles`, если он там указан.
- Остановите сервис и закройте Chrome (`/v1/shutdown`); удалите `.browserd/` если профиль больше
  не нужен.
- При обновлении распакуйте новый архив в новый каталог и переустановите запись; старый
  `cordis.patch.yml` сохраните как backup.

---

## 10. Структура

```
ai-browser-0.7.3/
├── INSTALL.md                ← этот файл
├── README.md                 ← API, MCP, инструменты, настройка
├── install.mjs               ← мастер установки
├── package.json / lock
├── node_modules/             ← зависимости уже внутри
├── bin/                      ← browserd, mcp-stdio
├── src/                      ← Chrome, session, human mouse, captcha, API, MCP
├── plugin/                   ← bundle @aibrowser/dsh-browser
├── scripts/                  ← ручная установка в DSH
└── test/                     ← проверки (e2e, MCP, mouse, captcha, parse, scrape, vision)
```

Всё, что нужно для запуска и установки, находится внутри архива. Chrome и Node.js —
единственные внешние требования.
