import { defineConfig } from 'vite'

export default defineConfig({
  root: 'site',
  base: './',
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2023' },
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
  worker: { format: 'es' },
})
