# myklip sidecar recipes (`.md` / `.txt` / `.json`)

A sidecar recipe lets an agent (or you) pre-fill **every** upload setting in Drive, so the
myklip form is already complete when the video is picked. Two formats work: `key: value`
text (markdown or plain text) and JSON.

## How myklip finds it

1. The recipe lives in the **same Drive folder** as the video.
2. Any of these extensions works: `.md`, `.markdown`, `.txt`, `.text`, `.json`, or a Google Docs file.
3. The file name must match the video's name **without** its extension:

   | video           | recipe it finds             |
   | --------------- | --------------------------- |
   | `clip-01.mp4`   | `clip-01.md`, `clip-01.txt`, `clip-01.json` |
   | `promo.MOV`     | `promo.md`, `promo.txt`     |
   | `video final.mp4` | `video final.md`          |

4. When you click a video in Drive, myklip reads the recipe and fills the form. A banner
   above the form shows what was applied and offers **Undo**. Nothing is uploaded until
   you press **Upload to YouTube**.
5. File size limit: 256 KB per recipe.

## File format

myklip tries **JSON first**, then falls back to `key: value` lines. Either works in a
`.md` / `.txt` file; a `.json` file is always JSON.

### Option 1: JSON

A JSON object. Keys use the canonical names below; `snake_case`, `kebab-case` and spaces
are all accepted (`video_language` = `video-language` = `video language`). A nested
`video`, `settings`, `setting`, `config` or `recipe` wrapper is unwrapped automatically.

````json
{
  "title": "3D cutaway of a fiber optic cable",
  "description": "How light travels through fiber optics.\n\nWatch the full series: https://example.com",
  "tags": ["fiber optics", "total internal reflection", "optics science"],
  "visibility": "public",
  "category": "Education",
  "license": "standard",
  "video_language": "en",
  "title_language": "en",
  "made_for_kids": false,
  "embeddable": true,
  "comments": true,
  "publish_at": "2026-06-01T19:00:00+07:00",
  "preset": "Daily stock",
  "remember": true
}
````

Inside a `.md` file, JSON must be the whole content, or wrapped in one fenced block:

````md
```json
{ "title": "3D cutaway", "visibility": "public" }
```
````

JSON notes:
- `description` is a normal JSON string; write newlines as `\n` (no indentation rules).
- `tags` is an array of strings (a comma separated string still works).
- Booleans are `true` / `false`.

### Option 2: `key: value` lines

One `key: value` per line. Keys are case-insensitive, `-`, `_` and spaces are
interchangeable (`Publish-At` = `publish_at` = `publish at`).

- `# Heading` lines and lines starting with `#`, `//` or `;` are ignored.
- Values in **English or Indonesian** are accepted for enumerated keys.
- Unknown keys are ignored.
- Keys that are left out keep the current form value.

```md
# clip-01.md
title: 3D cutaway of a fiber optic cable
description: |
  How light travels through fiber optics,
  explained with a 3D cutaway animation.

  Watch the full series: https://example.com
tags: fiber optics, total internal reflection, optics science
visibility: public
category: Education
license: standard
video language: English
title language: English
made for kids: no
embeddable: yes
comments: yes
publish at: 2026-06-01 19:00
preset: Daily stock
remember: yes
```

## Keys

| Canonical key      | Aliases (Indonesian / others)                 | Value |
| ------------------ | --------------------------------------------- | ----- |
| `title`            | `judul`                                       | text, max 100 chars |
| `description`      | `desc`, `deskripsi`                           | text (use `\|` + indent for multiple lines), max 5000 chars |
| `tags`             | `tag`                                         | comma separated, or a `- tag` list on the following lines |
| `visibility`       | `privacy`, `privasi`, `visibilitas`           | `public` / `unlisted` / `private` (or `publik` / `tidak publik` / `pribadi`) |
| `category`         | `kategori`                                    | YouTube category name (`Education`) or numeric id (`27`) |
| `license`          | `lisensi`                                     | `standard` (default) or `creative commons` |
| `video language`   | `bahasa video`, `language`, `lang`            | `English`, `Indonesian`, ... or `en`, `id`, ... |
| `title language`   | `bahasa judul`, `bahasa judul dan deskripsi`  | same language names/codes as above |
| `made for kids`    | `untuk anak`                                  | `yes` / `no` |
| `embeddable`       | `allow embedding`                             | `yes` / `no` |
| `comments`         | `comment`, `komentar`, `allow comments`       | `yes` / `no` |
| `publish at`       | `publish at`, `publish_at`, `schedule at`, `tanggal tayang` | date & time in the browser's local time, e.g. `2026-06-01 19:00`, `2026-06-01T19:00:00+07:00`, `1 June 2026 19:00` |
| `preset`           | `preset name`, `nama preset`, `preset id`     | name or id of an automation preset saved in myklip |
| `publish`          | `when`, `schedule`, `jadwal`                  | `now` / `custom` / `preset`; setting `publish at` implies `custom` |
| `remember`         | `remember settings`                           | `yes` / `no`; `no` keeps this video's settings out of the saved defaults |
| `auto apply`       | `auto`, `otomatis`                            | `no` = show the banner but change nothing (handy for templates) |

### `title`, `description`, `tags` details

- `tags` — everything after the colon is split on commas. Duplicate tags (case-insensitive)
  are dropped. A block list also works:

  ```txt
  tags:
    - fiber optics
    - total internal reflection
  ```

- `description` — inline text, or a multi-line block:

  ```md
  description: |
    First paragraph.
    Second paragraph.
  ```

- Free-form `.txt` with no `key: value` lines at all: the first line becomes the title and
  the rest becomes the description. Prefer explicit keys when an agent writes the file.

## Precedence

1. The recipe is applied **after** the default title (file name) and **after** the
   "remember settings" defaults, so the recipe wins.
2. `publish at` wins over `preset` and `publish: now`.
3. `preset` uses both the preset's name and its id. If the named preset does not exist in
   myklip, the field is left alone (check `preset: <name>` spelling, or create the preset
   first under Automation presets).
4. If the recipe has `auto apply: no`, nothing is changed and the banner explains why.
5. If `remember: no`, the recipe's values are **not** stored as the defaults for the next
   video, and previously saved defaults are cleared.

## Date and time

`publish at` is interpreted in the **browser's local time zone** unless the string already
carries an offset or `Z` (for example `2026-06-01T19:00:00+07:00`). A time less than five
minutes in the future is ignored (the form shows "Too soon") because YouTube requires
scheduling ahead of time.

## Upload behaviour (what YouTube actually receives)

- **Scheduled** videos are always uploaded with `privacyStatus: private` plus `publishAt`;
  YouTube publishes them at that time. Visibility from the recipe is ignored while scheduled.
- **Language hints**: `title language` → `defaultLanguage`; `video language` →
  `defaultAudioLanguage`. When both are set, myklip also sends `localizations` for the title
  language after the upload.
- **Embedding / comments / made-for-kids** are applied after the upload (embedding and
  made-for-kids via `videos.update`, comments via the comments API). A failure there does
  not undo the upload.
- **License**: `creative commons` is sent as `license: creativeCommon` on upload insert.

## Agent checklist

When an agent writes a recipe:

1. Put the file next to the video, same base name. Use `.md` with `key: value` lines, or `.json` when the description has many paragraphs and line breaks.
2. Start with `title` — it is the only required key in practice (otherwise the file name is used).
3. Text format: escape nothing, write `key: value` lines top to bottom.
4. Multi-line description in text format → `description: |` with the content indented by two spaces. In JSON → `\n` inside the string.
5. Tags → comma separated on one line (text) or a string array (JSON).
6. Dates → `YYYY-MM-DD HH:MM` in local time, or full ISO 8601 with offset.
7. Verify the category name is one of the YouTube categories listed in the example below.

## YouTube category names (for `category`)

`Film & Animation`, `Autos & Vehicles`, `Music`, `Pets & Animals`, `Sports`,
`Travel & Events`, `Gaming`, `People & Blogs`, `Comedy`, `Entertainment`,
`News & Politics`, `Howto & Style`, `Education`, `Science & Technology`,
`Nonprofits & Activism`, `Videoblogging`, `Movies`.
