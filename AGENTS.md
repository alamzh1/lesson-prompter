<!-- autopilot:start -->
# Lesson Prompter

Electron-оверлей-суфлёр для живого разговора (урок, собеседование, встреча; режимов нет): конспект, ответ по кнопке — готовая фраза и опоры — через выбранный источник (подписка ChatGPT, ключ Anthropic или ключ OpenAI), звук с расшифровкой «Я/Собеседник» (по умолчанию локальный GigaAM v3; на выбор Deepgram, OpenAI, whisper), сеанс с полоской, настройки и мастер, экспорт урока, интерфейс на русском и английском.

## Команды

| Команда | Что делает |
|---------|------------|
| `env -u ELECTRON_RUN_AS_NODE npm ci` | Установить зависимости; postinstall качает бинарник Electron, около 129 МБ |
| `npm run build` | Нативный модуль (`native/build.mjs`, нужен `swiftc`) и сборка в `out/` |
| `env -u ELECTRON_RUN_AS_NODE npm start` | Запустить из `out/`; после правок сначала `npm run build`. Делает настоящий захват экрана (самопроверка) |
| `npm run check` | tsc, eslint и все юнит-тесты (953 прошли, 2 пропущены); при чужой папке `claude-swap/` см. камни |
| `npx vitest run src/main/invisibility/analyze.test.ts` | Один тест |
| `env -u ELECTRON_RUN_AS_NODE npm run test:e2e` | Сборка и весь Playwright; трогает компьютер, см. камни |
| `env -u ELECTRON_RUN_AS_NODE npx playwright test e2e/interview.spec.ts e2e/chat.spec.ts e2e/session.spec.ts e2e/settings.spec.ts e2e/notes.spec.ts e2e/tooltip.spec.ts e2e/providers.spec.ts e2e/settings-recovery.spec.ts e2e/lesson-guard.spec.ts e2e/journal.spec.ts e2e/security.spec.ts e2e/stt.spec.ts e2e/answer-source.spec.ts e2e/chatgpt.spec.ts --grep-invert "настоящие нажатия|без фокуса"` | E2E только на подставных серверах, после `npm run build` (159 прошли; `notes` «прокрутка хоткеями» нестабилен) |
| `env -u ELECTRON_RUN_AS_NODE LP_LOAD_SOAK_MINUTES=5 npm run test:load` | Нагрузочный прогон на подставных источниках; без переменной около 94 мин |
| `env -u ELECTRON_RUN_AS_NODE npm run dist` | Два неподписанных `.dmg` (arm64, x64) в `dist/` |
| `env -u ELECTRON_RUN_AS_NODE npm run dist:win` | NSIS-установщики x64 и arm64 в `dist/`, плюс общий `.exe` |
| `npm run dist:dir`, затем `npm run verify:package` | Проверка упаковки (предохранители Electron, нет шва, нативные файлы sherpa-onnx); руками, в `dist` не встроена |
| `env -u ELECTRON_RUN_AS_NODE LP_GIGAAM_E2E_MODEL=<папка модели> npx playwright test e2e/gigaam.spec.ts` | GigaAM в настоящем Electron; без переменной идут только тесты без модели |
| `LP_GAIN_REAL=<манифест> LP_GIGAAM_REAL_DIR=<папка модели> LP_GAIN_OUT=<файл> npx vitest run src/main/audio/gain-real.test.ts` | Настоящие Silero и GigaAM на записях; без переменной пропущен |
| `STT_BENCH_HOME=<папка с models/> python -I scripts/stt-bench/run.py <папка записей>` | Замер движков на своих записях (`docs/stt-benchmark.md`) |
| `node scripts/watch-memory.mjs` | Пишет `memory-log.csv` с памятью запущенного приложения на настоящем уроке |

## Где что

- Архитектура, поток данных, границы модулей, соглашения — `docs/architecture.md`.
- Почему так — `docs/adr/` (текущий путь ответа — 0011–0017: единый сеанс, вход ChatGPT, текст-файл, ключ OpenAI, миграция v4, роутер, модели OpenAI; 0006 и 0009 устарели); словарь слов проекта — `CONTEXT.md`; ручная проверка невидимости глазами — `docs/invisibility-check.md`; расчёт стоимости — `docs/cost.md`; замер движков речи — `docs/stt-benchmark.md`.
- Границы и правила проекта — `.autopilot/2026-12-15-universal-session/interfaces.md` (сборка единого сеанса; первая сборка — `.autopilot/2026-11-02-lesson-prompter/interfaces.md`).
- `src/main/index.ts` — композиция сервисов, старт, хоткеи, трей; `src/main/ipc-handlers.ts` — обработчики IPC; `src/shared/ipc.ts` — контракт `Api` и каналы.
- `src/main/window-manager.ts` — оверлей, контрольное окно, полоска; чистая геометрия — `window-geometry.ts`.
- `src/main/chatgpt/` — вход через подписку ChatGPT (ADR 0012): `pkce.ts` (PKCE, адрес входа, ответ браузера), `loopback.ts` (127.0.0.1, один ответ), `jwt.ts` (ID-токен по JWKS), `store.ts` (`chatgpt-auth.enc`), `external.ts` (что можно открыть в браузере), `auth.ts` (вход, обновление по одному, выход с отзывом).
- `src/main/interview/` — единственный путь ответа (ADR 0011, имена от бывшего «Собеседования»): `dialogue-manager.ts` (реплики и конец реплики по VAD), `interview-context.ts` (запрос), `interview-service.ts` (ответ по нажатию, отмена, варианты длины); общие с renderer `src/shared/interview.ts` (настройки, `SESSION_SYSTEM_PROMPT`, `parseAnswer`, лимиты), `question.ts` (классификатор вопроса), `interview-quality.ts` (`checkReply`); панель — `src/renderer/InterviewPanel.tsx`, лента с «Ответить на это» — `TranscriptPanel.tsx`.
- `src/main/invisibility/` — самопроверка; `src/main/answer-router.ts` — источник ответа (ключ Anthropic, ключ OpenAI, подписка ChatGPT); `src/main/hints/` — провайдеры `anthropic-provider.ts` и `openai-provider.ts` (Responses API, SSE); `src/main/notes/`, `audio/`, `stt/`, `session/` — конспект, звук, расшифровка, сеанс; `notes/profile-note.ts` — «Вставить текст» и перенос профиля кандидата в «Обо мне.md» после миграции 3→4 (`settings-migrations.ts`).
- `src/shared/` — то, что видят обе стороны: `llm.ts` (модели, `max_tokens`), `hotkeys.ts`, `stt.ts`, `check-colors.ts`.
- `src/main/stt/gigaam*.ts` — локальный движок: провайдер, процесс, его входной файл `gigaam-worker.ts`, загрузка модели; `src/main/audio/gain.ts` — громкость перед детектором; `src/shared/gigaam.ts` — закреплённый адрес и суммы модели, словарь.
- `src/main/journal.ts` — журнал ошибок в `logs/` и единственная функция очистки `sanitizeLogText`; `error-report.ts` — файл отчёта; `settings-file.ts` — резерв и починка `config.json`.
- `src/renderer/` — React + Zustand (`store.ts`); тексты — `strings.ts` и `strings-en.ts`.
- `native/system-audio.swift` — системный звук macOS; `resources/vad/` — модель Silero.
- `src/main/test-seam.ts` — шов `__lpTest` для E2E; тесты — `e2e/`, подставные серверы `e2e/fake-*.ts`, `e2e/cg-windows.swift` читает список окон macOS.

## Подводные камни

- `ELECTRON_RUN_AS_NODE=1` в окружении ломает запуск (SyntaxError про экспорт `BrowserWindow`): снимай через `env -u`.
- Preload при `sandbox: true` обязан быть CommonJS: формат и `.cjs` заданы в `electron.vite.config.ts`.
- Заливка контрольным цветом сверяется через `capturePage` (`window-manager.ts`): кадр без неё дал бы ложный зелёный (`check-service.ts`).
- macOS 26: первый за запуск захват растит окно на 32 px вверх; `setCheckFill(false)` возвращает размер.
- Атрибут `title` в интерфейсе запрещён: Chromium рисует подсказку отдельным окном вне защиты. Используй `src/renderer/Tooltip.tsx`; `e2e/tooltip.spec.ts` падает, если найдёт `[title]`.
- TypeScript держи на 6.x: так требует typescript-eslint.
- Без `swiftc` `native/build.mjs` только пишет ошибку; сборка идёт, остаётся один микрофон.
- `audio.spec`, `check.spec`, `focus.spec`, `window.spec` и тест с настоящими нажатиями действуют на компьютер: настоящий звук или захват экрана, нажатия, фокус. Когда за компьютером работают, их не запускают; для захвата терминалу нужно разрешение «Запись экрана» (без него `e2e/check.spec.ts` пропускает тест).
- При `LP_E2E=1` стартовая самопроверка берёт заглушку кадра; обычный запуск делает настоящий захват.
- E2E двигают окна на экране. Хоткеи глобальные, поэтому `workers: 1`; запущенное приложение занимает их, включая Cmd+Shift+стрелки.
- `focus.spec` падает на этой машине и на чистом HEAD (активное приложение, русская раскладка), причина не подтверждена. `e2e/notes.spec.ts` «прокрутка хоткеями» нестабилен, падает примерно в половине запусков.
- `test:load` при открытой крышке идёт ~94 мин; `caffeinate -i` закрытие крышки не отменяет. Разрыв журнала больше 90 с роняет тест. Журнал — `LP_LOAD_JOURNAL`: папку `test-results` очищает следующий запуск Playwright, пиши журнал в другое место.
- Код Windows здесь не запустить: платформу передают параметром (см. `osSupport`, `overlayWindowOptions`) и проверяют юнит-тестами.
- Кадры захвата и звук не пишутся на диск; renderer не лезет в системные API, только в `window.api`.
- Снимок основного монитора — только при включённом «Снимок к ответу» (`withScreen` верхнего уровня, по умолчанию выключен; переключатель в окне ответа и в настройках) и только к ответу по нажатию. Решает main (`interview-service.ts`), окно снимок не заказывает. `withScreen` ответа становится истиной только после удачного захвата; сбой, отказ или зависание дольше 3 с (`SCREEN_CAPTURE_TIMEOUT_MS`) дают ответ без снимка. Пока предупреждение текущей версии не закрыто (`welcomeVersion` в настройках меньше `WELCOME_VERSION` = 5 из `window-geometry.ts`; наружу — `welcomeShown`), `generate` отвечает `refused: 'welcome'`. Новая версия предупреждения — поднять `WELCOME_VERSION`: его увидят все заново.
- При `LP_E2E=1` захват по умолчанию в режиме `denied`: тест не снимет настоящий экран, даже включив переключатель. Нужен снимок — `setScreenMode('synthetic')` и `setSettings({ withScreen: true })`; `failed` и `hung` — сбой и зависание захвата; `screenCaptureCount()` считает кадры.
- Думание Claude считается в `max_tokens`: на Haiku 5.5 оно выключено, на Sonnet 5.5 `between_tools`, на Opus 5.5 не отключается (400). Значения в `src/shared/llm.ts`.
- Запрос к настоящим Anthropic и OpenAI ни разу не проверялся: ключей в разработке нет, всё идёт через `e2e/fake-anthropic.ts` и `e2e/fake-openai.ts` (распознавание, `/v1/responses`, `/v1/models`); `LP_API_BASE` только при `LP_E2E=1` и не в упакованной сборке. То же для `LP_STT_BASE` и `LP_OPENAI_BASE` (он и для ответов OpenAI).
- Ключ OpenAI один на распознавание и ответы: `openai-key.enc` (`sttKeys.for('openai')`). Новая установка начинает с источника «Подписка ChatGPT»: e2e с `freshDataDir({})` без следов использования без входа получают `signed-out` — ставьте `answerSource: 'anthropic'`.
- E2E без `--user-data-dir` оставляет папку данных.
- GigaAM работает только в `utilityProcess` (`gigaam-worker.ts`): 240 с звука одним куском роняет движок (`Ort::Exception`, аварийный выход), 120 с — 2 ГБ памяти. Поэтому предел 18 с и отдельный процесс; в main нативный модуль не загружай, внешние буферы в Electron запрещены.
- `sherpa-onnx-node` закреплён точно. npm ставит нативный пакет только под текущую систему, остальные докачивает `scripts/fetch-sherpa-natives.mjs` при упаковке и оставляет в `node_modules`: `npm ci` их уберёт, упаковка поставит снова.
- Hotwords GigaAM только с весом около 0,6: уже с 1,5 движок повторяет термин по кругу и портит посторонние фразы (WER 3,4 → 10 %, с 4 — 80 %).
- `npm ci --omit=dev` падает на postinstall: `install-electron` лежит в dev-зависимостях. После `--ignore-scripts` бинарника нет, а `electron-vite` падает с `Electron uninstall`.
- `mac.files` и `win.files` в `electron-builder.yml` начинаются с `out/**` и `package.json`: список из одних исключений electron-builder дополняет шаблоном «всё», и в `app.asar` уезжает весь проект с `.env`. `verify:package` это проверяет.
- Всё, что собирается в бандл интерфейса (React, zustand, markdown-it, dompurify), лежит в `devDependencies`: `dependencies` идут в установщик как есть, туда только то, что main загружает во время работы.
- `cpu` в журнале `test:load` — доля всей машины (`percentCPUUsage`): на M4 с 10 ядрами 3 % означают около 30 % одного ядра.
- Режимов нет (ADR 0011): `mode`, автоподсказки и автоответа нет, путь урока `hint-service`/`context`/`auto-hint` удалён. Каждый финал идёт в менеджер диалога, сам он ничего не запрашивает. Новое место очистки урока обязано звать `interview.reset()` (их два: `session` и `registerIpcHandlers`). Предметов и `DEFAULT_SYSTEM_PROMPT` нет: «Как отвечать» (`answerInstructions`, до 4000 знаков; перенесённое длиннее только сокращается) идёт блоком `<user_instructions>`, словарь один (`vocabulary`). Новые поля настроек — в `Settings`, `SETTINGS_SCHEMA` и `sanitizeSettings`, иначе store их не хранит; изменение старых — новым шагом миграции с тестами и e2e «миграция 3→4».
- Ответ, упёршийся в `max_tokens`, повторяется под новым `answerId`: окно начинает текст заново, а `mergeInterviewState` не держит обрезок.
- Менеджеру диалога нужны часы в эпохе `Date.now` с дробными мс (`performance.timeOrigin + performance.now()`): метки VAD и финалов — `Date.now`, а голое `performance.now()` сломало бы паузу.
- В e2e сеанса буфер обмена — память шва (`clipboardText`). Финал без событий голоса закрывает реплику только через 4 с (`FINAL_WAIT_MS`), а реплики одного говорящего до закрытия склеиваются: оборачивайте `injectFinal` в `injectVoice(…, true/false)` и ждите `interviewState().history`/`question`.
- `npm run check` падает на eslint из-за чужой неотслеживаемой `claude-swap/` в корне: `npx tsc --noEmit -p . && npx eslint . --ignore-pattern 'claude-swap/**' && npx vitest run` или убери папку.
- `isIncompleteUtterance`/`isInterviewQuestion` (`shared/question.ts`) общие для менеджера и сервиса; неопределённые «какие-то», «кто-нибудь», «чем угодно» вопроса не делают — частица после нормализации отдельное слово.
- Ответ модели — «фраза, пустая строка, `Опоры:`, пункты `- `»; делит его `parseAnswer` (`shared/interview.ts`) и в окне, и в экспорте, и для «Копировать» (только фраза). В ленте у реплик собеседника кнопка «Ответить на это» (`transcript-answer-this`).
- Вход ChatGPT проверен только на подставных `e2e/fake-openai-auth.ts` и `fake-openai.ts`: `LP_OPENAI_AUTH_BASE` только при `LP_E2E=1`, не в упаковке и только `http://127.0.0.1`. Системный браузер в e2e подменён швом (`lastBrowserUrl`); тест сам вызывает redirect URI. `shell.openExternal` — только через `chatgpt/external.ts`.
- Токены, коды и verifier ChatGPT не идут в renderer, журнал и адреса; `sanitizeLogText` режет JWT и OAuth-параметры. Refresh-токен одноразовый: обновление строго одно (`auth.ts`), не обновляй токен в обход него. Вход стирается только на терминальных кодах обновления (`invalid_grant`, `refresh_token_*`, `token_expired`, 400/401 без кода); 429, 408, 5xx и сеть — временный сбой с кодом `rate-limited`/`network`/`server`, токены остаются. Выход и вход другим аккаунтом (`sub`) сбрасывают `chatgptModel` и кэш списка моделей (`answerRouter.syncChatgptAccount` в `chatgpt.onChange`). Ключ OpenAI без выбранной модели: `resolve` берёт список `/v1/models` (кэш) и первую из `RECOMMENDED_OPENAI_MODELS`, что в нём есть.
- e2e «новая установка» с закрытым предупреждением пишет `schemaVersion` текущей версии: без неё миграция считает файл старым и ставит `answerSource: 'anthropic'`.
- `out/`, `dist/`, `test-results/`, `native/build/` — в `.gitignore`.

## Окружение

Node v26, npm 11. Переменные подписи из `.env.example` нужны только для `dist`, значения вписывает пользователь; без них сборка неподписанная.
- `CSC_LINK`, `CSC_KEY_PASSWORD` — сертификат подписи macOS и его пароль.
- `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` — нотаризация Apple.
- `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` — сертификат подписи Windows и его пароль.

Не из `.env.example`, ставятся командами и тестами:
- `LP_E2E=1` — включает тестовый шов; ставит `e2e/helpers.ts`. `LP_API_BASE`, `LP_STT_BASE`, `LP_OPENAI_BASE`, `LP_OPENAI_AUTH_BASE` — адреса подставных серверов.
- `LP_LOAD=1` — нагрузочный прогон (ставит `scripts/run-load.mjs`); `LP_LOAD_JOURNAL`, `LP_LOAD_SOAK_MINUTES`, `LP_LOAD_WARMUP_MINUTES`, `LP_LOAD_IDLE_SECONDS` — его настройки.
- `LP_PACKAGE=1` — сборка без шва (ставит `scripts/build-package.mjs`). `LP_WHISPER_REAL_DIR` — папка с движком и моделью для `src/main/stt/whisper-real.test.ts` (без неё тест пропущен).
- `LP_GIGAAM_E2E_MODEL`, `LP_GIGAAM_E2E_PHRASE` — настоящая модель и фраза для `e2e/gigaam.spec.ts`; `LP_LOAD_STT=gigaam` — нагрузочный прогон на настоящей модели; `LP_GAIN_REAL`, `LP_GIGAAM_REAL_DIR`, `LP_GAIN_OUT`, `LP_GAIN_OPTIONS` — `gain-real.test.ts`; `STT_BENCH_HOME` — папка с моделями для `scripts/stt-bench/`.

## Как здесь работает Autopilot

Сборка ведётся навыком `/autopilot`. Требования, спецификация и таски — в `.autopilot/`.
Прогресс — `.autopilot/dashboard.html`. Требование из `manifest.md` может снять
только пользователь. Прерванную сборку продолжает «продолжи автопилот».

### Правка без автопилота

Мелкий баг или доводка после сборки — обычная сессия, без прогона.

Сначала прочитай:
1. `.autopilot/PROGRESS.md` — что не доделано, известные баги, о чём договорились с пользователем.
2. Что правили после последней сборки — первая строка таблицы в «История git».
3. Только если правка их касается: почему сделано так — `docs/adr/`; что значат слова — `CONTEXT.md`;
   что именно просили — `manifest.md` в папке сборки (указана в начале `PROGRESS.md`).

После правки:
- коммит — по правилам из «История git»;
- строка в «Правки без автопилота» в `PROGRESS.md`: дата — что — почему;
- починенный пункт из «Не доделано» или «Известные баги» — удали;
- договорились с пользователем о том, что следующая сборка не должна пересматривать, —
  строка в «Договорились», его словами.

### История git

Целиком не читай — бери срез под вопрос:

| Вопрос | Команда |
|---|---|
| что правили после последней сборки | `git log --oneline "$(git log -1 --format=%h --grep='^Autopilot: сборка сдана')"..HEAD -- . ':(exclude).autopilot'` |
| всё, что делали ради требования | `git log --oneline --grep="R02"` |
| история файла | `git log --oneline -10 -- <файл>` |
| когда появился или исчез код | `git log --oneline -S "<фрагмент>"` |
| почему строка такая | `git blame -L <с>,<по> <файл>`, затем `git show <sha>` |
| что внутри коммита | `git show --stat <sha>` |

Срез длиннее ~30 коммитов — отдай его субагенту и возьми выжимку в десять строк.

Коммит: заголовок — что (`fix: даты в одном формате`), тело — почему, трейлер
`--trailer "Requirements: R02"`, если правка касается требования из `manifest.md`.
Заголовок `Autopilot: сборка сдана` пишет только автопилот — по нему находят последнюю сборку.
<!-- autopilot:end -->
