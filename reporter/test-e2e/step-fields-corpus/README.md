# Step fields corpus

For each test in `../step-fields.spec.ts`, on each Playwright version: the steps
Playwright reported, and the trace the reporter wrote for them. A round-trip
test can read a test's steps both ways and check they are the same.

Recorded with:

```sh
pnpm build && bun scripts/capture-step-fields.ts 1.62.1 1.63.0 1.65.1
```

`../step-fields-reporter.ts` records them, and checks on every e2e run that
the two agree.

## A file

- `playwrightVersion`
- `rootDir`: the Playwright config's `rootDir`. Paths on this machine are
  written as `/workspace`.
- `test`: the test's title.
- `steps`: every step of the test's last attempt, hooks included, in the order
  they started, shaped like Endform's `StepStarted`: `id`, `parentStepId`,
  `title`, `category`, `startTimeMs`, `location` with an absolute `file`, and
  `extra` with the `stepBegin` event's `subtitle` and `params` when Playwright
  sent them. Before 1.63 it sends neither. The `id`s are this recording's own.
- `trace`: the OTLP JSON the reporter wrote for the test.

## Reading a step from a span

A step's span is named `playwright.test.step`.

| Step field       | Span                                                                                                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| parent           | `parentSpanId`. A span whose parent is the `playwright.test` span is a root.                                                                                                                        |
| order            | `test.step.index` among the spans with the same parent                                                                                                                                              |
| `title`          | `test.step.title`                                                                                                                                                                                   |
| `category`       | `test.step.category`                                                                                                                                                                                |
| `startTimeMs`    | `startTimeUnixNano` / 1,000,000                                                                                                                                                                     |
| `location`       | `test.step.location.{file.path,line.number,column.number}` when present, else `code.{file.path,line.number,column.number}`. The file is already relative to `rootDir`, as `relative_file` makes it. |
| `extra.subtitle` | `test.step.subtitle`, left out when the subtitle is empty                                                                                                                                           |
| `extra.params`   | `test.step.params`, parsed as JSON, left out when Playwright sent no params                                                                                                                         |

Both trees are compared without the roots in the `hook` category, as the
runner leaves them out. Inside hooks the reporter leaves out its own fixture's
steps, so the trees only agree outside them.
