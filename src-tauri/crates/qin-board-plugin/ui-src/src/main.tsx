import React from 'react'
import { createRoot } from 'react-dom/client'
import { isPetViewMode } from '@qb/core/pet'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import './index.css'

if (typeof document !== 'undefined' && isPetViewMode()) {
  document.documentElement.dataset.qbView = 'pet'
}

const el = document.getElementById('root')
if (el) {
  createRoot(el).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  )
}
