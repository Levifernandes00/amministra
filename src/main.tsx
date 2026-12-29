import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { applyTheme, savedTheme } from './theme'
import './index.css'

applyTheme(savedTheme()) // before the first paint, so a dark page never flashes white

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
