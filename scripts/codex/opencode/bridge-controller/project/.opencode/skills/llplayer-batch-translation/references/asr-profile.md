# Профиль Whisper и правила тюнинга

## Снимок CPU-профиля f20-live, 21 ноября 2026 года

- `ASREngine: FasterWhisper`, движок `faster-whisper-xxl.exe` 1.1.1.
- Модель `large-v3`, `--device cpu --compute_type float32 --threads 16`.
- `ExtraArguments: "--device cpu --compute_type float32 --threads 16 --hallucination_silence_threshold 3"`.
- `LanguageDetection: true`, `Language: en`, `Translate: false`.
- `AntiHallucination: true` → `--condition_on_previous_text False --no_speech_threshold 0.4 --vad_threshold 0.35`.
- `WordTimestamps: true` (F-19), `VadCueSnapping: true`, `ResegmentSubtitles: true`, `ASRSplitOnSilence: true`.
- `ASRDenoise: false`, `ASRPerSegmentLanguage: false`.
- `Prompt: ""` → LLPlayer не передаёт `--initial_prompt`; действует дефолт движка `auto`.
- CUDA доступна (`--checkcuda` → 1 устройство), но профиль MCP намеренно CPU.

Эффективная командная строка:

```
--output_format srt json --word_timestamps True --verbose True --beep_off
--model large-v3 --model_dir <manual>
--condition_on_previous_text False --no_speech_threshold 0.4 --vad_threshold 0.35
--device cpu --compute_type float32 --threads 16 --hallucination_silence_threshold 3
```

## Что включено и что нет

| Возможность | Статус |
| --- | --- |
| large-v3, float32, 16 потоков | ON |
| Anti-hallucination (3 флага) | ON |
| `--hallucination_silence_threshold 3` | ON (с 2026-11-21) |
| Word timestamps + JSON, VAD snapping, ре-сегментация, split on silence | ON |
| `--initial_prompt auto` (дефолт движка) | ON |
| Доменный prompt/hotwords | OFF |
| `--sentence`/`--standard` | OFF |
| `--batched` | OFF |
| Аудиофильтры `--ff_*` | OFF |
| `--diarize` | OFF |
| Пиннинг языка (`--language en`) | OFF |
| GPU/CUDA в этом CPU-профиле | OFF |

## Как проверять

1. Для CPU-задания моста возьми `cpu.configDirectory` из `.opencode/bridge-controller/runtime-settings.json`. Для отдельной диагностики Desktop используй обнаружение хоста его профиля. Не выводи учётные данные.
2. Прочитай `LLPlayer.Recognition.json` из каталога нужного профиля. Имя `f20-live` в старой квитанции не доказывает, что это активный профиль.
3. Сверить эффективные аргументы по `FlyleafLib\MediaPlayer\SubtitlesASR.cs` (`BuildCommand`, `AntiHallucinationArgsFor`).
4. Проверить `faster-whisper-xxl.exe --version` и `--checkcuda`.
5. Если процесс распознавания запущен — сверить его командную строку.

У CPU, GPU и Desktop разные привязки ControlHost. См. [справочник маршрутов](runtime-broker.md#llplayer).

## Политика партии

- В пакетной задаче профиль не менять без явного запроса пользователя.
- Основной прогон по умолчанию идёт на GPU после [проверки допуска](runtime-broker.md). CPU-профиль нужен для проверки спорных окон или для полного прогона по прямой просьбе пользователя.
- Любое изменение — один параметр за раз, с A/B и записью результата в память.

## A/B-протокол

1. Выбрать урок с известными ошибками (например, Knife Design или Shader Editor).
2. Baseline — текущий профиль. Эксперимент — ровно одно изменение.
3. Сравнить: термины, числа, имена, галлюцинации, `[неразборчиво]`, время.
4. Записать результат; при выигрыше закрепить, при проигрыше откатить.

Кандидаты по приоритету:

1. Доменный `Prompt`/`--hotwords` с глоссарием курса (Blender, EEVEE, Cycles, bevel, loop cut, knife, weighted normals, matcap, HDRI, Voronoi, Principled BSDF, Ico Sphere).
2. `--hallucination_silence_threshold` уже включён (3). При необходимости сравнить 2 (агрессивнее) и 4 (консервативнее); работает только при `WordTimestamps=true`.
3. GPU float16/bfloat16 — только если GPU свободен, с A/B по скорости и качеству.
4. Пиннинг языка для чисто английских курсов (`LanguageDetection=false`, `Language=en`).
5. Аудиофильтры для тихих дорожек (`--ff_loudnorm`, `--ff_speechnorm`) после прослушивания проблемного фрагмента.

Не включать без отдельного теста: `--sentence`/`--standard` (может конфликтовать с ре-сегментацией LLPlayer), `--batched` (снижает long-form качество), изменение `--vad_min_silence_duration_ms` (3000 мс по умолчанию).

## Журнал изменений профиля

- 2026-11-21: включён `--hallucination_silence_threshold 3` в `FasterWhisper.ExtraArguments` (f20-live). Бэкап: `LLPlayer.Recognition.json.pre-hallucination-silence-20261121.bak`. Профиль читается с диска на каждом задании; перезапуск ControlHost не нужен.
