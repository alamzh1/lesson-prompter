# 0012. Вход через подписку ChatGPT

## Контекст
Пользователь: «у человека есть подписка на чат гпт … вместо api он мог использовать свою подписку в этих целях», «вход через подписку ChatGPT (официальный Sign in with ChatGPT)». Подписку Claude делать нельзя: «Подписку Claude не делать — запрещено Anthropic». Факты протокола собраны в `.autopilot/2026-12-15-universal-session--wip/siwc-research.md` по документации OpenAI для открытых программ (раздел «ChatGPT plan usage»).

## Решение
- Источник «Подписка ChatGPT» — тот же Responses API (`hints/openai-provider.ts`, `plan: true`): токен входа как `Authorization: Bearer`, `store:false`, `stream:true`, `input` массивом, без запрещённых полей (`max_output_tokens`, `temperature`, `top_p`, `metadata`, `user`, `truncation`, `previous_response_id`). Длина ответа — только просьбой в промпте. Модели — `GET /v1/models`, `visibility == "list"`, поле `slug`, по умолчанию первая.
- Регистрации у OpenAI нет: открытая программа регистрируется у каждого пользователя динамически. Первый вход — `client_id=dynamic_agent_client`, `agent_name_hint=Lesson Prompter`, `ext_agent_host_id=urn:uuid:<v4>` (создаётся при первом входе, хранится в настройках `chatgptHostId`); выданный `client_id` приходит в ответе браузера и дальше используется для обмена, обновления, отзыва и повторного входа.
- Поток — `src/main/chatgpt/`: `pkce.ts` (PKCE S256, `state`/`nonce` по 256 бит, адрес входа, разбор ответа со сверкой `state` первым), `loopback.ts` (`http://127.0.0.1:<порт>/auth/callback`: порт 1455, занят — любой; только 127.0.0.1, сверка `Host`, ровно один ответ, страница без параметров, закрывается при успехе, отмене и таймауте 5 мин), `jwt.ts` (ID-токен: подпись RS256 по свежему JWKS, `iss`, `aud` = выданный `client_id`, `exp`, `nonce`, `sub`), `store.ts` (`chatgpt-auth.enc`: одна запись через `safeStorage`, 0600, временный файл и `rename`), `external.ts` (`shell.openExternal` только для страницы входа на хосте auth и ровно `https://chatgpt.com/settings/usage`), `auth.ts` (вход, обновление, выход).
- Вход без скоупа `chatgpt.tokens.use.direct` не сохраняется: ответ `not-eligible`, полученный refresh-токен отзывается.
- Обновление — за 5 минут до срока и после 401 от API (`invalidate`), строго одно на всех: refresh-токены одноразовые. Вход «истекает» (токены стёрты, `client_id` и почта остались для повторного входа) только на терминальных кодах обновления: `invalid_grant`, `invalid_refresh_token`, `token_expired`, `refresh_token_expired`, `refresh_token_invalidated`, `refresh_token_reused`, а также 400/401 без кода. 429, 408, 5xx, сеть и прочие 4xx — временный сбой: токены остаются, пока токен жив — работаем им, иначе ответ получает код `rate-limited`, `network` или `server`. 401 от API до первого текста роутер (`answer-router.ts`) повторяет один раз с обновлённым токеном.
- Выход: запись стирается сразу, затем отзыв refresh-токена (`token_type_hint=refresh_token`, один повтор); без сети вход всё равно стёрт. Файл удаляется целиком вместе с `client_id`: следующий вход регистрирует программу заново, и чужая регистрация не смешивается с новым аккаунтом.
- Коды ошибок наружу: вход — `cancelled`, `timeout`, `denied`, `not-eligible`, `network`, `server`, `bad-response`, `storage`; ответ — `usage-limit` (429 до потока и `response.failed` в потоке, ссылка «Лимиты»), `not-eligible` (`user_not_eligible`, `route_not_supported`, `chatpass_v2_*`, 403), `signed-out` (вход нужен или истёк), `unsupported_capability` со снимком — повтор без картинки. Другой источник сам не включается.
- Токены, коды, verifier не уходят в renderer (там только `{state, email?, error?}`), журнал (`sanitizeLogText` режет JWT и OAuth-параметры) и адреса. `LP_OPENAI_AUTH_BASE` действует только при `LP_E2E=1` и не в упаковке, только `http://127.0.0.1`.

## Почему так
- Без SDK и библиотек JWT: формат узкий (RS256), всё на `node:crypto`, `node:http` и `fetch`, каждое правило проверено тестом.
- Системный браузер, а не окно Electron: пароль ChatGPT не проходит через программу, работают менеджеры паролей и вход Google/Apple.
- Не используем `id_token_hint` и `login_hint`: адрес входа попадает в историю браузера, ID-токену там не место; выбор аккаунта — один лишний щелчок.

## Последствия
- Проверено только на подставных серверах (`e2e/fake-openai-auth.ts`, `e2e/fake-openai.ts`). Работает ли динамическая регистрация для этой программы без одобрения OpenAI — покажет первый настоящий вход; при отказе — текст `not-eligible`, остальные источники работают.
- `earliest_refresh_at` из ответа токенов не учитывается: смысл поля в документации не объяснён.
- Подписка не даёт распознавания речи: для OpenAI-распознавания по-прежнему нужен ключ.
