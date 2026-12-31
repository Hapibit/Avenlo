import type { PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { mountPetDocument } from './pet-document.ts'
import './pet.css'

declare global { interface Window { dshPet?: PetRendererApi } }

const container = document.getElementById('pet-root')
const urlTheme = new URLSearchParams(window.location.search).get('theme')
if (urlTheme === 'dark' || urlTheme === 'light') {
  document.documentElement.dataset.theme = urlTheme
}
if (container && window.dshPet) {
  const document = mountPetDocument(container, window.dshPet, { loadTimeoutMs: 10_000 })
  window.addEventListener('beforeunload', () => { document.dispose() }, { once: true })
} else if (container) container.textContent = '桌宠原生连接尚未就绪。'
