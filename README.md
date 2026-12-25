# FileGuard for Pi

A [Pi](https://pi.dev) extension that asks for your permission before Pi reads the files you chose, or overwrites one that is there, and blocks the ones you marked as off limits.

Files are chosen by type (`.env`, `csv`, `xlsx`, `docx`, …), by folder (`private/`) or by name (`**/*secret*`).

Pi can reach a file in more ways than the `read` tool: it can write a Python script that opens it, run that script, name the file in a shell command, or replace the file with its `write` and `edit` tools. FileGuard stops Pi at that moment, tells you which file is about to be read or replaced and where, and waits for your answer:

```text
Pi wants to write analyze.py. The code reads:
  * sales.csv  (csv)  - line 2
```

```text
Pi wants to overwrite this protected file:
  * sales.csv  (csv)  - write
```

You choose **Allow once**, **Allow for this session** or **Block**.

Protected by default: `csv tsv xlsx xlsm xls docx doc`. For everything else:

```text
/fileguard add pdf parquet          ask before reading .pdf and .parquet files
/fileguard add private/             ask before reading anything in the folder private
/fileguard deny private/ *.pem      never read or overwrite them: block without asking
```

## How to use

![FileGuard in Pi: .env is picked from the menu and set to ask first, then Pi asks before a command reads it](docs/demo.gif)

1. **Install** it once (see below), then type `/fileguard` in Pi.
2. **Choose the files.** *Protect files…* takes file types (`pdf`, `env`), folders (`private/`) and name patterns. *Pick a file or folder in this project…* lists the files of the project, `.env` included, so there is no name to type. Then say what FileGuard should do: *Ask me first*, *Only notify me*, or *Always block*.
3. **Work as usual.** When Pi is about to read one of those files — with `read`, in code it writes, or in a shell command — or about to overwrite one that is there, a prompt names the file and where. Answer **Allow once**, **Allow for this session** or **Block**.

![The question Pi asks before a command reads .env](docs/prompt.png)

Without the menu: `/fileguard add pdf` protects a file type, `/fileguard deny private/` blocks a folder, and `/fileguard status` shows what is protected now.

## Install

**Requirements:** Pi (`@earendil-works/pi-coding-agent`); tested with 1.11.0. Nothing else: the extension has no dependencies of its own.

From npm:

```sh
pi install npm:pi-fileguard
```

This adds the package to your Pi settings (`~/.pi/agent/settings.json`; add `--local` for the project's `.pi/settings.json`). Later, `pi update npm:pi-fileguard` updates it and `pi remove npm:pi-fileguard` removes it.

To try it once without adding it to the settings:

```sh
pi -e npm:pi-fileguard
```

From a copy of this folder, for example a cloned repository. Run this from the folder that contains it:

```sh
pi install ./pi-fileguard
```

or copy the folder into Pi's extensions directory:

```text
~/.pi/agent/extensions/fileguard/    (index.ts, package.json, src/)
```

In a container, with Docker and nothing else installed on your computer:

```sh
docker compose run --rm pi
```

The image (`Dockerfile`, `compose.yaml`) is built on first use and starts Pi in the package folder; set `PI_WORKSPACE` to another folder for Pi to work in, which it can change. Settings and credentials made inside the container are kept between runs in the named volume `pi-file-guard-agent`. `/login` inside Pi adds a model; a provider key set on your computer is passed in when its variable name is listed in `compose.yaml`.

Restart Pi or run `/reload`, then check `/fileguard status`.

## What it checks

| Pi is about to…                                            | FileGuard looks at                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------- |
| `write` or `edit` a protected file that is there           | the file itself, before anything is replaced               |
| `write` or `edit` a code file                              | the code it writes, line by line: what it reads and what it overwrites |
| run `bash` or `powershell`                                 | the protected files the command names, and its inline code, heredocs, encoded commands and the scripts it runs |
| `read` a protected file                                    | the file name                                              |
| `grep` a protected file or a glob that selects such files  | the path and the glob                                      |
| `grep` a folder, or the whole project                       | the protected text files the folder holds                   |

A file is protected when a rule covers it: its file type is listed, or it lies in a listed folder or matches a listed name pattern. The rules are described under [What you can protect](#what-you-can-protect), and what happens to a protected file Pi wants to overwrite under [Overwriting a protected file](#overwriting-a-protected-file).

When a command runs a script (`python analyze.py`, `node build.js`), the script is read from disk and scanned as well, following local imports one level deep by default. So a script is checked twice: when Pi writes it, and again when Pi runs it. Choose **Allow for this session** at the first prompt if you do not want the second one.

A search of a whole folder reads every text file in it, protected or not. FileGuard looks through the folder first and asks about the protected text files it finds, so `grep` for a word across the project asks when the project contains a `.csv`. The same search with `glob: "*.py"` does not ask. After a block, Pi is told that it can narrow the search that way.

A file counts as read when the code opens it, passes its name to a loader (`read_csv`, `read_excel`, `Document(...)`), or names it in a command.

A file counts as **overwritten** when the code or the command replaces its content: `to_csv("out.csv")`, `to_excel(...)`, `open(path, "w")`, a redirect (`> report.csv`, `>>`), `tee`, PowerShell's `Set-Content`, `Out-File` and `Export-Csv`, and a flag or key that names an output (`--output out.csv`, `output: out.csv`). Overwriting is treated like reading: the same rules decide whether to ask, to notify or to block.

What is only a mention counts as neither: `print("saved out.csv")`, `os.path.exists("out.csv")`, `echo "done: out.csv"`.

Code can also read files whose names it only builds while it runs. FileGuard follows what it can: a variable that holds a written-out name (`folder = "private"`, then `open(folder + "/" + name)`), and a call that lists a folder (`os.listdir("private")`), which counts as reading the files in it. For the rest, such as `os.environ["INPUT"]` or pieces the code does not show, no file can be named, so it tells you where the read is and lets the call go ahead. See [Names built at run time](#names-built-at-run-time).

Code files include Python, R, Julia, Ruby, Perl, PHP, Lua, shell, PowerShell, batch, the JavaScript and TypeScript family, SQL, YAML, TOML, INI and the common compiled languages. The list is `codeExtensions` in the settings.

## What you can protect

Every entry of a rule is a **file type** or a **path**, and it sits in one of three lists:

| List           | When Pi wants to read the file, or overwrite one that is there | Command                 | Setting  |
| -------------- | ---------------------------------------------------------------- | ----------------------- | -------- |
| Ask            | A prompt appears, and Pi waits for your answer.                  | `/fileguard add …`     | `ask`    |
| Notify         | A notification appears, and the call goes ahead.                 | `/fileguard notify …`  | `notify` |
| Always block   | The call is cancelled without a prompt. You get a warning, and Pi is told why. | `/fileguard deny …` | `deny`  |

File types are written without the dot and in any case: `csv`, `.CSV` and `*.csv` all mean `csv`.

Paths are relative to the project folder, or absolute, and may contain globs:

| Rule                       | Covers                                                    |
| -------------------------- | --------------------------------------------------------- |
| `private/`                 | every file in the folder `private`, at any depth below it |
| `data/*.csv`               | `.csv` files directly in `data`                           |
| `config/credentials.json`  | that one file                                             |
| `./credentials`            | the file `credentials` in the project folder              |
| `**/*secret*`              | every file whose name contains `secret`, in any folder    |
| `~/Private/`               | a folder in your home directory                           |

An entry with no slash, no wildcard and no `~` is a file type; anything else is a path. The globs are `*`, `?`, `[…]`, `{a,b}` and `**` for any depth.

**A file whose name starts with the dot** is protected like any other. The file type `env` covers every file whose name ends in `.env`, the file `.env` itself included: `/fileguard add env` protects it in every folder. For that one file alone, pick it in the menu or write the rule `./.env`; a folder such as `.ssh/` is written with a slash like any folder. A name that is only a dot and a type, as `.csv`, is also how a sentence mentions a file type, so such a file counts when it exists.

```text
/fileguard notify logs/                 only tell me about files in logs
/fileguard deny parquet private/        never read .parquet files or anything in private/
/fileguard remove csv private/          stop protecting them
```

- **The strictest rule counts.** If `csv` asks and `private/` only notifies, a `.csv` file inside `private/` asks. A file on the always-block list is blocked even where another rule would only ask.
- **Always block cannot be overridden** from inside a session: not by an **Allow for this session** given earlier, not by a never-ask path, and not by `direct off`, `overwrite off` or `shell off`, which only end the asking. A run without a window blocks these files whatever `noUi` says. `/fileguard off` and `PI_FILEGUARD=off` pause the whole guard, this list included. To let a file through, change the rule: `/fileguard remove private/`.
- **A folder rule protects files of every type in it.** While any folder or name rule exists, FileGuard also notices names of unprotected types in code and commands (`private/notes.txt`), not only protected file types.
- **Importing is reading.** While `imports` is 1 or more, a script with `from private.helper import load` counts as reading `private/helper.py`.

What Pi is told when a call is blocked this way:

```text
FileGuard: the user has set that private/notes.txt must never be read. Do not try to reach these
files another way (renaming, copying, linking, another tool or a shell command), and do not guess
at other files in a folder that is off limits. Ask the user to change the rule with /fileguard if
they want this read.
```

## Names built at run time

The scanner reads code as text, so it sees the file names that are written in it. A program can also build a name while it runs. FileGuard deals with that in three ways:

- **A variable that holds a name is followed.** After `folder = "private"`, the line `open(folder + "/" + name)` is treated like `open("private/" + name)`: the rule for `private/` applies, and you are asked or the call is blocked as usual. This works through `os.path.join(...)`, `path.join(...)`, f-strings and template literals.
- **Listing a folder counts as reading it.** `os.listdir("private")`, `Path("private").iterdir()`, `fs.readdirSync("private")`: what follows is nearly always a loop that reads the files, so the folder's rule applies. In a command, `ls private` only shows names and does not count.
- **What cannot be seen is reported.** When a name is still unknown, you are told where the read is and where the name comes from:

```text
FileGuard cannot tell which file(s) analyze.py reads: their names are built at run time.
line 3: open(folder + "/" + name); line 7: pd.read_csv(os.environ["INPUT"]) (name from an environment variable)
```

The call goes ahead, because FileGuard cannot know whether the file is protected. To be asked instead, run `/fileguard runtime ask`; to have such code stopped, `/fileguard runtime block`; `/fileguard runtime off` says nothing.

```text
Pi wants to write analyze.py. The code reads files whose names are built at run time:
  * open(folder + "/" + name)  (name built at run time)  - line 3
  * pd.read_csv(os.environ["INPUT"])  (name from an environment variable)  - line 7
```

A name that a function receives as a parameter is not reported, because it is written out where the function is called. Neither is a file handle (`json.load(f)`), which is checked where it was opened, nor a program's own arguments (`sys.argv`), which are written out where the program is started.

Names are followed in Python, JavaScript and TypeScript, in shell and PowerShell, and with less precision in R, Ruby, Julia, Perl, Lua and the C family.

## Overwriting a protected file

Reading a file is not the only way to lose what is in it. When Pi is about to replace a protected file that exists, by any of the ways it has, FileGuard asks first:

```text
Pi wants to overwrite this protected file:
  * sales.csv  (csv)  - write
```

```text
Pi wants to run a command that uses protected file(s):
  Command: python analyze.py
  * sales.csv  (csv)  - analyze.py:4, overwritten
```

- **With `write` and `edit`:** the file itself is judged first, before any code it may contain. With `edit`, the prompt says `Pi wants to edit this protected file`.
- **In a command:** a redirect (`> sales.csv`, `>> sales.csv`), `tee`, PowerShell's `Set-Content`, `Out-File` and `Export-Csv`, and a flag that names an output (`--output sales.csv`).
- **In code Pi writes or runs:** `df.to_csv("sales.csv")`, `open("sales.csv", "w")`, `fs.writeFileSync("sales.csv", data)`, a redirect in a shell script. The line is marked `overwritten`.

The three lists apply as they do for reading. A file that asks, asks. A file that only notifies gets a note: `FileGuard: Pi wants to overwrite this protected file: sales.csv`. A file on the always-block list is not replaced at all, and Pi is told that it `must never be read or changed`.

- **A new file is not asked about.** Nothing in a file that does not exist yet can be lost, so `write` to a new `clean.csv`, or code that saves to it, passes without a prompt. A protected name in a *read* is still reported when the file is not there.
- **An answer counts for what the prompt was about.** *Allow for this session* given for a read does not allow the file to be overwritten later, and an answer about overwriting does not allow it to be read. In the same way, a never-ask path covers reading: overwriting still asks.
- **To turn it off:** `/fileguard overwrite off`, or *Overwriting protected files* on the menu's *Change how FileGuard behaves…* page. Pi then replaces protected files without a prompt. Files on the always-block list are still protected from that.
- **With `"shell": "code"`**, a plain command such as `echo x > sales.csv` is not asked about, like a plain `cat sales.csv`. Code that saves to the file still is, and always block still holds.

## Answering a prompt

- **Allow once** runs this one call. The same file asks again next time.
- **Allow for this session** stops asking for that file until the session ends. The approval is stored in the session, so it survives `/reload` and resuming the session later. It counts for what the prompt was about: allowing a read does not allow the file to be overwritten, and the other way round.
- **Block**, or Escape, cancels the call. The file is not read, or not replaced, and Pi is told what happened:

```text
FileGuard: the user did not allow this call. It would read protected file(s): sales.csv.
Do not try to reach these files another way (renaming, copying, linking, another tool or a
shell command). Ask the user how to proceed; they can allow a path with /fileguard allow <path>.
```

For an overwrite, the same message says `It would change protected file(s): sales.csv.` and `Do not try to reach or change these files another way`.

When the terminal bell is on, Pi rings it as the prompt appears. `/fileguard desktop on` additionally sends a system notification (Windows toast, macOS notification, `notify-send` on Linux).

## `/fileguard`

| Command                        | Effect                                                       |
| ------------------------------ | ------------------------------------------------------------ |
| `/fileguard`                  | open the settings menu                                       |
| `/fileguard status`           | show the current settings and this session's approvals       |
| `/fileguard add <types or paths...>` | ask before reading: `add pdf parquet`, `add private/` |
| `/fileguard notify <types or paths...>` | only notify, without asking: `notify txt logs/`    |
| `/fileguard deny <types or paths...>` | always block, without asking: `deny parquet private/` |
| `/fileguard remove <types or paths...>` | stop protecting: `remove csv private/`             |
| `/fileguard allow <path>`     | never ask for a path or pattern: `allow data/public/**`      |
| `/fileguard unallow <path>`   | ask again for that path                                      |
| `/fileguard on` / `off`       | turn the guard on or off                                     |
| `/fileguard forget`           | forget this session's approvals                              |
| `/fileguard direct on\|off`   | ask before the `read` and `grep` tools open a protected file |
| `/fileguard overwrite on\|off` | ask before Pi overwrites a protected file that is there   |
| `/fileguard shell off\|code\|all` | how much of a shell command to inspect                   |
| `/fileguard bell on\|off`     | ring the terminal bell when a prompt appears                 |
| `/fileguard desktop on\|off`  | also send a desktop notification                             |
| `/fileguard no-ui block\|allow` | what to do when Pi has no window to ask in                |
| `/fileguard runtime notify\|ask\|block\|off` | what to do about file names built at run time |
| `/fileguard imports <0-5>`    | how many levels of local imports to scan                     |
| `/fileguard menu screen\|dialogs` | how the menu looks in a terminal: the big panel or Pi's dialogs |

A rule can be moved from one list to another by entering it again: `/fileguard deny csv` takes `csv` off the list it asks about and puts it on the list it blocks.

`--local` (or `-l`) puts a change in the project's `.pi/fileguard.json` instead of your own settings; the project must be trusted. `allow` is the exception: a project cannot turn prompts off.

### The menu

`/fileguard` on its own opens the menu. In a terminal it is a panel in the middle of the screen, up to 100 columns wide and as tall as what it shows; what is beside the panel is left blank. It says what FileGuard does now and lets you change it without typing a command:

```text
╭─ FileGuard ───────────────────────────────────────────────────────── ● ON ─╮
│                                                                            │
│  ┌─ ASK FIRST ───────────┐ ┌─ ALWAYS BLOCK ──────┐ ┌─ ONLY NOTIFY ───────┐ │
│  │ csv  tsv  xlsx  xlsm  │ │ (none)              │ │ (none)              │ │
│  │ xls  docx  doc        │ │                     │ │                     │ │
│  └───────────────────────┘ └─────────────────────┘ └─────────────────────┘ │
│                                                                            │
│ → ⊕ Protect files…                         ┌─ Protect files… ────────────┐ │
│   ⌂ Pick a file or folder in this project… │ Type what Pi must ask about │ │
│   ⊖ Stop protecting files…                 │ before reading: file types  │ │
│   ✓ Never ask about a file or folder…      │ such as pdf, a folder such  │ │
│   ≡ Change how FileGuard behaves…          │ as private/, or a name      │ │
│   ○ Turn FileGuard off                     │ pattern such as             │ │
│   × Close                                  │ **/*secret*. Then say how   │ │
│                                            │ FileGuard should treat      │ │
│                                            │ them.                       │ │
│                                            └─────────────────────────────┘ │
│                                                                            │
╰─ ↑↓ move   Enter choose   Esc close ───────────────────────────────────────╯
```

(Shown on a terminal of 80 columns. On a wider one the panel is larger, with more room for the three boxes and for the text on the right.)

Move with the arrow keys and press Enter. Escape goes back one step, and closes the menu from its first page.

- The three boxes at the top are the three lists: what asks first, what is always blocked and what only notifies. They change as soon as you do. **ON** or **OFF** in the title line says whether the guard is running, and a line under the title confirms each change you make.
- Each entry has an icon. The box on the right says what the highlighted entry does.
- **Protect files…** asks two things: which files (file types such as `pdf`, folders such as `private/`, name patterns such as `**/*secret*`), then how to treat them: *Ask me first*, *Only notify me, and let Pi go ahead*, or *Always block, without asking*. A file that is protected already has its current treatment marked `(now)`, so the same steps change a rule.
- **Pick a file or folder in this project…** lists what is in the project folder, folder by folder, with no name to type: files such as `.env` or `notes.md`, folders such as `config/`, and *this folder* for the one you are in. Each entry says how FileGuard treats it now (`asks first`, `always blocks`). Choose one, then say how to treat it: the rule is written for that file (`./.env`), for that folder (`config/`) or for the folder you are in.

  ![The list of the project's files, with .env chosen](docs/picker.png)
- **Stop protecting files…** lists the rules, each saying how it treats its files, and you pick one to drop.
- **Never ask about a file or folder…** adds a path or pattern that never prompts. **Ask again about a file or folder…** removes one; it appears only when there is one. Neither is offered for a project's settings, which cannot turn prompts off.
- **Change how FileGuard behaves…** opens a second page with one line per setting, each showing its current value. Choosing a line shows the possible values, each with what it means; the current one is marked with a filled dot `●`.
- **Turn FileGuard off** pauses everything until you turn it on again from the same place.

An entry to forget this session's approvals appears when there are any. Entries with nothing to act on are left out.

Where Pi has no terminal to draw on (RPC mode, `pi --print`, a client that drives Pi), the menu is made of Pi's own dialogs instead: the same entries, one question at a time, in place of the input box. The same happens on a terminal smaller than 48 by 14, with a note saying so.

```text
FileGuard is ON
Ask before reading: csv, tsv, xlsx, xlsm, xls, docx, doc
Always block: (none) · Notify only: (none)

→ Protect files…
  Pick a file or folder in this project…
  Stop protecting files…
  Never ask about a file or folder…
  Change how FileGuard behaves…
  Turn FileGuard off
  Close
```

To always get that menu, `/fileguard menu dialogs`; to get the panel wherever there is a terminal, `/fileguard menu screen`. The choice is the `menu` setting, and it is yours alone: a project's settings cannot change it.

## Settings

Usually you change settings with `/fileguard`. The same settings live in two JSON files, and you can edit them by hand:

- `~/.pi/agent/fileguard.json` — your settings, used in every project.
- `.pi/fileguard.json` in the project — read only after the project is trusted.

| Key              | Default                                   | Meaning                                                                 |
| ---------------- | ----------------------------------------- | ----------------------------------------------------------------------- |
| `enabled`        | `true`                                    | Master switch.                                                          |
| `ask`            | `["csv","tsv","xlsx","xlsm","xls","docx","doc"]` | File types or paths that need permission before they are read.    |
| `notify`         | `[]`                                      | File types or paths that are only reported with a notification.        |
| `deny`           | `[]`                                      | File types or paths that are never read: the call is blocked without asking. |
| `allow`          | `[]`                                      | Paths that never prompt when they are read. Writing over them still asks. |
| `directReads`    | `true`                                    | Also ask before `read` and `grep` open a protected file.               |
| `overwrites`     | `true`                                    | Also ask before a protected file that is there is replaced: by `write` and `edit`, by a command, or by code Pi runs. |
| `shell`          | `"all"`                                   | `"off"`: skip shell commands. `"code"`: inline code, heredocs, encoded commands and scripts that a command runs. `"all"`: also every protected file the command names, so `cat sales.csv` or `Get-Content sales.csv` asks too. |
| `followImports`  | `1`                                       | Levels of local imports to scan when a command runs a script. `0` turns it off. |
| `codeExtensions` | Python, shell, JavaScript, SQL, config, …  | File types whose content is scanned when Pi writes or edits them.      |
| `noUi`           | `"block"`                                 | What to do in print and JSON mode, where Pi cannot ask: `"block"` or `"allow"`. |
| `runtimeNames`   | `"notify"`                                | What to do when code reads files whose names it builds at run time: `"notify"`, `"ask"`, `"block"` or `"off"`. |
| `bell`           | `true`                                    | Ring the terminal bell when a prompt appears.                           |
| `desktop`        | `false`                                   | Also send a desktop notification.                                       |
| `menu`           | `"screen"`                                | How `/fileguard` looks in a terminal: `"screen"` is the big panel, `"dialogs"` Pi's own dialogs. Without a terminal the menu is always dialogs. |

```json
{
  "ask": ["csv", "xlsx", "pdf", "parquet", "private/"],
  "notify": ["docx", "logs/"],
  "deny": ["*.pem", "config/credentials.json", "**/*secret*"],
  "allow": ["data/public/**", "~/Downloads/samples/*.csv"],
  "shell": "code"
}
```

**Lists.** The lists `ask`, `notify`, `deny` and `codeExtensions` follow Pi's own `defaultTools` convention. In your file, plain entries replace the default list, and entries with a `+` or `-` add or remove one entry:

```json
{ "ask": ["+pdf", "-xls"], "deny": ["+parquet"] }
```

A list you leave out keeps its default.

**`allow` patterns** are globs, relative to the working directory or absolute, with `~` for your home folder: `data/public/**`, `*.csv`, `reports/2026-*.xlsx`. They are matched against the real path of a file, so a symbolic link does not get around them, and letter case does not matter on Windows and macOS. A path on the list is not asked about when it is read; writing over it still asks.

**Path rules** (`private/`, `data/*.csv`, `**/*secret*`, `~/Private/`) may stand in `ask`, `notify` and `deny` as well. They follow the same grammar as on the command line and are matched against the real path of a file in the same way as `allow` patterns. An entry without a slash, a wildcard or a `~` is a file type.

**Project settings can only add protection.** A project's file can protect more, add to the always-block list and choose stricter switches than yours, never less. Anything that would ask less (a `-csv` entry, an `allow` pattern, `"enabled": false`) is ignored, and Pi shows a warning. `/fileguard allow` therefore has no `--local` form.

**Problems in a settings file** (unknown values, invalid JSON) are shown as warnings when Pi starts. The rest of the file still applies.

**For scripted use**, `PI_FILEGUARD=off` turns the guard off for one run without changing any file:

```sh
PI_FILEGUARD=off pi --print "Summarize the project"
```

## Pi without a window

In print and JSON mode (`pi --print`, `--mode json`) there is no dialog to answer. By default FileGuard then blocks the call and Pi is told why, so a one-off command cannot silently read your files. If you prefer these runs to go through, set `"noUi": "allow"`, or turn the guard off for that run with `PI_FILEGUARD=off`. Files on the always-block list are blocked in these runs whatever `noUi` says.

RPC mode (`--mode rpc`) does ask: the prompt arrives as an `extension_ui_request` that the client answers.

## Limits

FileGuard reads code as text, without running it. That covers the usual ways of naming a file, and it cannot cover everything:

- A name the program assembles from pieces the code does not show cannot be checked. It is reported (see [Names built at run time](#names-built-at-run-time)) and not stopped, unless `"runtimeNames"` is `"block"`.
- A script that Pi did not write or edit is only seen when a command runs it. A program that another program starts is not followed.
- Following a name is itself only a reading of the code. It knows the common ways of joining pieces (`+`, `os.path.join`, `path.join`, f-strings) and the common calls that read or list a file. A name built in an unusual way is not recognised as such, and pieces that are written out in another file are not put together.
- A folder rule notices a file in code when its name is written with a folder (`private/notes.txt`) or with a file type (`data/credentials.bin`), or when its folder is a variable the code sets. A bare word is not taken for a file: `open("credentials")` inside a script that lies in the protected folder is not seen.
- Like a protected file type, a name rule also matches names in code that do not exist on disk (yet): with `**/*secret*`, code that mentions `client_secrets.json` is stopped.
- For a search of a folder, each file type is judged by its first three files. If they are binary, as `.xlsx` and `.docx` files are, the rest of that type is left out, so a text file with such an extension is not reported. Files that git ignores are counted, which can only make the guard ask more often. A folder with more than 50,000 entries is not checked to the end; searching it asks about the folder itself.
- With `"shell": "all"`, any command that names a protected file asks, including `cp sales.csv backup.csv` and `rm`, which do not read it. The always-block list works the same way: `cp private/a.txt private/b.txt` is blocked. Set `"shell": "code"` if that is too much.
- A command that deletes a protected file or moves another one over it (`rm sales.csv`, `mv old.csv sales.csv`, `sed -i s/a/b/ sales.csv`) asks because it names the file, with `"shell": "all"`. The prompt does not say that the file goes away: it is the command line in the prompt that shows it.
- An overwrite is recognised where it is written plainly: a save call the scanner knows (`to_csv`, `to_excel`, `write_text`, `savefig`, `writeFileSync`, …), `open(..., "w")`, a redirect, a write command, an output flag or key. A call it does not know is taken for a read, so the call still asks. A name kept in a variable that the code does not show is not followed to a save.
- A web address that ends in a protected extension (`https://example.org/data.csv`) is reported like a file.
- `find` and `ls` are not stopped: they list names without reading the files.
- Tools that other extensions or MCP servers add are not inspected, only Pi's own `write`, `edit`, `read`, `grep`, `bash` and `powershell`.

FileGuard is a check on what Pi intends to do, not a sandbox. It does not stop a program from opening other files once it runs, and it does not constrain people or other programs. Treat it as a second pair of eyes, not as access control.

## License

MIT. The full text is in the `LICENSE` file.
