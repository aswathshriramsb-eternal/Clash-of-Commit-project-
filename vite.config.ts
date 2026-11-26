import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      manifest: {
        name: 'Collaborative Canvas',
        short_name: 'CollabCanvas',
        description: 'High-Performance Offline-First Collaborative Canvas with CRDT & Telemetry',
        theme_color: '#0f172a',
        background_color: '#080c16',
        display: 'standalone',
        icons: [
          {
            src: '/icon.svg',
            sizes: '192x192 512x512',
            type: 'image/svg+xml',
            purpose: 'any maskable'
          }
        ]
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico}'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/socket\.io\//, /^ws:/, /^wss:/]
      }
    })
  ],
  build: {
    outDir: 'dist',
    target: 'es2022',
    emptyOutDir: true
  },
  server: {
    port: 5173
  }
});
