# Fix summary

The daemon crashed on **empty** configs. See [PR 12](https://github.com/x/y/pull/12).

## Changes

- Guard `loadConfig` against empty files
- [x] Add regression test
- [ ] Update docs
  - zh page
  - en page

```ts
export function loadConfig(path: string) {
  return parse(read(path) || '{}');
}
```

## Results

| Case | Before | After |
| :--- | :---: | ---: |
| empty file | crash | ok |
| `a \| b` | ok | ok |

### Notes
Plain line one
plain line two

## Next
Ship it.
