# Hover transitions with live language servers

On 2026-12-31, all 40 baseline transitions had at least one animation callback with an empty or missing tooltip. All 40 updated transitions showed either the previous answer or the next one. Both versions delivered every requested answer. This measures the renderer's DOM at animation callbacks. Actual display presentation was outside the measurement.

## Setup

Run each pass in a fresh, focused development profile under the workspace benchmark lock. The comparison used Windows, Electron 45.8.2, Node 24.24.0, Core `a4a181d403`, the One Day themes, 253 active packages, scale 1, soft wrapping and a 6.06–6.07 ms idle frame interval. Autocomplete, Diagnostics, Semantic Tokens and Documentation View were active. The order was B4, A5, A6, B7.

| Variant | Hover     | IDE       |
| ------- | --------- | --------- |
| A       | `d5f1141` | `b92464d` |
| B       | `2ab9826` | `081a6fb` |

Use the [Core interaction benchmark](https://github.com/lumine-code/lumine/blob/a4a181d403/docs/editor-interactions.md) with `--rows 480 --typing-only --samples` first. Run the tooltip measurements separately in the same profile.

## Symbol changes

Open TypeScript and then Python in a synthetic project with a 525 × 1276 editor. Define two documented functions, `alpha` and `bravo`, each taking two integers and returning their sum or difference. Put `alpha(1, 2);  bravo(2, 1)` on a single line. Include an invalid string assignment to a numeric variable and 1,200 declarations with nine comment lines each. The files contained 12,006 and 12,010 lines respectively.

Warm both symbols and start with the answer for `alpha`. Alternate ten synthetic mouse moves between columns 17 and 2, using the rendered line and its client coordinates. Wait for the expected symbol before the next move. Keep both delays at 250 ms. At each animation callback, count a gap when the editor has no Hover panel or the panel has no text. Stop the trial after 800 ms if the expected symbol never appears and count a miss. All eight trials made ten hover requests each.

Times are median / p95 / maximum in milliseconds. The answer time starts after subtracting the configured 250 ms delay. With ten transitions the nearest-rank p95 is the maximum.

| Pass | Server       | Empty samples | Answer time           | Frame interval      |
| ---- | ------------ | ------------: | --------------------- | ------------------- |
| B4   | TypeScript   |             0 | 15.59 / 20.52 / 20.52 | 6.07 / 6.49 / 10.12 |
| A5   | TypeScript   |            11 | 16.47 / 18.29 / 18.29 | 6.06 / 6.17 / 9.07  |
| A6   | TypeScript   |            11 | 18.05 / 21.29 / 21.29 | 6.06 / 6.19 / 11.16 |
| B7   | TypeScript   |             0 | 16.16 / 20.44 / 20.44 | 6.07 / 7.39 / 10.77 |
| B4   | Basedpyright |             0 | 22.65 / 24.18 / 24.18 | 6.06 / 6.16 / 7.71  |
| A5   | Basedpyright |            24 | 22.95 / 23.06 / 23.06 | 6.06 / 6.51 / 8.07  |
| A6   | Basedpyright |            28 | 22.95 / 30.18 / 30.18 | 6.06 / 6.14 / 7.34  |
| B7   | Basedpyright |             0 | 20.28 / 25.55 / 25.55 | 6.06 / 6.70 / 9.10  |

The improvement is continuity. In a separate series of 24 open/close cycles per language, warm Basedpyright request-to-mount p95 ranged from 11.95–12.30 ms in A and 14.65–17.00 ms in B. These two pairs provide no evidence of a general server speedup. A response slower than the bounded 32 ms extension can still leave a gap.

## Cancellation, rendering and cleanup

Dismiss immediately after the RPC send using a microtask. The transport's cancellation token fired for hover in both versions. For signature help it fired in 0/4 baseline cases and 4/4 updated cases. This confirms delivery to the client transport. Servers can still complete cancelled work.

In each window, follow the 48 live open/close cycles with 11 signature openings each for Markdown prose, a TeX identity and a fenced TypeScript block. In B, first equation rendering took 203–205 ms and subsequent openings had medians of 1.05–1.11 ms. Warm medians were 1.09–1.11 ms for prose and 1.84–1.97 ms for code. The first equation still has a substantial startup cost.

Track each panel with a weak reference. After dismissal, release the measurement scope and collect garbage three times through CDP. Neither variant retained any of the 162 tracked panels across its two runs. All 11 embedded code editors per run were destroyed and the final check found no live overlay decorations or outstanding Hover request.

## Typing control

The editor viewport was 543 × 1276. Each trial sent 36 inputs. Missed callbacks are estimates against that window's idle interval.

| Pass | Language   | Input to layout      | Frame interval      | Missed |
| ---- | ---------- | -------------------- | ------------------- | -----: |
| B4   | JavaScript | 4.68 / 12.04 / 15.76 | 6.07 / 6.13 / 12.14 |      3 |
| A5   | JavaScript | 5.30 / 15.92 / 19.00 | 6.07 / 6.12 / 18.20 |      4 |
| A6   | JavaScript | 4.26 / 13.06 / 26.65 | 6.07 / 6.15 / 24.28 |      6 |
| B7   | JavaScript | 4.63 / 11.25 / 15.16 | 6.07 / 6.11 / 12.13 |      2 |
| B4   | Python     | 4.51 / 7.81 / 7.88   | 6.07 / 6.11 / 6.12  |      0 |
| A5   | Python     | 5.19 / 8.25 / 8.95   | 6.07 / 6.11 / 12.15 |      1 |
| A6   | Python     | 4.58 / 7.29 / 7.94   | 6.07 / 6.12 / 6.15  |      0 |
| B7   | Python     | 4.62 / 7.58 / 7.70   | 6.07 / 6.11 / 6.14  |      0 |
