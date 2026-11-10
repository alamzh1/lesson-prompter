<!-- autopilot:start -->
# Lesson Prompter

Electron-оверлей для преподавателя онлайн-уроков: конспект, подсказки Claude, звук с расшифровкой (по умолчанию локальный GigaAM v3; на выбор Deepgram, OpenAI, whisper), сеанс с полоской, настройки и мастер, экспорт урока, интерфейс на русском и английском.

## Команды

| Команда | Что делает |
|---------|------------|
| `env -u ELECTRON_RUN_AS_NODE npm ci` | Установить зависимости; postinstall качает бинарник Electron, около 129 МБ |
| `npm run build` | Нативный модуль (`native/build.mjs`, нужен `swiftc`) и сборка в `out/` |
| `env -u ELECTRON_RUN_AS_NODE npm start` | Запустить из `out/`; после правок сначала `npm run build`. Делает настоящий захват экрана (самопроверка) |
| `npm run check` | tsc, eslint и все юнит-тесты (928 прошли, 2 пропущены); при чужой папке `claude-swap/` см. камни |
| `npx vitest run src/main/invisibility/analyze.test.ts` | Один тест |
| `env -u ELECTRON_RUN_AS_NODE npm run test:e2e` | Сборка и весь Playwright; трогает компьютер, см. камни |
| `env -u ELECTRON_RUN_AS_NODE npx playwright test e2e/interview.spec.ts e2e/chat.spec.ts e2e/session.spec.ts e2e/settings.spec.ts e2e/notes.spec.ts e2e/tooltip.spec.ts --grep-invert "настоящие нажатия|без фокуса"` | E2E только на подставных серверах, после `npm run build` |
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
- Почему так — `docs/adr/`; словарь слов проекта — `CONTEXT.md`; ручная проверка невидимости глазами — `docs/invisibility-check.md`; расчёт стоимости — `docs/cost.md`; замер движков речи — `docs/stt-benchmark.md`.
- `src/main/index.ts` — композиция сервисов, старт, хоткеи, трей; `src/main/ipc-handlers.ts` — обработчики IPC; `src/shared/ipc.ts` — контракт `Api` и каналы.
- `src/main/window-manager.ts` — оверлей, контрольное окно, полоска; чистая геометрия — `window-geometry.ts`.
- `src/main/interview/` — режим «Собеседование»: `dialogue-manager.ts` (реплики и конец реплики по VAD), `interview-context.ts` (запрос), `interview-service.ts` (генерация, авто, отмена, варианты длины); общие с renderer `src/shared/interview.ts` (настройки, промпт, лимиты), `question.ts` (классификатор вопроса), `interview-quality.ts` (`checkReply`); панель — `src/renderer/InterviewPanel.tsx`, `InterviewSection.tsx`; почему отдельно — ADR 0006.
- `src/main/invisibility/` — самопроверка; `src/main/hints/` — запрос к Claude; `src/main/notes/`, `audio/`, `stt/`, `session/` — конспект, звук, расшифровка, сеанс.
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
- Снимок основного монитора идёт с каждым ручным ответом (`hint-service.ts`, `request`); автоподсказка без снимка. Решает main: в `HintRequest` флага нет. `withScreen` становится истиной только после удачного захвата; сбой, отказ или зависание дольше 3 с (`SCREEN_CAPTURE_TIMEOUT_MS`) дают ответ без снимка и `screenSkipped`. Пока предупреждение не закрыто (`welcomeShown`), `request` возвращает `null`.
- При `LP_E2E=1` снимок к ответу по умолчанию в режиме `denied`: тесты не снимают настоящий экран, запрос уходит без картинки, к вопросу дописан `SCREEN_ABSENT_NOTE`, под ответом пометка. Нужен снимок — `setScreenMode('synthetic')`; `failed` и `hung` — сбой и зависание захвата.
- Думание Claude считается в `max_tokens`: на Haiku 5.5 оно выключено, на Sonnet 5.5 `between_tools`, на Opus 5.5 не отключается (400). Значения в `src/shared/llm.ts`.
- Запрос к настоящему Anthropic ни разу не проверялся: ключа в разработке нет, всё идёт через `e2e/fake-anthropic.ts` (`LP_API_BASE` только при `LP_E2E=1` и не в упакованной сборке). То же для `LP_STT_BASE` и `LP_OPENAI_BASE`.
- E2E без `--user-data-dir` оставляет папку данных.
- GigaAM работает только в `utilityProcess` (`gigaam-worker.ts`): 240 с звука одним куском роняет движок (`Ort::Exception`, аварийный выход), 120 с — 2 ГБ памяти. Поэтому предел 18 с и отдельный процесс; в main нативный модуль не загружай, внешние буферы в Electron запрещены.
- `sherpa-onnx-node` закреплён точно. npm ставит нативный пакет только под текущую систему, остальные докачивает `scripts/fetch-sherpa-natives.mjs` при упаковке и оставляет в `node_modules`: `npm ci` их уберёт, упаковка поставит снова.
- Hotwords GigaAM только с весом около 0,6: уже с 1,5 движок повторяет термин по кругу и портит посторонние фразы (WER 3,4 → 10 %, с 4 — 80 %).
- `npm ci --omit=dev` падает на postinstall: `install-electron` лежит в dev-зависимостях. После `--ignore-scripts` бинарника нет, а `electron-vite` падает с `Electron uninstall`.
- `mac.files` и `win.files` в `electron-builder.yml` начинаются с `out/**` и `package.json`: список из одних исключений electron-builder дополняет шаблоном «всё», и в `app.asar` уезжает весь проект с `.env`. `verify:package` это проверяет.
- Всё, что собирается в бандл интерфейса (React, zustand, markdown-it, dompurify), лежит в `devDependencies`: `dependencies` идут в установщик как есть, туда только то, что main загружает во время работы.
- `cpu` в журнале `test:load` — доля всей машины (`percentCPUUsage`): на M4 с 10 ядрами 3 % означают около 30 % одного ядра.
- Режим собеседования не трогает `hint-service.ts`, `context.ts` и `DEFAULT_SYSTEM_PROMPT`: свой сервис и каналы `interview:*`. В нём финал идёт в менеджер диалога вместо автоподсказки урока; новое место очистки урока обязано звать `interview.reset()` (их два: `session` и `registerIpcHandlers`).
- Ответ собеседования, упёршийся в `max_tokens`, повторяется под новым `answerId`: окно начинает текст заново, а `mergeInterviewState` не держит обрезок.
- Менеджеру диалога нужны часы в эпохе `Date.now` с дробными мс (`performance.timeOrigin + performance.now()`): метки VAD и финалов — `Date.now`, а голое `performance.now()` сломало бы паузу.
- В e2e собеседования автоответ требует `setInterviewListening(true)` шва (настоящий звук не открывается), буфер обмена — память шва (`clipboardText`). Пока реплика открыта, ручная генерация отвечает `no-question`: ждите `interviewState().question`.
- `npm run check` падает на eslint из-за чужой неотслеживаемой `claude-swap/` в корне: `npx tsc --noEmit -p . && npx eslint . --ignore-pattern 'claude-swap/**' && npx vitest run` или убери папку.
- Снимок в собеседовании только при включённом «Снимок к ответу» и ручном запросе; автоответ требует закрытого предупреждения и идущего прослушивания; `isIncompleteUtterance`/`isInterviewQuestion` (`shared/question.ts`) общие для менеджера и сервиса.
- `out/`, `dist/`, `test-results/`, `native/build/` — в `.gitignore`.

## Окружение

Node v26, npm 11. Переменные подписи из `.env.example` нужны только для `dist`, значения вписывает пользователь; без них сборка неподписанная.
- `CSC_LINK`, `CSC_KEY_PASSWORD` — сертификат подписи macOS и его пароль.
- `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` — нотаризация Apple.
- `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` — сертификат подписи Windows и его пароль.

Не из `.env.example`, ставятся командами и тестами:
- `LP_E2E=1` — включает тестовый шов; ставит `e2e/helpers.ts`. `LP_API_BASE`, `LP_STT_BASE`, `LP_OPENAI_BASE` — адреса подставных серверов.
- `LP_LOAD=1` — нагрузочный прогон (ставит `scripts/run-load.mjs`); `LP_LOAD_JOURNAL`, `LP_LOAD_SOAK_MINUTES`, `LP_LOAD_WARMUP_MINUTES`, `LP_LOAD_IDLE_SECONDS` — его настройки.
- `LP_PACKAGE=1` — сборка без шва (ставит `scripts/build-package.mjs`). `LP_WHISPER_REAL_DIR` — папка с движком и моделью для `src/main/stt/whisper-real.test.ts` (без неё тест пропущен).
- `LP_GIGAAM_E2E_MODEL`, `LP_GIGAAM_E2E_PHRASE` — настоящая модель и фраза для `e2e/gigaam.spec.ts`; `LP_LOAD_STT=gigaam` — нагрузочный прогон на настоящей модели; `LP_GAIN_REAL`, `LP_GIGAAM_REAL_DIR`, `LP_GAIN_OUT`, `LP_GAIN_OPTIONS` — `gain-real.test.ts`; `STT_BENCH_HOME` — папка с моделями для `scripts/stt-bench/`.
