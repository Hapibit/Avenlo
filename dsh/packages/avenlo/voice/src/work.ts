export type LiveWorkRoute = 'followup' | 'steer'

export function liveWorkRoute(status: 'idle' | 'running'): LiveWorkRoute {
  return status === 'running' ? 'steer' : 'followup'
}

export function livePhaseForSpeech(input: {
  backendWorking: boolean
  role: 'user' | 'assistant'
  final: boolean
}): 'speaking' | 'listening' | undefined {
  if (input.backendWorking) return undefined
  if (input.role !== 'assistant') return undefined
  return input.final ? 'listening' : 'speaking'
}
