# Offline continuity replay

Use Node 22. This tool replays archived responses against an explicitly selected
compiled runtime. It does not perform new model inference or measure model quality.
Changed prompts, role/content, schemas or visible answers fail strict comparison;
use the historical runtime that produced the recording to check archive portability.

```sh
node scripts/replay-continuity.mjs RECORDING_ROOT RUNTIME_ROOT NEW_OUTPUT_ROOT
node --test scripts/lib/continuity-recording.test.mjs
```

All three paths resolve against the working directory. Output must not exist.
The runtime must contain compiled CLI gateway files, its Slack fake test harness,
and installed `tsx`. The harness loads the selected compiled SlackAdapter through
its source import cache entry; fresh-process readback also uses compiled runtime.
Only a disposable harness home is written, then removed in `finally`.

The recording root needs only `cases.json`, `manifest.json`, `results.json`, and
`calls/<id>/shape.json` for the 40 calls referenced by results. Copy those files
into a fresh temporary directory for portability validation. Do not copy or import
`codex-chat.mjs`, `transport.json`, operator settings or backups. Capture files are
read-only inputs; failed and successful runs go to distinct output directories.

The runner blocks sockets, HTTP, fetch, model subprocesses, old historical temporary
paths and native helper/transport reads. Its sole child process is the bundled
fresh-process readback. It retains recorded overflow, adapter recreation and other
user isolation scenarios. Success requires 40 calls in order with identical full
system prompts, message role/content and strict schemas, plus 20 identical visible
answers. `compatibility.json` contains individual comparison evidence.
