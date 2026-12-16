# Run Bots from a Script: G4 Studio Test Wright

**Export as Script** turns a bot, a folder of bots, or a testing plan into a `.cmd` or `.sh` file that runs them
without VS Code. The script runs the bots the way Test Wright does: the same data rows and plan iterations, the same
statuses, the same `run.json` and reports, and an Allure report. Use it in a CI job, a scheduled task, or on a machine
with no VS Code.

For messages and problems, see [Troubleshooting](troubleshooting.md).

---

## Export a bot or a folder

1. In the Explorer, right-click a bot file (`.json`, `.g4`, or `.g4bot`) or a folder inside `bots`, or `bots` itself.
2. Click **Export as Script...**.
3. Pick how the script reaches the bots:
    1. **Linked** reads the bots, the manifest, and the environments from this project on every run, so your edits
       are picked up.
    2. **Self-contained** copies the bots, the manifest, the environments, and the data files next to the script, so
       it runs with no project.
4. Pick the script type: **.cmd** for Windows, or **.sh** for Linux and macOS.
5. Pick the default environment, or **(none)**. The script runs under it unless you name another one.
6. When an export with the same name exists, click **Replace** to write it again. Its `reports` folder is kept.
7. Click **Reveal Script** to see the file, or **Copy Path** to copy its path.

The export goes to `<sandbox>/bot-scripts/<project>/<name>`, where `<sandbox>` is the `sandbox` folder in
`manifest.json`. When the manifest names no sandbox, Test Wright asks for a folder and writes
`<folder>/bot-scripts/<project>/<name>`. A bot or folder named `plans` goes to `plans_`, because `plans` holds the
plan exports.

## Export a testing plan

A testing plan can mix bots from several folders, and even from several bots folders. The export keeps it as it is.

1. In the Test Wright panel, check the plan items to export.
2. In the **Testing Plan** toolbar, click **Export plan as script** (the `>_` button).
3. Enter the export name. It starts with the name of the plan file you loaded or saved, or `plan`.
4. Pick **Linked** or **Self-contained**, then **.cmd** or **.sh**, as for a bot export.
5. Pick the default environment. The list starts with the environment selected in the panel.
6. When an export with the same name exists, click **Replace** to write it again. Its `reports` folder is kept.

The export goes to `<sandbox>/bot-scripts/<project>/plans/<name>`, so a plan never shares a folder with a bot export.
It holds what **Run** would run at that moment:

1. The checked items, in plan order, including the same bot more than once.
2. Each item's data rows, and the plan iterations with their include marks.
3. The **Parallel Tests** toggle, as the default of the script.

A linked plan export reads each bot file from its place, so edits to a bot are picked up. Edits to the plan itself
need a new export. A self-contained plan export copies each bot once: to `bots/<bot path>` when every item comes from
one bots folder, or to `bots/<bots folder name>/<bot path>` when the plan mixes bots folders.

Before it asks anything, the export checks the plan the way **Run** does. It reads the bots again, and it stops when
every iteration is excluded or a value is empty. When a checked item's bot file is gone, nothing is written, and a
message lists the missing files.

## What an export holds

| File or folder | What it is |
| --- | --- |
| `run-<name>.cmd` or `run-<name>.sh` | The script you run |
| `runner/g4-bot-runner.js` | The bot runner, copied on every export |
| `export.json` | What the runner runs: the bots or the plan, the manifest, the environments, and the default environment |
| `bots/`, `manifest.json`, `environments/`, `data/` | Copies, in a self-contained export only |
| `reports/` | One folder per run, created by the first run |

A self-contained export copies every data source **file** a bot names into `data/` and points the bot copy at it.
That bot copy is written again as indented JSON, so its own layout is not kept. Every other bot is copied as it is.

## Run the script

1. Open a terminal.
2. Run the script, with any of the options below.
    1. On Windows: `C:\g4-sandbox\<version>\bot-scripts\shop\smoke\run-smoke.cmd`
    2. On Linux and macOS: `sh /opt/g4-sandbox/<version>/bot-scripts/shop/smoke/run-smoke.sh`
3. Read the result lines as the bots finish, and the paths of `run.json` and the Allure report at the end.
4. Read the Allure report, which opens in your default browser when the run ends.

The script runs the bots on the sandbox Node and uses the Node on `PATH` when the sandbox Node is not there. The
Allure report needs the Allure CLI that ships with the sandbox Node; without it, the run keeps its Allure results and
prints a warning.

| Option | What it does |
| --- | --- |
| `--environment <name>` | Runs under another environment than the default. `--environment ""` runs without one. |
| `--hub <url>` | Sends the bots to another engine than the manifest names, such as `http://qa-hub:9944`. |
| `--parallel` | Runs the bots with one worker per CPU, as **Parallel Tests** does. |
| `--sequential` | Runs the bots one after another, even when the plan was exported with **Parallel Tests** on. |
| `--no-report` | Writes the Allure results but skips the HTML report. |
| `--no-open` | Leaves the HTML report closed at the end of the run. |
| `--reports <folder>` | Writes the run folders to another folder than `reports`. |
| `--help` | Lists the options. |

## Read the result

Each run writes the same files as a run in Test Wright:

```text
reports/
    20261215-160452/
        run.json
        practice.data-rows.p1.r1.g4rpt
    20261215-160452-allure/
        results/
        report/index.html
```

The HTML report opens in your default browser when the run ends. It stays closed with `--no-open` or `--no-report`,
and in a CI job, which sets the `CI` variable. The report is one file, so it opens from the disk in any browser. Like
every Test Wright report, it is air-gapped: it never reaches another host. To open a run in VS Code, open the export
folder, then right-click its `run.json` and click **Open Run Report**.

| Exit code | Meaning |
| --- | --- |
| `0` | Every bot and data row passed. A warning still counts as passed. |
| `1` | A bot or data row failed, broke, or was stopped. |
| `2` | Nothing ran: a wrong option or export file, no bot to run, or an engine that does not answer. |

## Stop a run

1. Press **Ctrl+C** once. The bots in flight are stopped on the engine, the bots that did not start are recorded as
   canceled, and `run.json` and the report are still written.
2. Press **Ctrl+C** again to quit at once.
3. On Windows, answer `N` when the console asks **Terminate batch job (Y/N)?**. The script then ends with the
   runner's exit code; `Y` ends it with the code of the console instead.

A Ctrl+C after the bots finished, while the report is written, ends the script with the run's own exit code.

## How a script run differs from Test Wright

| Item | Script | Test Wright |
| --- | --- | --- |
| Data | The bot's own data source, split into one test per row; a plan export also runs the plan iterations | The same |
| Parallel run | Off for a bot or folder export; the **Parallel Tests** toggle for a plan export | The **Parallel Tests** toggle |
| Data source file named relative to the bot | Sent to the engine as an absolute path | Sent as the bot names it |
| Allure results | Always written | Written when **Collect** is on |
| Runs listed in the Test Reports Repository | No; open them from the export's `reports` folder | Yes |
| Moving the export | A self-contained export runs from any sandbox; a linked one names this project's files | Not applicable |

## Check your work

- [ ] The script and `export.json` are in `bot-scripts/<project>/<name>`, or `bot-scripts/<project>/plans/<name>`
      for a plan, under the sandbox.
- [ ] Running the script prints one result line per bot or data row and ends with the report path.
- [ ] The exit code is `0` when every bot passed.

Back to the [Test Wright learning paths](test-wright-learning.md).
