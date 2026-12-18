# Lupin Light Lab

Неофициальный современный веб-интерфейс для люксметра-пульсметра-яркомера **RADEX LUPIN** — полнофункциональная замена настольного RadexLight. Всё работает локально в браузере: живое измерение через Web Serial, осциллограмма и спектр, коэффициент пульсации по ГОСТ, чтение оригинальных `.bpulse`/`.pulse`.

## Быстрый старт

1. **Подключите LUPIN** к USB (Chrome или Edge, страница по HTTPS или `localhost`).
2. Нажмите **«Подключить»** — поток осциллограммы пойдёт сам, показания появятся через секунду.
3. Калибровка подтягивается сама: при подключении через **WebUSB** (Android и fallback на десктопе) `lumDiv`, корректирующий множитель, серийный номер и прошивка читаются из USB-серийника прибора. Если калибровка задана через **Web Serial**, при первом запуске введите два числа из утилиты коэффициентов (см. ниже) в поля «Корректирующий множитель» и «Пересчёт яркости» (по умолчанию 1.0 и 3.4 подходят большинству приборов). Ручные правки сохраняются и не затираются автоматически.

Подробный отчёт с доказательствами и границами знаний: [docs/research/radexlight-protocol.ru.md](docs/research/radexlight-protocol.ru.md). Форматы файлов: [docs/file-format.ru.md](docs/file-format.ru.md). Текущее состояние: [docs/project-status.ru.md](docs/project-status.ru.md).

## Возможности

- **Живое измерение** — USB CDC 921600 8N1, пакеты `OSCILLOSCOPE` (6000 отсчётов/с), Web Serial API (десктоп) и WebUSB CDC-ACM (Android).
- **Метрология, подтверждённая против оригинала** — парсер пакетов бит-в-бит (±3×10⁻⁶), пересчёт яркости через заводской `lumDiv` (кд/м² = лк / 3.4), коэффициент пульсации по ГОСТ `(max−min)/(2·среднее)`, спектр до 3000 Гц, доминирующие частоты.
- **Калибровка** — автоматическое чтение `lumDiv`, множителя, серийного номера и прошивки из USB-серийника через WebUSB; ручные значения сохраняются между сессиями. Серийник и прошивка попадают в метаданные `.lupinlab` и `.lsnap`.
- **Запись, снимки и архивы** — полный поток в `.lupinlab` с повторной обработкой; мгновенный снимок последних 1 с в `.lsnap` (открывается как архив или эталон); чтение оригинальных `.bpulse`/`.pulse` RadexLight как эталона поверх графиков.
- **Нормативные оценки** — профили помещений и работ, цветовые зоны по освещённости и пульсации.
- **PWA** — устанавливается, работает офлайн, демо-источник для проверки без прибора.

## Запуск

```powershell
npm install
npm run dev
```

Сборка и тесты:

```powershell
npm run build
npm test
npm run preview
```

Для подключения нужен Chrome или Edge (страница по HTTPS или `localhost`). Транспорт выбирается автоматически:

- **Windows / macOS / Linux / ChromeOS** — Web Serial API; при сбое WebSerial предусмотрен резервный переход на WebUSB. Дополнительно доступна кнопка **«WebUSB»** (читает калибровку из серийника там, где ОС разрешает WebUSB-доступ к устройству) и импорт калибровки из JSON/буфера обмена.
- **Android (Chrome / Edge / Brave)** — **WebUSB CDC-ACM** через USB OTG-кабель (Web Serial в Chromium на Android зависит от системного `SerialManager`, доступного только в Android 17+). Перед подключением полностью закройте другие USB-терминалы (например, Serial USB Terminal), чтобы они не удерживали прибор, и подтвердите запрос Android на доступ Chrome к USB-устройству.

Web Serial и WebUSB недоступны в Firefox/Safari; на iOS потребуется другой транспорт.

## Утилита коэффициентов

LUPIN не передаёт калибровку по UART — заводские коэффициенты (делитель яркости `lumDiv`, множитель) зашиты в USB-серийный номер, недоступный браузеру. Утилита на Go читает их напрямую (Windows/macOS/Linux):

```powershell
go build -C tools/lupin-coeffs -o lupin-coeffs.exe .
.\tools\lupin-coeffs\lupin-coeffs.exe
# вывод: JSON с lumDiv, multiplier, серийником и прошивкой
```

В приложении этот JSON можно **загрузить файлом** (`lupin-coeffs > calibration.json` → «Импорт калибровки (.json)») или **вставить из буфера обмена** одной командой:

```powershell
.\tools\lupin-coeffs\lupin-coeffs.exe | clip
# затем в приложении: «Вставить JSON из буфера»
```

Готовые бинарники под все платформы — в релизах.


## Технологии

- **Angular 22.2**, standalone-компоненты, signals и zoneless change detection;
- **ECharts 6** — легенда, tooltip, масштабирование, pan, экспорт PNG/SVG;
- Web Serial API, TypeScript 6, RxJS.

## Структура

- `src/app/services/measurement.service.ts` — состояние измерения, пауза, статистика, FFT и запись;
- `src/app/services/serial.service.ts` — Web Serial, пакеты LUPIN и ограниченный журнал;
- `src/app/services/demo.service.ts` — виртуальный источник;
- `src/app/components/chart-panel.component.ts` — жизненный цикл и управление ECharts;
- `src/app/components/terminal-dialog.component.ts` — диагностический HEX-терминал;
- `src/lib/lupin.ts` — инкрементальный разбор пакетов `OSCILLOSCOPE`;
- `src/lib/serial.ts` и `src/lib/webusb-cdc.ts` — выбор транспорта, Web Serial и USB CDC-ACM поверх WebUSB;
- `src/lib/analysis.ts` — статистика, коэффициент пульсации, FFT, доминирующие частоты;
- `src/lib/bpulse.ts` — чтение оригинальных файлов `.bpulse`/`.pulse`;
- `src/lib/snapshot-file.ts` — кодек односекундных снимков `.lsnap`;
- `tools/lupin-coeffs/` — утилита чтения заводской калибровки (Go);
- `research/` — инструменты read-only анализа официального ПО;
- `docs/research/` — результаты исследования.
