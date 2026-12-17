# Config JSON Schema

`config.json` is the generated editor schema for `opencode.json` / `opencode.jsonc`, including the
`orchestration` scheduler limits and task profiles. It merges the current `Config.Info` schema with the
deprecated V1 fields that the runtime still normalizes.

Use it from a config file with:

```json
{
  "$schema": "https://opencode.ai/config.json"
}
```

Editors that resolve local files can point `$schema` at `packages/schema/schema/config.json` instead.

Regenerate or verify the artifact from the repository root:

```sh
bun run config:schema
bun run config:schema:check
```
