# Changelog

## [1.1.0] - 2026-12-25

### Added

- FileGuard asks before Pi **overwrites a protected file that is there**, and does not let it replace one that is set to always block: with the `write` and `edit` tools, in a command (`> sales.csv`, `>>`, `tee`, PowerShell's `Set-Content`, `Out-File`, `Export-Csv`, an `--output` flag), and in code Pi writes or runs (`to_csv("sales.csv")`, `open(path, "w")`, `writeFileSync(...)`, a redirect in a shell script). The prompt marks the line `overwritten`, and Pi is told that a blocked file `must never be read or changed`. A file that does not exist yet is new, so writing it is not asked about. The setting `overwrites` (on by default), `/fileguard overwrite on|off` and *Overwriting protected files* in the menu turn the asking off; always block still holds. An **Allow for this session** counts for what the prompt was about: one given for a read does not allow the file to be overwritten, and the other way round. In the same way, a never-ask path now covers reading a file; writing over it still asks.
- Rules for folders and file names, wherever file types were allowed: `private/`, `data/*.csv`, `config/credentials.json`, `**/*secret*`, `~/Private/`. A folder rule protects files of every type in it.
- A third level next to asking and notifying: **always block**, with `/fileguard deny <types or paths>` (menu: *Always block a file type or folder*) and the `deny` setting. The call is cancelled without a prompt; the user gets a warning and Pi is told why. Session approvals, the never-ask list, `direct off`, `shell off` and `noUi: allow` do not override it.
- When several rules cover one file, the strictest one counts: always block, then ask, then notify.
- A script that imports a module from a protected folder counts as reading that module.
- Names built at run time are followed. A variable that holds a written-out name is followed (`folder = "private"`, then `open(folder + "/" + name)` counts like `open("private/" + name)`), and a call that lists a folder (`os.listdir("private")`) counts as reading the files in it. A read whose name stays unknown is reported with where the name comes from: pieces the code does not show, an environment variable, a question to the user, a folder the code does not name. The setting `runtimeNames` decides what happens: `notify` (default: the call goes ahead), `ask`, `block` or `off`, with `/fileguard runtime` and an entry in the switches menu. Names that a function receives as parameters, file handles and a program's own arguments are not reported.
- In a terminal, `/fileguard` opens a panel in the middle of the screen instead of a list in place of the input box: the three lists in boxes above the entries, an icon on each entry, a box that says what the highlighted entry does, and a line that confirms each change. The panel is up to 100 columns wide and as tall as its content; a terminal of 48 by 14 or more shows it. The setting `menu` chooses between it (`screen`, the default) and Pi's own dialogs (`dialogs`), with `/fileguard menu screen|dialogs`. Where Pi has no terminal (RPC mode, `pi --print`), the menu is always the dialogs.
- The menu picks a file or folder of the project from a list (*Pick a file or folder in this project…*), folder by folder, instead of asking for its name. Each entry says how FileGuard treats it now. A file gives a rule for that file (`./.env`), a folder a rule for everything in it, and *this folder* protects the folder you are in.

### Changed

- `/fileguard add`, `notify` and `remove` take paths as well as file types; the menu entries are named accordingly, and `status` shows an `Always block` line.
- A relative file name inside a script that a command runs is resolved against the folder the script runs in (after `cd`), as Python and the shell do, instead of always against the project folder. This decides whether a folder rule covers the file.
- A search of a folder too large to check is asked about when files are set to always block, even where asking for searches is switched off.
- Only the lists a command changes are written to the settings file.
- The `/fileguard` menu asks one question at a time in plain words: which files to protect, then how to treat them. Each behaviour is chosen from its possible values, with the current one marked, instead of being switched blindly. FileGuard is turned off from the first page, and the never-ask entries are not offered for a project's settings, where that list is ignored.

### Fixed

- A file whose name starts with the dot, as `.env` or `.gitignore`, was not recognised when it was written without a folder: `cat .env`, `source .env` and `open('.env')` went through, although `./.env` and `read .env` were caught. The file type `env` and a rule for that one file now protect it in commands and in code, in PowerShell too. A dotfile without a type of its own, as `.gitignore`, is found under a rule for it or for its folder. A name that is only a dot and a type counts when the file exists, since a sentence can mention a file type that way.
- On a terminal wider than the panel, the first and last letters of each line of the conversation showed beside the panel. What is beside the panel is now blank.
- In a list with a second column, as the list of the project's files, the highlight of the chosen entry was cut by a gap and ended with two loose highlighted cells after its name. The entry is now one band from the pointer to the end of that column.

## [1.0.0] - 2026-12-24

### Added

- A permission prompt before Pi reads a protected file: through code it writes or edits (`write`, `edit`), through commands it runs (`bash`, `powershell`), and directly (`read`, `grep`). A search of a whole folder asks about the protected text files the folder holds.
- `csv`, `tsv`, `xlsx`, `xlsm`, `xls`, `docx` and `doc` files are protected by default; other types are added with `/fileguard add`.
- Each prompt offers **Allow once**, **Allow for this session** or **Block**. Session approvals are stored in the session and survive `/reload` and resuming it later.
- Settings in `~/.pi/agent/fileguard.json` and, for trusted projects, `.pi/fileguard.json`. A project can only add protection, never remove it.
- The `/fileguard` command: a settings menu, `status`, `add`, `notify`, `remove`, `allow`, `unallow`, `on`, `off`, `forget`, `direct`, `shell`, `bell`, `desktop`, `no-ui` and `imports`.
- When a command runs a script, the script is scanned too, following local imports one level deep by default.
- A terminal bell when a prompt appears, with an optional desktop notification.
- `PI_FILEGUARD=off` turns the guard off for one run. In print and JSON mode, where Pi cannot ask, the call is blocked by default.
- Unit tests, and an end-to-end harness that drives a real Pi with a scripted model (`npm run test:e2e`).
