# outages-data

[![Збір розкладів](https://github.com/mrkaktuz/outages-data/actions/workflows/collect.yml/badge.svg)](https://github.com/mrkaktuz/outages-data/actions/workflows/collect.yml)
![останнє оновлення](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/status.svg)
![ДТЕК КРЕМ](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/dtek-krem.svg)
![ДТЕК КЕМ](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/dtek-kem.svg)
![ДТЕК ДНЕМ](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/dtek-dnem.svg)
![ДТЕК ОЕМ](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/dtek-oem.svg)
![YASNO Київ](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/yasno-kyiv.svg)
![YASNO Дніпро](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/yasno-dnipro.svg)
![Житомиробленерго](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/ztoe.svg)
![Миколаївобленерго](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/mykolaiv.svg)
![Черкасиобленерго](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/cherkasy.svg)
![Львівобленерго](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/lviv.svg)
![Прикарпаттяобленерго](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/ivano-frankivsk.svg)
![Рівнеобленерго](https://raw.githubusercontent.com/mrkaktuz/outages-data/data/badges/rivne.svg)

> [!NOTE]
> Сайти операторів часом блокують доступ за країною, тому збір використовує проксі.
> Якщо сайт не відповідає, у файлі лишається попередній графік. Перед показом
> перевіряйте `status.ok`: якщо `false`, графік може бути неактуальним.

Універсальний збирач графіків відключень електроенергії. Рендерить сайти
операторів реальним браузером, нормалізує дані в стабільний JSON і кожні ~5 хв
публікує його в окрему orphan-гілку **`data`** через GitHub Actions.

Архітектура незалежна від джерела: спільне ядро + по одному адаптеру на оператора.

## Джерела

| id          | Оператор                                    | Регіон             |
|-------------|---------------------------------------------|--------------------|
| `dtek-krem` | ДТЕК Київські регіональні електромережі     | Київська область   |
| `dtek-kem`  | ДТЕК Київські електромережі                  | місто Київ         |
| `dtek-dnem` | ДТЕК Дніпровські електромережі              | Дніпропетровська область |
| `dtek-oem`  | ДТЕК Одеські електромережі                  | Одеська область    |
| `yasno-kyiv`   | YASNO, ті самі черги, що в `dtek-kem`  | місто Київ         |
| `yasno-dnipro` | YASNO, черги ДнЕМ і ЦЕК                | Дніпропетровська область |
| `ztoe`      | Житомиробленерго                            | Житомирська область |
| `mykolaiv`  | Миколаївобленерго                           | Миколаївська область |
| `cherkasy`  | Черкасиобленерго                            | Черкаська область |
| `lviv`      | Львівобленерго                              | Львівська область |
| `ivano-frankivsk` | Прикарпаттяобленерго                  | Івано-Франківська область |
| `rivne`     | Рівнеобленерго                              | Рівненська область |

Незалежно від того, як саме оператор віддає дані, колектор зводить усе до одного
формату. Джерела відрізняються механізмом отримання:

- **ДТЕК** (`dtek-*`) вбудовує розклад у глобальний об'єкт
  `window.DisconSchedule` і стоїть за анти-бот захистом Imperva Incapsula, тому
  потрібен headless-браузер — звичайний HTTP-запит повертає лише заглушку.
- **YASNO** (`yasno-kyiv`, `yasno-dnipro`) має відкритий JSON-API, без браузера.
  Це окремі файли для Києва і Дніпра, з тими самими номерами черг, що й у
  `dtek-kem` та `dtek-dnem`. Графік є на сьогодні й завтра, тижневого шаблону і
  банера немає. Для черг ЦЕК (`1001.1`…`1006.2`) беріть `yasno-dnipro`: на сайті
  ДТЕК для них є лише тижневий шаблон.
- **Житомиробленерго** (`ztoe`) віддає розклад звичайним HTML — таблицею з
  кольоровими комірками (червона = відключення) по 48 півгодинних слотів на чергу.
  Колектор рендерить сторінку браузером (вона у `windows-1251`) і перетворює
  таблицю в ту саму структуру `DisconSchedule`, що й ДТЕК.
- **Миколаївобленерго** (`mykolaiv`) має відкритий JSON-API (`off.energy.mk.ua`,
  без анти-бот захисту), тож збирається без браузера — три ендпоінти (черги,
  півгодинні слоти, активний розклад) об'єднуються в інтервали.
- **Черкасиобленерго** (`cherkasy`) публікує графік новинами на своєму сайті:
  перший допис на день і далі «Оновлено…». Колектор бере їх з API сайту, без
  браузера. Після оновлення години, що вже минули, лишаються такими, як їх
  оголошували раніше. Якщо допис не вдалося прочитати повністю, це збій
  (`parse_error`), а не «відключень немає».
  Окремі графіки для частини області (як на Уманщині в листопаді 2026) не
  враховуються.
- **Львівобленерго** (`lviv`), **Прикарпаттяобленерго** (`ivano-frankivsk`) і
  **Рівнеобленерго** (`rivne`) збираються без браузера: перші два з відкритих
  JSON-API, третє з таблиці на сайті. Діє те саме правило: що не читається
  повністю, те збій.

## Зміни в даних

Що додалося, для тих, хто бере дані звідси. Формат документа не змінювався.

- **Січень 2027** — Черкаська область: `cherkasy.json`; Львівська: `lviv.json`;
  Івано-Франківська: `ivano-frankivsk.json`; Рівненська: `rivne.json`.
- **01.01.2027** — YASNO: `yasno-kyiv.json` і `yasno-dnipro.json`, окремо від
  `dtek-kem` і `dtek-dnem`. У `yasno-dnipro` є справжній графік для черг ЦЕК.

## Веб-перегляд

Гілка **`web`** містить статичну сторінку для перегляду графіків: вибір
регіону, вибір дати (з доступних у даних) і таблиця черги×години з
півгодинною деталізацією. Дані вона читає напряму з гілки `data`
(клієнтом, без сервера) і перечитує кожні ~5 хв.

Постійна адреса: **https://svitlo.yydev.top** (GitHub Pages з гілки `web`,
власний домен через CNAME; `mrkaktuz.github.io/outages-data` редіректить туди).

## Опубліковані дані

У гілці `data`:

- `data/<source>.json` — повний розклад одного оператора (усі групи/підгрупи);
- `data/index.json` — зведення по всіх джерелах (регіон, час оновлення, статус);
- `data/log.jsonl` — історія запусків, по одному JSON-об'єкту на рядок
  (найновіші — в кінці, зберігаються останні 1000 записів). Записуються запуски
  зі змінами чи збоями, а також один «тихий» запуск щогодини (heartbeat);
- `data/badges/<source>.json` та `data/badges/status.json` — Shields.io
  endpoint-бейджі стану кожного джерела та загальний «останнє оновлення»;
- `data/hidden/<source>.json` — не для показу: що віддав пошук за адресою на сайті
  ДТЕК, коли на самій сторінці графіка не було. З'являється лише після такого випадку.

Споживати напряму, напр.:

```
https://raw.githubusercontent.com/mrkaktuz/outages-data/data/dtek-krem.json
```

### Формат документа (`<source>.json`)

```jsonc
{
  "schemaVersion": "1.0",
  "source": { "id": "dtek-krem", "name": "…", "region": "…", "url": "…" },
  "updatedAt": "2026-06-29T12:00:00+03:00",   // коли дані востаннє реально змінились
  "status": {
    "ok": true,
    "code": "ok",                              // ok | waf_blocked | timeout | parse_error | no_data
    "message": null,
    "contentHash": "sha256:…",
    "sourceUpdatedAt": "29.06.2026 12:00"      // мітка «оновлено» з самого сайту, якщо є
  },
  "notice": {                                  // банер «Увага» (dtek-*), інакше null
    "text": "За наказом НЕК Укренерго 06.12 діють стабілізаційні відключення…",
    "fetchedAt": "2026-12-06T21:30:05+02:00"   // коли банер прочитано зі сторінки
  },
  "groups": ["1.1", "1.2", "…"],
  "schedules": {
    "1.1": {
      "group": "1",
      "subgroup": "1",
      "name": "Черга 1.1",
      "intervals": [
        { "start": "2026-06-29T08:00:00+03:00",
          "end":   "2026-06-29T12:00:00+03:00",
          "kind":  "off",        // off | possible
          "type":  "planned",    // planned | possible | emergency | stabilization
          "origin": "preset" }   // preset | fact
      ]
    }
  },
  "raw": { "preset": { /* як на сайті */ }, "fact": { /* як на сайті */ } }
}
```

**Немає графіка чи немає відключень.** У `cherkasy`, `lviv`, `ivano-frankivsk` і
`rivne` це різні речі:

- `groups` порожній, `status.ok: true` — оператор графіка не опублікував. Чи буде
  світло, невідомо, але це не збій;
- у `groups` усі 12 черг, а в черги порожній `intervals` — графік є, і відключень
  для цієї черги не оголошено;
- `status.ok: false` — збір не вдався, дані старі.

Графік на завтра з'являється ввечері. Поки у файлі лише один із двох днів, про
інший висновків не робіть.

Екстрені відключення в `yasno-kyiv` і `yasno-dnipro`: коли YASNO позначає, що графік не діє,
увесь час доби поза плановими відключеннями отримує `kind: "possible"`,
`type: "emergency"`. Тобто світло може зникнути будь-коли.

Час — абсолютний ISO 8601 з київським зсувом (з урахуванням переходу на літній/
зимовий). Тижневий шаблон (`preset`) розгортається на горизонт 7 днів; фактичні
дані на сьогодні/завтра (`fact`) перекривають шаблон на свої дати. Одна невдала
спроба ще не збій: `status.ok` стає `false` після кількох невдалих запусків поспіль
(зазвичай 15 хв). Тоді попередні `groups`/`schedules`/`raw` зберігаються, змінюються лише `status`/
`updatedAt` — споживач ніколи не отримає порожній файл.

`notice` — банер «Увага» зі сторінки відключень ДТЕК (блоки `.m-attention__text`):
чистий текст без тегів, розриви рядків — `\n`, однакові блоки — один раз, до
4000 символів. `text: ""` — сторінку прочитано, а банера немає. `null` — джерело
без банера (усі, крім dtek-*) або банер ще жодного разу не вдалося прочитати. При збої
зберігається попередній `notice` зі старим `fetchedAt`, тож про свіжість судіть за
`fetchedAt`. Поки текст той самий, `fetchedAt` оновлюється не частіше ніж раз на
10 хв (`NOTICE_REFRESH_MS`), щоб не комітити кожне опитування; новий текст
публікується одразу. Зміна банера не вважається зміною даних: `updatedAt`,
`contentHash` не змінюються, сповіщень немає.

Файли джерел змінюються лише за змістовної зміни (розклад, статус або власна
мітка `sourceUpdatedAt` оператора), тож `updatedAt` означає останню реальну
зміну, а не час опитування. Так само `log.jsonl` фіксує запуск, якщо той має
що сказати (змінились дані або стався збій), а «тихі» запуски — раз на годину
як heartbeat. Тому коміт у гілку `data` робить не кожне з ~270 опитувань на добу:

```jsonc
{ "runAt": "2026-06-29T13:33:55+03:00", "durationMs": 1200, "ok": true,
  "changed": true,                                  // чи змінився хоч один файл джерела
  "sources": [
    { "id": "dtek-krem", "status": "ok", "ok": true, "groups": 12,
      "changed": true, "sourceUpdatedAt": "29.06.2026 10:23" }
  ] }
```

## Локальний запуск

```bash
npm ci
npx playwright install --with-deps chromium

node src/index.js                  # усі джерела -> ./data
node src/index.js --source dtek-krem
node src/index.js --out ./out --attempts 3

npm test                           # юніт-тести (браузер не потрібен)
```

Змінні середовища: `LOG_LEVEL` (`debug|info|warn|error`), `STORAGE_STATE_PATH`
(зберігати cookies браузера між запусками), `DTEK_DATA_TIMEOUT_MS` (очікування
завантаження даних, типово 60000).

## Додати джерело

1. Створіть адаптер `{ id, displayName, region, url, fetch, parse }`
   (див. `src/sources/dtek/adapter.js`). Для іншого регіону ДТЕК достатньо
   викликати `createDtekAdapter({...})`, як у `src/sources/dtek/dtek-krem.js`.
2. Зареєструйте його в `src/sources/registry.js`.

Ядро, нормалізація, публікація та CI змін не потребують.

## Структура

```
src/
  core/      schema, time (Київ/ISO), browser (Playwright + Incapsula),
             pipeline, publish, errors, logger
  sources/   реєстр + адаптери операторів
test/        юніт-тести + фікстури
.github/workflows/collect.yml   запуск за розкладом -> гілка data
AGENTS.md                       контекст проєкту для розробників/агентів
```

## Сповіщення в Telegram (опційно)

Колектор може слати повідомлення в Telegram:

- **оновлення графіків** (змінився розклад) — беззвучно;
- **збій** джерела (кілька невдалих запусків поспіль) та **відновлення** — зі звуком;
- оновлення `yasno-*` — лише поки відповідний сайт ДТЕК не читається, щоб не
  повторювати ту саму новину;
- проксі перестав чи знову почав відповідати;
- коли все стабільно — нічого (без спаму).

Токен бота **не зберігається в репозиторії** — лише як зашифровані секрети
GitHub Actions (маскуються в логах). У **Settings → Secrets and variables →
Actions** додайте:

- `TELEGRAM_BOT_TOKEN` — токен бота від @BotFather;
- `TELEGRAM_CHAT_ID` — chat id (напр. від @userinfobot; для груп — від'ємний);
- `TELEGRAM_THREAD_ID` — *опційно*, id підтеми (topic) для груп-форумів.

Без цих секретів сповіщення просто вимкнені.

## Запуск через зовнішній планувальник

Єдиний тригер workflow — `workflow_dispatch`. GitHub-cron свідомо не
використовується (best-effort/тротлиться, жоден інтервал не гарантований).
Запуск ініціює зовнішній планувальник (systemd timer / cron на сервері,
cron-job.org, UptimeRobot тощо) через GitHub API.

Безтокенового URL немає — потрібен fine-grained PAT на цей репозиторій з правом
**Actions: read and write**:

- **URL:** `https://api.github.com/repos/<owner>/outages-data/actions/workflows/collect.yml/dispatches`
- **Method:** `POST`, **Body:** `{"ref":"main"}`
- **Headers:** `Authorization: Bearer <PAT>`, `Accept: application/vnd.github+json`,
  `X-GitHub-Api-Version: 2022-11-28`
- Успіх — `204 No Content`. PAT зберігається лише в планувальнику.

**Без накладок.** Одна збірка триває ~3–4 хв. Workflow має
`concurrency: collect` (паралельні запуски не виконуються — максимум один у
черзі), а на сервері варто додатково пропускати dispatch, якщо запуск уже
активний — тоді фактичний інтервал ніколи не буде меншим за тривалість збірки:

```bash
API=https://api.github.com/repos/<owner>/outages-data/actions/workflows/collect.yml
active=$(curl -fsS -K dispatch.curl.conf "$API/runs?per_page=20" \
  | jq '[.workflow_runs[]|select(.status=="queued" or .status=="in_progress")]|length')
[ "${active:-0}" -gt 0 ] && { echo "busy"; exit 0; }
curl -fsS -K dispatch.curl.conf -X POST "$API/dispatches" -d '{"ref":"main"}'
```

## Ліцензія

- **Дані** (гілка `data`) — вільні, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/):
  використовуйте як завгодно зі згадкою джерела.
- **Код колектора** (`main`) і **веб-сторінка** (`web`) — source-available:
  перегляд, локальний запуск і форки для PR дозволені; публічне розгортання
  копій, комерційне використання та видалення авторства — заборонені.

Повний текст — у [LICENSE](LICENSE).

## Примітки

- `schedule`-workflow запускається лише з default-гілки, а 5-хвилинний cron —
  best-effort (може затримуватись/пропускатись під навантаженням).
- Публікація використовує вбудований `GITHUB_TOKEN` (`contents: write`); PAT для
  пушу в гілку `data` цього репозиторію не потрібен.
- Інтеграція для Home Assistant планується окремим репозиторієм і споживатиме
  опублікований тут JSON.
