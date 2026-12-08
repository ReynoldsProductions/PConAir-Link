# PConAir Link

Controls the PConAir Link console: SRT recording, program pipelines and scheduled playout (OvenMediaEngine behind an SRT relay).

## Setup

- **Console IP / port**: the console host and port (default `3020`).
- **API key**: the console's `API_KEY` (`C2C_API_KEY` in its `.env`).

Inputs (cameras) are discovered from the console automatically. Add or remove them in the console web UI; the module updates its dropdowns, variables and presets within a second.

## Files

Each recording is saved as `<shoot>/<input>/<clip>_T<take>_<date_time>_s0.ts`. If the camera drops and reconnects mid-take the recording continues in `_s1.ts`, `_s2.ts`, ... (nothing is overwritten). The take number auto-increments for every Start on the same shoot, input and clip.

## Actions

- **Start / Stop / Toggle recording**: per input, or _All inputs_ (Start all only starts inputs that have signal). Start and Toggle take an optional clip name, and variables are allowed.
- **Set shoot (project folder)**: e.g. `$(internal:date_y)-$(internal:date_m)-$(internal:date_d)_Promo`. This is refused while anything is recording.
- **Set clip name**: per input or all inputs. Variables are allowed.
- **Set next take number** / **Reset take to T001**.

## Feedbacks

- **Recording (tally)**: per input or any input.
- **Signal state**: live, stalled, no signal or unknown.
- **Console connected**.

## Variables (per input, e.g. `cam1_…`)

`clip`, `next_take`, `next_file`, `recording`, `rec_time`, `rec_take`, `rec_file`, `button_line`, `signal`, `relay`, `resolution`, `fps`, `bitrate_mbps`, `label`, `port`.

Global: `shoot`, `connected`, `inputs`, `recording_count`, `any_recording`, `last_error`.

## Pipelines

Pipelines are discovered from the console automatically. Each one has a dropdown entry in the actions and feedbacks below.

- **Start / Stop / Toggle pipeline**: take the pipeline on or off air. Stop and Toggle have a **Force stop** checkbox (off by default). Without it, the console refuses to stop a pipeline that other on-air pipelines use as a source.
- **Start / Stop / Toggle output slot**: the primary or secondary output of a pipeline, on its own.
- **Start / Stop / Toggle program recording**: records the pipeline's program. A failure logs a warning and sets `last_error`.
- **Pipeline: auto-return to primary on / off / toggle**: On returns to primary by itself once it has recovered and been stable. Off (the default) keeps the backup on air until you cut back by hand; if the backup then fails, failover still picks a healthy source. Takes effect live, with no engine restart. Allowed for the API key.

Feedbacks:

- **Pipeline on air**: true while the pipeline is on air.
- **Pipeline on-air role colour**: PRIMARY green, BACKUP amber, PLACEHOLDER red, MANUAL blue, OFF grey.
- **Pipeline output slot state**: live green, retrying amber, error or source-missing red.
- **Pipeline program recording**: red while recording.
- **Pipeline auto-return to primary is on**: green while auto-return is on.

Variables (per pipeline, e.g. `pgm_main_…`):

`pgm_<name>_state`, `pgm_<name>_role`, `pgm_<name>_onair` (the on-air source, e.g. `input:cam1`, empty when off), `pgm_<name>_rec` (true/false), `pgm_<name>_rec_take`, `pgm_<name>_out1_state`, `pgm_<name>_out2_state`, `pgm_<name>_auto_return` (`on` / `off`, `unknown` while the console is unreachable).

Pipeline names are sanitised like input names: every character outside `a-z 0-9 _` becomes `_`. So `main-2` and `main_2` map to the same variable name (`pgm_main_2_…`), so avoid using both.

Presets: each pipeline has a bank with a start/stop toggle, output 1 and output 2 toggles, and a program record toggle.

## Example: daily auto-naming

1. Button **SHOOT = TODAY**: _Set shoot_ to `$(internal:date_y)-$(internal:date_m)-$(internal:date_d)_$(internal:custom_project)`.
2. Per segment button: _Set clip name_ (All inputs) to `$(internal:custom_segment)`.
3. **REC ALL** / **STOP ALL**. Takes count up by themselves: T001, T002, …
