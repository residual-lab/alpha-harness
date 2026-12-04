import { readFileSync } from 'node:fs'
import path from 'node:path'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const BACKEND = 'http://127.0.0.1:8000'

const HOOK = /(?:function|const) use[A-Z0-9]/
const compiles = (id: string | undefined) => {
  const file = id?.split('?')[0] ?? ''
  if (file.includes('node_modules')) return false
  return /\.tsx$/.test(file) || (/\.ts$/.test(file) && HOOK.test(readFileSync(file, 'utf8')))
}

export default defineConfig({
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()], include: [compiles] }),
    tailwindcss(),
  ],
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, 'src') },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, '../backend/src/alpha_harness/web'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 700,
  },
  server: {
    strictPort: true,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/ws': { target: BACKEND, ws: true, changeOrigin: true },
    },
  },
})
