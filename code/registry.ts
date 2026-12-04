import { agy } from './agy.ts'
import { claude } from './claude.ts'
import { codex } from './codex.ts'
import type { ProviderName } from './home.ts'
import type { Provider } from './provider.ts'

export const PROVIDER: Record<ProviderName, Provider> = { claude, agy, codex }
