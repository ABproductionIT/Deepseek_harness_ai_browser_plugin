# AI Browser — полноценный scraping/OSINT на реальном Chrome для DeepSeek Harness

Локальный браузерный сервис на базе **реального Google Chrome** (headful или headless; в DSH-панели по умолчанию без отдельного окна) с тремя
входами:

1. **REST API** — `http://127.0.0.1:9333/v1/*`
2. **MCP** — stdio (`bin/mcp-stdio.js`) и Streamable HTTP (`/mcp`)
3. **Нативный tool-плагин DSH** — 28 инструментов `browser_*` прямо в DeepSeek Harness

Главное: любая открытая страница доступна целиком — оригинальный HTML ответа, текущий DOM,
видимый текст, скриншот, сетевой лог и консоль. Поиск в Google выполняется через настоящий
интерфейс Google в видимом окне Chrome. Ввод, движение мыши, прокрутка и паузы имитируют
человека, а если капча всё-таки появилась, сервис сам определяет её тип, нажимает чекбокс
reCAPTCHA/hCaptcha/Turnstile и ждёт исчезновения; сложные image-челленджи остаются человеку
в видимом окне.

## Главная фича: scraping и parsing любой страницы

Плагин не привязан к Google-аккаунту и не использует OAuth/облачные профили. `browser_profiles`
работает с обычным локальным Chrome user-data-dir, `browser_attach` — с любым Chrome по CDP.
Политик/фильтров по доменам и разрешений на действия внутри нет: это локальный OSINT-инструмент.

`browser_scrape` сохраняет страницу одним пакетом в `scrapes/<timestamp>-<host>/`:

- оригинальный `source.html` (ответ сервера) и `dom.html` (после JS);
- `text.txt`, `article.md` (Readability + Markdown), `full.md`;
- `parse.json`: meta/OG/Twitter, canonical, заголовки, ссылки, таблицы, формы, JSON-LD, RSS/Atom,
  shadow DOM, `wordCount`;
- `frames.json`: все доступные iframe с текстом, ссылками, таблицами и HTML;
- `images.json` (img + CSS background) и опциональное скачивание в `images/`;
- `network.json` с телами XHR/fetch/document-ответов (JSON API, GraphQL, HTML);
- `cookies.json`, заголовки ответа, статус, `manifest.json`, скриншот (обычный или
  аннотированный).

`browser_crawl` обходит сайт в ширину: `maxPages`, `maxDepth`, `sameDomain`, `includePattern` /
`excludePattern`, `linkSelector`, задержка; каждая страница получает такой же пакет, плюс
`crawl.json` и `index.jsonl`. `scrollToLoad` догружает lazy/infinite-контент. `browser_ocr`
распознаёт текст на скриншоте или файле (Tesseract: eng/rus/hye уже в комплекте). Для страниц с
логинами — `browser_profiles` + `browser_attach` (любой Chrome user-data-dir / CDP, без привязки
к Google или другому аккаунту).

```
┌──────────────────────┐     REST /v1      ┌──────────────────────┐
│ DeepSeek Harness     │ ────────────────▶ │ browserd (Node)      │
│  • tool-плагин       │                   │  • HTTP API          │
│  • или MCP-клиент    │ ─── MCP stdio ──▶ │  • MCP сервер        │
└──────────────────────┘                   └──────────┬───────────┘
                                                      │ CDP (Playwright)
                                                      ▼
                                           ┌──────────────────────┐
                                           │ Google Chrome 158    │
                                           │ видимое окно, :0     │
                                           │ постоянный профиль   │
                                           └──────────────────────┘
```

---

## Быстрый старт

```bash
cd Deepseek_harness_ai_browser_plugin
npm ci

# запустить сервис (Chrome откроется при первом запросе)
node bin/browserd.js --warm
```

Проверка:

```bash
curl -s http://127.0.0.1:9333/healthz

curl -s -X POST http://127.0.0.1:9333/v1/open \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com"}'

curl -s 'http://127.0.0.1:9333/v1/source?format=html&maxChars=2000'
```

В браузере откройте `http://127.0.0.1:9333` — там мини-панель: открыть Chrome, перейти по URL,
искать в Google/Bing/DuckDuckGo, смотреть source/DOM/text/snapshot/скриншот/сеть.

После запуска Chrome живёт отдельно от `browserd`: остановка сервиса не закрывает окно и не теряет
cookies. При следующем старте сервис подключается к уже запущенному Chrome через CDP.

---

## Инструменты DeepSeek Harness

Плагин оформлен как устанавливаемый bundle-пакет `@aibrowser/dsh-browser` (Host-only, без
собственных зависимостей). После установки в сессии доступны:

| Инструмент | Что делает |
|---|---|
| `browser_open` | Запускает Chrome (или подключается), открывает вкладку |
| `browser_navigate` | Переход по URL, ждёт загрузку |
| `browser_search` | Google / Bing / DuckDuckGo через реальный UI, структурированные результаты |
| `browser_captcha` | Статус/клик чекбокса/ожидание капчи (`status`, `solve`, `wait`) |
| `browser_scrape` | Полный пакет страницы: HTML, DOM, text, Markdown, parse, frames, shadow, images, network bodies, cookies, screenshot |
| `browser_crawl` | BFS-краулинг сайта/списка URL с лимитами, regex-фильтрами и сохранением пакетов |
| `browser_attach` | Подключиться к любому запущенному Chrome по CDP (`attach`/`detach`/`status`) |
| `browser_profiles` | Управление Chrome user-data-dir: list/current/create/use/import/remove |
| `browser_sessions` | Сохранить/восстановить набор вкладок |
| `browser_ocr` | OCR скриншота, элемента или файла (Tesseract, eng/rus/hye из коробки) |
| `browser_vision` | Локальное зрение: YOLOS + Places365 + OCR; модели грузятся лениво, выгружаются после простоя; `action=enable/disable/status` |
| `browser_snapshot` | Видимые интерактивные элементы со стабильными `ref` + текст страницы |
| `browser_source` | Полный `html` / `dom` / `text`, сохраняет файл на диск |
| `browser_parse` | Структурный парсинг: meta/OG, заголовки, ссылки, таблицы, формы, JSON-LD, текст |
| `browser_images` | Список картинок `img` + CSS background; `download=true` скачивает в `images/` |
| `browser_download_image` | Скачать одну картинку по индексу, URL или CSS-селектору |
| `browser_click` | Клик по `ref`, CSS, тексту или координатам; человеческая траектория мыши |
| `browser_type` | Ввод текста с человеческим таймингом, `submit=true` → Enter |
| `browser_press` | Enter, Tab, Escape, Control+L и т.д. |
| `browser_scroll` | Прокрутка колесом |
| `browser_screenshot` | PNG/JPEG, full page или элемент, `annotate:true` с нумерованными метками; путь для `read_image` |
| `browser_tabs` | Список вкладок + состояние Chrome |
| `browser_close` | Закрыть одну вкладку Chrome; панель AI Browser остаётся |
| `browser_shutdown` | Закрыть весь AI Browser: вкладку в DSH-панели и Chrome |
| `browser_eval` | Выполнить JS в странице и получить JSON |
| `browser_network` | Запросы/ответы, статусы, заголовки и тела XHR/fetch/document |
| `browser_console` | console.* и pageerror |
| `browser_wait` | Ждать selector / текст / URL / network idle / задержку |

Клик и ввод используют не телепортацию, а человеческую траекторию: кубическая кривая Безье с
боковым изгибом, переменная скорость, дрожание, случайный перелёт цели на 3–15 px с короткой
коррекцией, пауза перед нажатием и уход курсора после клика. Между действиями курсор иногда
«живёт» — мелкие смещения на 1–3 px; колесо мыши прокручивает несколькими тиками с паузами.
Ввод символов идёт с задержками 30–250 мс, изредка с более длинными паузами.

### Полный scraping, кадры, shadow DOM и OCR

`browser_scrape` — основной инструмент для задач «собрать страницу целиком»: описан в разделе
«Главная фича». `browser_parse` (облегчённый вариант) возвращает структурированный JSON: `title`, `description`, `canonical`,
`favicon`, `meta` (OpenGraph/Twitter), `headings`, `links`, `tables`, `forms`, `jsonLd`, `feeds`
и видимый `text` с `wordCount`. Полный JSON сохраняется в `pages/*-parse-*.json`. Лимиты
(`maxLinks`, `maxImages`, `maxTables`, `maxTextChars`) и флаги `include*` управляют объёмом.

`browser_images` находит `img` и CSS `background-image`, возвращает URL, alt, natural/displayed
размеры, lazy-атрибуты и видимость. С `download:true` картинки скачиваются в `images/` через
контекст страницы (cookies + Referer), с ограничением `maxDownloads`, `minWidth`, `minHeight`.
`browser_download_image` сохраняет одну картинку по `index` из списка, по прямому `url` или по
`selector` (в том числе элемент с background-image). Для каждой загрузки возвращаются путь,
MIME, байты и размеры (PNG/JPEG/GIF/WebP/SVG/ICO). Data-URL и blob-картинки тоже поддержаны.

`browser_ocr` распознаёт текст с текущего экрана, элемента (`selector`) или локального файла
(`imagePath`), возвращает строки с координатами. Tesseract + языки eng/rus/hye уже в
зависимостях, дополнительный язык подхватывается из `@tesseract.js-data/<code>`.

`browser_vision` — локальное зрение без облака: YOLOS-tiny находит объекты COCO (person, car, bus,
chair, table, laptop, bottle, …) с confidence и pixel-боксами; Places365-ResNet18 определяет сцену
(`street`, `coffee shop`, `restaurant patio`, `forest`, `beach`, `office`, …). По умолчанию в ответ
входит и OCR. Модели лежат в `models/` и работают полностью локально (ONNX/WASM); интернет для
инференса не нужен. Они **не грузятся при старте**: первый `browser_vision` поднимает их, затем
через 60 с простоя они автоматически выгружаются (настраивается `BROWSERD_VISION_IDLE_MS` или
`visionIdleMs`). Агент может явно управлять этим:

```json
browser_vision { "action": "status" }
browser_vision { "action": "enable" }
browser_vision { "action": "disable" }
```

`enable` предзагружает обе модели, `disable` освобождает RAM; `analyze` (по умолчанию) сам
загрузит их при первом запросе. Для скриншота/элемента или `imagePath`:

```json
browser_vision { "tabId": "t1", "threshold": 0.35, "topk": 8 }
browser_vision { "imagePath": "/path/photo.jpg", "includeOcr": true }
```

`browser_attach` подключается к любому Chrome, запущенному с remote debugging, например
`--remote-debugging-port=9222`; `detach` не закрывает чужой браузер. `browser_profiles` управляет
обычными Chrome user-data-dir: `import` копирует профиль (куки, localStorage, логины, историю)
без кэшей и lock-файлов. Это не привязано к Google-аккаунту: любой Chromium-профиль. На Chrome
136+ remote debugging на стандартном user-data-dir может быть выключен; для реального профиля
удобнее `import` в копию или запуск Chrome с отдельным `--user-data-dir` и
`--remote-debugging-port=9222`.

Скриншоты: `browser_screenshot` умеет `fullPage`, `selector`, `format: "png"|"jpeg"`,
`quality`, `annotate:true` (нумерованные рамки + JSON с `ref`/координатами). Файлы лежат в
`screenshots/` и открываются через `read_image`.

Пример сценария для агента:

```text
browser_open  { url: "https://news.ycombinator.com" }
browser_snapshot {}
browser_click { ref: "e12" }
browser_source { format: "html" }        # полный HTML, файл в pages/
browser_search { query: "deepseek harness", engine: "google" }
```

Репозиторий сам является устанавливаемым bundle: корневой `package.json` содержит
`dsh.bundle.patch` и `dsh.client`, а `index.js` — Host-вход. Его можно поставить прямо из GitHub,
без локального клона и без публикации в npm:

```text
plugin_manager { action: "install_bundle", target: "github:ABproductionIT/Deepseek_harness_ai_browser_plugin" }
```

Для установки «одной ссылкой» используй именно `plugin_manager` (или Plugin Manager в Web UI):
он скачивает пакет **и включает bundle**. Команда CLI `dsh plugin --profile web add ...` — это
только `pnpm add`, она пакет скачивает, но не добавляет его в `dsh.profile.bundles`; после неё
bundle нужно включить в Plugin Manager.

Ссылка на репозиторий:
<https://github.com/ABproductionIT/Deepseek_harness_ai_browser_plugin>. Plugin Manager и DSH
устанавливают зависимости через `pnpm` (он должен быть в `PATH`), затем подключают
`plugin/cordis.patch.yml`: строку `aibrowser-chrome` и client-плагин AI Browser. `models/` и
исходники `browserd` уже внутри корневого пакета, поэтому после `pnpm install` ничего
дополнительно скачивать не нужно. Chrome/Chromium и Node.js ≥ 20.11 требуются на машине.

При первой git-установке pnpm может показать запрос на build-скрипты `sharp`, `tesseract.js`
и `protobufjs`. Это штатная защита pnpm (DSH покажет **Allow these scripts and retry**). Нажми
Allow один раз — после этого все зависимости, локальное зрение и OCR готовы без ручной установки.
Install из npm-архива с уже готовым `node_modules` этот шаг не требует.

Локальная установка без GitHub тоже остаётся: `target` может быть абсолютным путём к корню
репозитория (или к каталогу `plugin/` для старого локального варианта). Способ через
`scripts/install-dsh-plugin.mjs` — ручной fallback для профилей без Plugin Manager. Не включай
одновременно ручную `file://...` запись и bundle — иначе имена инструментов продублируются.

Пошаговая установка на чужую машину — в [INSTALL.md](INSTALL.md).

### Настройка плагина

Конфигурация живёт в bundle-строке `aibrowser-chrome`. Чтобы изменить её в профиле, добавьте в
`~/.dsh/profiles/web/cordis.patch.yml` override с тем же id. Учтите: совпадающий override заменяет
**весь** `config`, поэтому перечислите нужные поля целиком:

```yaml
- id: aibrowser-chrome
  config:
    endpoint: http://127.0.0.1:9333   # где слушает browserd
    autoStart: true                   # поднять browserd, если он не запущен
    headless: true                    # в DSH-панели без окна; false — показать Chrome
    chromePath: /usr/bin/google-chrome
    profileDir: /path/to/chrome-profile
    dataDir: /path/to/.browserd
    token: ""                         # если задан — Bearer-токен
    timeoutMs: 180000
```

---

## MCP

### stdio (для `dsh-mcp-client`)

```yaml
- insert:
    - id: aibrowser-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: browser
        transport: stdio
        command: node
        args: ["/АБСОЛЮТНЫЙ/ПУТЬ/bin/mcp-stdio.js"]
        failOnStartupError: true
```

Инструменты появятся как `mcp__browser__*`. **Не включайте одновременно** нативный плагин и MCP с
одинаковыми именами — выберите один способ.

### Streamable HTTP

```yaml
- insert:
    - id: aibrowser-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: browser
        transport: streamable-http
        url: http://127.0.0.1:9333/mcp
```

MCP-сервер отдаёт те же 28 инструментов и три ресурса:

- `browser://current/source` — HTML активной вкладки
- `browser://current/text` — видимый текст
- `browser://tabs` — список вкладок

Проверка без DSH:

```bash
node test/mcp-client.mjs
```

---

## REST API

Все ответы — JSON, ошибки — `{"error":"..."}`. Тело запроса — JSON. Порт по умолчанию `9333`,
слушает только `127.0.0.1`.

### Управление

| Метод | Путь | Тело / параметры |
|---|---|---|
| GET | `/healthz` | статус, версия, CDP-порт, `live` URL |
| GET | `/v1/health` | состояние Chrome, вкладок, пути |
| POST | `/v1/open` | `{url?, newTab?}` |
| POST | `/v1/navigate` | `{url, tabId?, waitUntil?}` |
| GET | `/v1/tabs` | список вкладок |
| POST | `/v1/select` | `{tabId}` |
| POST | `/v1/close` | `{tabId?}` |
| POST | `/v1/shutdown` | закрыть Chrome (сервис остаётся) |

### Страница

| Метод | Путь | Параметры |
|---|---|---|
| POST | `/v1/scrape` | `url?`, `tabId?`, `scrollToLoad?`, `include*`, `save?`, `directory?`, `inline?` |
| POST | `/v1/crawl` | `{url?\|urls?, maxPages?, maxDepth?, sameDomain?, includePattern?, excludePattern?, delayMs?}` |
| GET | `/v1/source` | `format=html\|dom\|text`, `selector?`, `maxChars?`, `save=1`, `inline=1` |
| GET | `/v1/snapshot` | `maxElements?`, `includeText?`, `textLimit?` |
| GET/POST | `/v1/parse` | `include*`, `maxLinks?`, `maxImages?`, `maxTables?`, `maxTextChars?`, `save?` |
| GET/POST | `/v1/images` | `maxImages?`, `download?`, `maxDownloads?`, `minWidth?`, `minHeight?`, `includeBackground?` |
| POST | `/v1/download-image` | `{url?\|index?\|selector?, name?, tabId?}` |
| GET/POST | `/v1/ocr` | `{tabId?, selector?, fullPage?, imagePath?, lang?, psm?}` |
| GET/POST | `/v1/vision` | `{tabId?/selector?/imagePath?, threshold?, topk?, includeOcr?}` |
| GET/POST | `/v1/attach` | `{action: attach\|detach\|status, cdpUrl?\|host?+port?}` |
| GET/POST | `/v1/profiles` | `{action: list\|current\|create\|use\|import\|remove, name?, sourceDir?}` |
| GET/POST | `/v1/sessions` | `{action: save\|list\|restore\|delete, name?, replace?}` |
| GET | `/v1/state` | `tabId?` — URL, readyState, scroll |
| POST | `/v1/screenshot` | `{fullPage?, selector?, inline?, format?, quality?}` |
| GET | `/v1/network` | `limit?`, `filter?`, `includeStatic?`, `includeBodies?` |
| GET | `/live` | Live-view Chrome для встраивания в Sidebar Browser (`/v1/screenshot?inline=1&save=0`) |
| GET | `/v1/console` | `limit?` |
| GET | `/v1/cookies` | `tabId?`, `urls?` |
| POST | `/v1/cookies` | `{cookies:[...]}` |

`format=html` — **оригинальный HTML ответа сервера** (тело document-ответа), `format=dom` —
сериализованный текущий DOM после JS, `format=text` — `innerText`. Полный исходник всегда
сохраняется в `pages/<timestamp>-<host>-<tab>.html` + `.json` с метаданными.

`inline=1` для `source` возвращает `text/html` (или `text/plain`), для `screenshot` — `image/png`.

### Действия

| Метод | Путь | Тело |
|---|---|---|
| POST | `/v1/click` | `{ref?\|selector?\|text?\|x?,y?, button?, clickCount?, tabId?}` |
| POST | `/v1/type` | `{text, ref?\|selector?, submit?, clear?, delayMs?, tabId?}` |
| POST | `/v1/press` | `{key, tabId?}` |
| POST | `/v1/scroll` | `{dy?, dx?, smooth?, tabId?}` |
| POST | `/v1/wait` | `{selector?\|text?\|urlContains?\|networkIdle?, timeoutMs?}` |
| POST | `/v1/eval` | `{script, tabId?}` |
| POST | `/v1/search` | `{query, engine?, maxResults?, screenshot?, captchaMode?, tabId?}` |
| GET | `/v1/captcha` | `{tabId?}` — статус капчи |
| POST | `/v1/captcha` | `{action: status\|solve\|wait, tabId?, timeoutMs?, screenshot?}` |
| POST | `/v1/captcha/solve` | `{tabId?, timeoutMs?, screenshot?}` |
| POST | `/v1/captcha/wait` | `{tabId?, timeoutMs?, screenshot?}` |

### Примеры

```bash
# поиск в Google
curl -s -X POST http://127.0.0.1:9333/v1/search \
  -H 'content-type: application/json' \
  -d '{"query":"deepseek harness plugins","engine":"google","maxResults":10}'

# полный HTML в файл + в ответ (без обрезки)
curl -s 'http://127.0.0.1:9333/v1/source?format=html&maxChars=0'

# snapshot и клик по ref
curl -s 'http://127.0.0.1:9333/v1/snapshot?maxElements=20'
curl -s -X POST http://127.0.0.1:9333/v1/click \
  -H 'content-type: application/json' -d '{"ref":"e3"}'

# сеть и консоль
curl -s 'http://127.0.0.1:9333/v1/network?limit=50'
curl -s 'http://127.0.0.1:9333/v1/console?limit=50'
```

Ответ `search`:

```json
{
  "ok": true,
  "captcha": false,
  "captchaType": "none",
  "captchaChallenge": false,
  "captchaSolved": true,
  "engine": "google",
  "query": "deepseek harness",
  "results": [{"title": "...", "url": "https://...", "displayUrl": "...", "snippet": "..."}],
  "stats": "About 3,070 results (0.23s)",
  "sourcePath": "/.../pages/....html",
  "screenshotPath": null,
  "elapsedMs": 9421
}
```

Если Google показал проверку, сервис сначала пробует нажать чекбокс «I'm not a robot» через
человеческую траекторию мыши (`captchaAction` в ответе). Если появился image/slider-челлендж,
ответ будет `ok:false`, `captcha:true`, `captchaType`, `captchaChallenge:true`,
`captchaDetail`, `screenshotPath` и `sourcePath`. Такой челлендж нужно пройти руками в видимом
окне Chrome, затем:

```bash
curl -s -X POST http://127.0.0.1:9333/v1/captcha/wait \
  -H 'content-type: application/json' -d '{"timeoutMs":60000}'
```

После решения сессия и cookies остаются в профиле, и следующие запросы обычно идут без проверки.
Автоматического решения картинок/слайдеров и платных CAPTCHA-ферм здесь нет — это было бы
нестабильно и нарушало бы правила сайтов; браузер ведёт себя как человек, а не обходит проверку.

---

## Почему капча не появляется

Проверено на этой машине: до включения WebGL Google отдавал `reCAPTCHA` на второй автоматический
поиск, после исправления — обычная выдача на нескольких запросах подряд.

Что делает сервис:

1. **Настоящий Chrome**, а не эмулятор. В DSH-панели он по умолчанию headless (окно не показывается);
   при `headless: false` окно видимо на `DISPLAY=:0`. Размеры и
   `outerWidth/outerHeight` как у обычного окна.
2. **Постоянный профиль** `.browserd/chrome-profile`: cookies, история, localStorage, сессии.
   Google видит вернувшегося пользователя, а не чистый контейнер.
3. **Никаких automation-флагов**: Chrome запускается вручную, без `--enable-automation`;
   `navigator.webdriver === false`; включён `--disable-blink-features=AutomationControlled`.
4. **WebGL включён** через SwiftShader (`--enable-unsafe-swiftshader --ignore-gpu-blocklist`), а
   `UNMASKED_RENDERER_WEBGL` маскируется под обычный Intel UHD 630. Отсутствие WebGL — сильный
   сигнал автоматизации: именно оно давало капчу.
5. **Человеческий ввод и мышь**: поиск набирается по символу с задержками 30–250 мс; курсор идёт
   по кривой Безье с изгибом, дрожанием, перелётом и коррекцией, паузами и уходом после клика;
   прокрутка — несколькими тиками колеса. Между действиями курсор слегка дрейфует.
6. **Встроенная обработка капчи**: `CaptchaManager` видит reCAPTCHA v2/enterprise, hCaptcha,
   Turnstile, Google `/sorry` и image/slider; нажимает чекбокс человеческой траекторией мыши,
   ждёт исчезновения виджета, а при челлендже останавливается и ждёт человека в видимом окне.
   Инструмент `browser_captcha` и REST `/v1/captcha*` дают статус/решение/ожидание.
7. **Один запрос за раз**, без параллельных вкладок и долбёжки.

Чего сервис не гарантирует: автоматическое решение image/slider-челленджей и смену IP. Если
IP/аккаунт уже помечены (VPN, датацентр, много запросов), капча возможна. Практические советы:

- запускайте на обычном домашнем IP;
- не делайте десятки поисков в минуту;
- один раз войдите в Google в этом профиле (окно видимое) — это резко снижает риск;
- можно указать `--profile /path/to/уже-прогретый-профиль`, но не используйте основной профиль
  Chrome одновременно с его копией;
- при челлендже решите его в окне и повторите запрос (`/v1/captcha/wait` или `browser_captcha`).

---

## Запуск и конфигурация

```bash
node bin/browserd.js [options]
```

| Флаг | По умолчанию | Смысл |
|---|---|---|
| `--port <n>` | `9333` | REST/MCP HTTP порт |
| `--cdp-port <n>` | `9334` | DevTools-порт Chrome |
| `--host <addr>` | `127.0.0.1` | адрес прослушивания |
| `--data-dir <path>` | `.browserd` | логи, PID, профиль по умолчанию |
| `--profile <path>` | `.browserd/chrome-profile` | `--user-data-dir` Chrome |
| `--chrome <path>` | `/usr/bin/google-chrome` | бинарь Chrome |
| `--headless` | выкл. | без окна (сильнее палится) |
| `--no-sandbox` / `--sandbox` | авто | принудительно вкл/выкл sandbox |
| `--token <t>` | — | требовать `Authorization: Bearer <t>` |
| `--warm` | выкл. | открыть Chrome сразу при старте |

Переменные окружения: `BROWSERD_PORT`, `BROWSERD_CDP_PORT`, `BROWSERD_HOST`,
`BROWSERD_DATA_DIR`, `BROWSERD_PROFILE_DIR`, `BROWSERD_PAGES_DIR`,
`BROWSERD_SCREENSHOTS_DIR`, `BROWSERD_DOWNLOADS_DIR`, `BROWSERD_IMAGES_DIR`,
`BROWSERD_SCRAPES_DIR`, `BROWSERD_MAX_IMAGE_BYTES`, `BROWSERD_TOKEN`,
`BROWSERD_CAPTURE_NETWORK_BODIES`, `BROWSERD_MAX_NETWORK_BODY_BYTES`,
`BROWSERD_MAX_NETWORK_BODY_CHARS`, `BROWSERD_OCR_LANG`, `BROWSERD_MODELS_DIR`,
`BROWSERD_VISION_IDLE_MS`, `BROWSERD_CDP_HOST`,
`BROWSERD_HEADLESS=1`, `BROWSERD_SANDBOX=on|off`, `BROWSERD_TIMEOUT_MS`,
`BROWSERD_NAV_TIMEOUT_MS`, `CHROME_PATH`, `DISPLAY`.

### Где лежат данные

```
.browserd/                 логи, PID, chrome.log
.browserd/chrome-profile/  постоянный профиль Chrome (cookies, история)
pages/                     сохранённый HTML/DOM/TXT/parse JSON + метаданные
screenshots/               PNG/JPEG скриншоты
images/                    скачанные изображения
scrapes/                   полные пакеты страниц и crawl-результаты
downloads/                 прочие скачанные файлы
```

Все каталоги можно переопределить. Профиль и cookies — персональные данные: не публикуйте
`.browserd/` и не запускайте сервис на внешнем интерфейсе без токена.

---

## AI Browser прямо в DSH (правая панель, где Terminal)

AI Browser — это **собственная вкладка правой Sidebar DSH**, а не встроенный iframe-браузер и не отдельное
окно. Плагин ставит свой client-плагин, который регистрирует тип вкладки `AI Browser` (kind `browser`),
а штатный iframe-браузер DSH отключает. Поэтому:

- вкладка **AI Browser** открывается в правой Sidebar **только когда в этом чате реально
  используется browser-инструмент** — клик по любому чату сам по себе браузер не открывает;
  запрос привязан к session id текущего mainView, поэтому не попадает в чужой чат. Если панель
  была свёрнута, она разворачивается. Отдельное окно не создаётся;
- пункт **AI Browser** всегда есть в guide; HTTP(S)-ссылки из чата открывают/переиспользуют эту же
  вкладку;
- ссылки из чата открываются **в AI Browser**, который через live-view навигирует реальный Chrome,
  а не внешний iframe и не системный браузер; Google больше не даёт `refused to connect`;
- **Chrome работает за панелью без окна** (headless) — никакое отдельное окно/вкладка Chrome не
  открывается; при желании видимого Chrome задайте `headless: false` в конфиге плагина;
- если AI сейчас управляет браузером, по центру live-панели появляется **Take control** (как в
  Cursor); после клика управление у тебя, появляется **Release control**. Если AI не активен,
  панель сразу твоя — можно кликать, скроллить и печатать без лишнего шага;
- **курсор ведёт себя как в браузере**: обычная стрелка, hand-pointer над ссылками/кнопками,
  text-курсор над полями ввода — hover уходит в Chrome;
- внутри панели есть кнопка **↗ Open in new window** — только она открывает AI Browser в отдельном окне;
- кадры идут из Chrome по CDP; клик по картинке, колесо, адресная строка, Back/Forward/Reload
  и **прямой ввод с клавиатуры** работают из панели: кликни по странице, затем печатай (Enter,
  Backspace, Tab, стрелки тоже уходят в Chrome); новые вкладки Chrome из `target=_blank`
  автоматически становятся активными в панели;
- команда/инструмент **`browser_shutdown`** закрывает именно вкладку AI Browser в DSH и
  выключает Chrome. `browser_close` закрывает только одну вкладку Chrome и панель не трогает.
  После закрытия панели авто-открытие не возвращает её в этой сессии;
- deep-операции остаются за `browser_*` (`scrape`, `vision`, `ocr`, …).

Live-view: `http://127.0.0.1:9333/live` (endpoint по умолчанию). Клиент берёт его оттуда; если
browserd запущен на другом порту, можно задать в консоли DSH:

```js
localStorage.setItem("aibrowser.liveUrl", "http://127.0.0.1:9345/live")
```

и перезагрузить DSH Web. Если browserd не запущен, Host-плагин поднимает его при старте профиля;
Chrome стартует только когда панель или инструмент реально запрашивает страницу.

Внутри live-view свои элементы управления: адресная строка **в самой панели** (не внешняя строка
DSH), Back/Forward/Reload, Take control / Release control и кнопка ↗. Прямой `/live?url=...` тоже
поддерживается. Вкладка **Browser** в правой панели теперь является AI Browser; штатный iframe DSH
отключён.

## MCP/DSH: как это устроено

- `bin/browserd.js` — единственный владелец Chrome. Держит CDP-подключение, вкладки, сетевые
  логи, сохранение исходников.
- `bin/mcp-stdio.js` — тонкий MCP-мост: инструменты ходят в REST, `browserd` поднимается лениво
  при первом вызове. Поэтому MCP discovery/probe не запускает Chrome и не тормозит старт DSH.
- корневой `package.json` — устанавливаемый bundle `@aibrowser/dsh-browser`: `dsh.bundle.patch`
  указывает на `plugin/cordis.patch.yml`, `dsh.client` отдаёт `plugin/client.js`; `index.js`
  реэкспортирует Host-вход. `models/`, `src/`, `bin/` и зависимости входят в этот же пакет;
- `plugin/index.js` регистрирует 28 инструментов на `ctx.tools` и поднимает `browserd` при
  необходимости; `plugin/` — исходники Host/client, а не отдельный обязательный пакет.
- `src/session.js` — вся логика страниц: source, snapshot, parse/images, refs, клики/ввод, поиск,
  сеть, консоль, скриншоты.
- `src/parser.js` — сбор метаданных, ссылок, таблиц, форм, JSON-LD, текста и картинок из DOM.
- `src/image-meta.js` — определение MIME и размеров PNG/JPEG/GIF/WebP/SVG без зависимостей.
- `src/content.js` — Readability + Markdown (turndown) для статей и полного текста.
- `src/ocr.js` — Tesseract.js с локальными языковыми данными eng/rus/hye.
- `src/vision.js` — YOLOS-tiny object detection и Places365 scene recognition на локальных ONNX.
- `models/` — YOLOS-tiny и Places365 ResNet18 + метки сцен (локальный инференс).
- `src/profiles.js` — generic Chrome user-data-dir: импорт, кэш-фильтр, активный профиль.
- `src/chrome.js` — запуск настоящего Chrome, CDP, sandbox-детект, stealth, повторное
  подключение к уже запущенному окну.
- `src/api.js` — HTTP-роутер и MCP Streamable HTTP.
- `src/mcp.js` — MCP-инструменты и ресурсы.
- `src/client.js` — общий HTTP-клиент с автозапуском сервиса.

---

## Безопасность

- Сервис слушает **только localhost**; при необходимости задайте `--token`.
- `browser_eval` выполняет произвольный JS в странице, а `browser_source` отдаёт всё содержимое
  страниц, включая токены в HTML. Не выставляйте порт наружу.
- На этой машине `chrome-sandbox` принадлежит `nobody`, поэтому Chrome запускается с
  `--no-sandbox` (иначе он вообще не стартует). Это снижает изоляцию рендерера: не открывайте в
  этом браузере недоверенные страницы без необходимости. На обычной системе с корректным
  setuid-root `chrome-sandbox` сервис автоматически использует sandbox.
- `--profile` содержит cookies/сессии. Ограничьте права на `.browserd/`.
- Плагин DSH доверенный: он лишь вызывает локальный REST.

---

## Диагностика

| Симптом | Что делать |
|---|---|
| Chrome не стартует | посмотрите `.browserd/chrome.log`; проверьте `CHROME_PATH`; попробуйте `--no-sandbox`; проверьте `echo $DISPLAY` |
| `No usable sandbox` | `--no-sandbox` (в контейнерах это норма) или починить owner/mode `chrome-sandbox` |
| Порт занят | `--port 9343 --cdp-port 9344` |
| Капча Google | решить в видимом окне, снизить частоту, проверить WebGL через `browser_eval`: `(()=>{const c=document.createElement('canvas');return !!c.getContext('webgl')})()` |
| Нет `browser_*` в DSH | `grep aibrowser ~/.dsh/profiles/web/cordis.patch.yml`; перезапустить `dsh web`; HMR может не подхватить новый пакет |
| `unknown tab` | вкладку закрыли; `browser_tabs`, затем `browser_open` |
| Профиль заблокирован | закрыть все окна Chrome с этим профилем; удалить `Singleton*` в профиле только если процесс мёртв |

Логи: `.browserd/browserd.log`, `.browserd/chrome.log`. Запуск с `BROWSERD_DEBUG=1` добавляет
stack trace в ответы 5xx.

---

## Тесты

```bash
node test/e2e.mjs          # REST: open → source → snapshot → click → screenshot → поиск Bing
node test/mcp-client.mjs   # MCP stdio: tools/list + calls
node test/plugin-mock.mjs  # плагин без DSH: регистрация и вызовы
node test/human-mouse.mjs  # траектория мыши: mousemove-события, кривизна, клик
node test/captcha-demo.mjs # reCAPTCHA v2 demo: детект и клик по чекбоксу
node test/parse-images.mjs # парсинг, список/скачивание картинок, JPEG-скриншот
node test/scrape.mjs       # scrape-пакет, shadow/iframe, network bodies, annotate, OCR, crawl
node test/vision.mjs       # локальные YOLOS objects + Places365 scene + OCR

# Например, для экземпляра на другом порту:
BROWSERD_PORT=9345 node test/human-mouse.mjs
BROWSERD_PORT=9345 node test/captcha-demo.mjs
```

`test/e2e.mjs` предполагает запущенный `browserd` (или поднимет его сам через клиент).

---

## Ограничения

- `format=html` — это исходный ответ сервера; для SPA после навигации без перезагрузки он может
  отставать от `format=dom`. Для актуального состояния используйте `dom`.
- Google иногда отдаёт зашифрованные редиректы `google.com/goto?url=...` — в таких результатах
  есть `displayUrl`, а ссылку можно открыть кликом в браузере.
- Скриншоты сохраняются в `screenshots/`; inline-режим отдаёт base64 только по запросу.
- MCP Streamable HTTP работает в stateless-режиме (POST); SSE-сессии не поддерживаются.
- Один экземпляр `browserd` на пару портов; второй экземпляр корректно завершится, если порт уже
  обслуживается.
