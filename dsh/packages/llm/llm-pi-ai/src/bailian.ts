import { credentialKey, normalizeApiKey } from '@deepseek-ai/dsh-credentials'
import type { ApiKeyRejection, CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { INVALID_CREDENTIAL_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { ResolvedPiAiProviderProfile } from './config.ts'

const voiceKeys = [credentialKey('avenlo-voice', 'aliyun'), credentialKey('dsh-livevoice', 'aliyun')]
const beijingBase = new RegExp(
  '^https://(?:dashscope(?:-intl)?\\.aliyuncs\\.com|'
  + '[a-z0-9][a-z0-9-]*\\.(?:cn-beijing|ap-southeast-1)\\.maas\\.aliyuncs\\.com)/compatible-mode/v1/?$',
  'u',
)

/**
 * Trim a resolved API key and reject blank or header-unsafe values with the credential ref named.
 * @param value - raw credential value from storage or launch environment.
 * @param ref - credential reference to cite in the error message.
 * @returns the normalized API key.
 */
export function assertUsableApiKey(value: string, ref: string): string {
  const checked = normalizeApiKey(value)
  if (checked.ok) return checked.value
  const defect: Record<ApiKeyRejection, string> = {
    empty: `is blank; set ${ref} to the raw key (the web Models page writes it) or export it in the launching environment`,
    illegalCharacters: 'contains characters no HTTP header can carry;'
      + ` set ${ref} to the raw key alone (the web Models page writes it)`,
  }
  throw new LlmError(`llm-pi-ai: the API key resolved from ${ref} ${defect[checked.reason]}`, INVALID_CREDENTIAL_CODE)
}

/**
 * Find the exact Chat Completions endpoint permitted to use the existing Avenlo voice credential.
 * @param profile - the resolved provider route and endpoint.
 * @returns the official Beijing or Singapore endpoint, or undefined for any other route or endpoint.
 */
export function voiceBailianEndpoint(profile: ResolvedPiAiProviderProfile): string | undefined {
  const base = profile.baseURL
  if (profile.provider !== 'aliyun-bailian' || profile.api !== 'openai-completions'
    || profile.apiKeyEnv !== 'DASHSCOPE_API_KEY' || base === undefined || base !== base.trim()
    || !beijingBase.test(base)) return undefined
  return `${base.replace(/\/$/u, '')}/chat/completions`
}

/**
 * Read the owning plugin's existing record without copying it or migrating legacy records.
 * @param credentials - the Host credential provider.
 * @param profile - the resolved model route.
 * @returns the available API key for an eligible Bailian endpoint, or undefined when absent.
 */
export async function readVoiceBailianApiKey(
  credentials: CredentialProvider,
  profile: ResolvedPiAiProviderProfile,
): Promise<string | undefined> {
  if (voiceBailianEndpoint(profile) === undefined) return undefined
  for (const ref of voiceKeys) {
    const record = await credentials.readRecord(ref)
    const key = record?.kind === 'api-key' ? record.key : undefined
    if (key !== undefined && key.length > 0) {
      return assertUsableApiKey(key, ref)
    }
  }
  return undefined
}
