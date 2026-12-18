// Kept free of runtime dependencies so command parsing can read the method list without loading the updater.
export const methods = ["curl", "npm", "pnpm", "bun", "yarn", "vp", "brew", "winget"] as const

export type Method = (typeof methods)[number]
