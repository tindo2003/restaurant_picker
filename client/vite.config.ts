import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('error', (err, req) => {
            console.error('[vite-proxy] error:', req.url, err.message);
          });
          proxy.on('proxyRes', (proxyRes, req) => {
            if ((proxyRes.statusCode ?? 200) >= 400) {
              console.error(
                '[vite-proxy] upstream status:',
                proxyRes.statusCode,
                req.url,
              );
            }
          });
        },
      },
    },
  },
});
