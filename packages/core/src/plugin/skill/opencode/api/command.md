# command

## GET /api/command

Retrieve currently registered commands.

Returns: `{ location: Location.PublicRef; data: Command.Info[] }`

## Types

- `Command.ArgumentOption`: `{ value: string; description?: string }`
- `Command.Arguments`: `{ usage?: string; options?: Command.ArgumentOption[] }`
- `Command.Info`: `{ name: string; description?: string; arguments?: Command.Arguments }`
- `Location.PublicRef`: `{ directory: string }`
