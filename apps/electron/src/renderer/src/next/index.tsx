import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { App } from './App'

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Missing #root element.')
}

function DesktopNext() {
  useEffect(() => {
    void window.ipc?.invoke('app.notifyRendererMounted').catch((error: unknown) => {
      console.warn('Could not report Desktop mount', error)
    })
  }, [])
  return <App />
}

createRoot(rootElement).render(
  <StrictMode>
    <DesktopNext />
  </StrictMode>
)
