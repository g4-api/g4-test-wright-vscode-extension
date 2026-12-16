# Changelog

All notable user-visible changes to G4 Studio Test Wright are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 2026.12.17

### Added

- **Export as Script** on a bot file or a folder inside `bots` writes a `.cmd` or `.sh` script that runs the bots
  without VS Code, the way Test Wright runs them: a bot's own data rows become one test each, the statuses are the
  same, and each run writes `run.json`, one `.g4rpt` per execution, the Allure results, and an air-gapped single-file
  Allure report. A linked export runs the project's own files; a self-contained export copies the bots, the manifest,
  the environments, and the data files. Exports go to `<sandbox>/bot-scripts/<project>/<name>`. The script takes
  `--environment`, `--hub`, `--parallel`, `--no-report`, `--no-open`, and `--reports`, opens the report in the
  default browser at the end (not in a CI job), and exits with `0` (passed), `1` (failed, broken, or stopped), or
  `2` (nothing ran). See [Run bots from a script](../resources.docs/run-bots-from-a-script.md).
- **Export plan as script** in the Testing Plan toolbar exports the checked plan items the same way: in plan order,
  with duplicates, each item's data rows, the plan iterations, and the Parallel Tests toggle as the default. A plan
  may mix bots from several bots folders; a self-contained export copies them to one folder per bots root. Plan
  exports go to `<sandbox>/bot-scripts/<project>/plans/<name>`, and a missing bot file stops the export. A new
  `--sequential` option runs a parallel plan one bot at a time.

### Changed

- The Allure report policy also allows `data:` and `blob:` for the report's own data requests, which a single-file
  report needs. Neither leaves the machine, so reports stay air-gapped.

## 2026.12.16

### Fixed

- **Stop** stops the bots on the engine. Before, Stop only ended the run in Test Wright, and the engine went on with
  the bot: its remaining steps, jobs and data rows still ran, and its browser stayed open. Now Test Wright asks the
  G4 Hub to stop every bot that was running. With G4 Hub 2026.12.14.96 or later this ends all the data rows, jobs and
  browsers of those bots.

### Changed

- Each run of a bot is sent with its own automation ID (`reference.id`) in place of the one in the bot file, so
  stopping one run never stops another run of the same bot. The bot file is not changed.

## 2026.12.15

### Changed

- Test Wright leaves the disabled steps of a bot out of a run, as the Workflow editor does. A step is disabled in the
  Workflow editor, which writes `capabilities["sqd:options"].disabled` into the bot file. A disabled action, job,
  stage or container is left out with everything inside it, and a job or a stage that has nothing left is left out
  too. The bot file is not changed. Before, Test Wright ran the disabled steps.
- A bot whose every step is disabled is not sent to the engine. It is reported as broken with the message
  "Nothing to run: every step is disabled."

### Added

- Unit tests for the disabled steps filter.

## 2026.11.14

### Added

- Unit tests for the reporting code run with `npm run test:unit` and in the release pipeline. They check the status
  and the Allure steps of responses with Parallel containers and Input Actions Groups.

### Changed

- The README describes the build and test commands instead of linking to a guide outside the repository.

## Earlier releases

These changes shipped in the releases up to 2026.11.13. The commit in parentheses identifies each one.

### Added

- Practice bots and environments for the Test Wright learning paths (0108674).
- Allure reports are kept off the network (air gap) (b3e3862).
- The extension runs fully in untrusted folders (fcf1535).
- Runs are logged to the output channel (e31d130).
- Plan adds and clears are logged (603c9ed).

### Changed

- The panel explains why the engine cannot be reached (5f2735f).
- The engine chip is checked again when the engine address changes (4137582).
- Items canceled before they start are reported (e31d130).
- New Test Wright tabs take the lowest free number (776af99).

### Fixed

- A bot that runs its own multi-row `dataSource` is reported as one test per data row, in the panel, the run
  report, `run.json`, and Allure, instead of one test with its steps repeated per row.
- A scheduled run now runs in the repeated hour of a daylight-saving fall-back (a2df45e).
- The bot name stays visible in narrow plan rows (954e378).
- Open panels follow a changed Reports Folder (f2a70de).
- Iterations are cleared together with the plan (603c9ed).
