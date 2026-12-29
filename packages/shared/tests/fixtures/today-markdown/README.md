# Today Markdown fixtures

Shared conformance cases for Today Markdown import
([contract §5](../../../../../.agents/docs/today-rich-nodes.md#5-markdown-import-and-export)).
Each `name.md` (Markdown mode) or `name.txt` (line mode) is pasted with `parseTodayPaste`
and must produce the fragments in `name.json`. The TypeScript suite
(`tests/today-rich-nodes.test.ts`) and the Rust port read the same files; change a case
here and both must follow.
