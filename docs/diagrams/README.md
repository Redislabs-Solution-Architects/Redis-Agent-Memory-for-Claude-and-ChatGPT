# Documentation diagrams

Each diagram has a self-contained HTML source (inline SVG) and PNG exports that the Markdown pages embed. Every diagram ships a light and a dark variant; pages use `<picture>` so GitHub shows the one matching the reader's theme.

| Diagram | Used in | Sources |
|---|---|---|
| Continue in ChatGPT after starting in Claude | [README](../../README.md#continue-in-chatgpt-after-starting-in-claude) | `handoff-sequence.html`, `handoff-sequence-dark.html` |
| Shared memory through the native endpoint | [Handoff workflow](../handoff-workflow.md#architecture) | `architecture-native.html`, `architecture-native-dark.html` |
| Session history and resume through the bridge | [Handoff workflow](../handoff-workflow.md#architecture) | `architecture-bridge.html`, `architecture-bridge-dark.html` |
| Automatic session delivery | [Session capture](../session-capture.md) | `session-capture-pipeline.html`, `session-capture-pipeline-dark.html` |
| Date-window recall | [Recall features](../recall-features.md#date-window-recall) | `date-window-recall.html`, `date-window-recall-dark.html` |
| Concept graph in the store's database | [Recall features](../recall-features.md#concept-graph) | `graph-data-layout.html`, `graph-data-layout-dark.html` |
| Importing an ICM export | [Importing memories](../importing-memories.md#icm) | `icm-import.html`, `icm-import-dark.html` |

To change a diagram, edit both HTML variants, open them in a browser to check them, then re-export the PNGs from the `<svg>` element at 2x scale (for example with the diagram-design skill's export step). Keep labels short and keep the PNG next to its source with the same base name.

The npm package excludes this folder; it is documentation for the repository only.
