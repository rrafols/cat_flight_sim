import { defineConfig } from 'vite';

export default defineConfig({
  worker: { format: 'es' },
  optimizeDeps: { include: ['laz-perf/lib/worker/laz-perf.js'] },
  server: { port: 5173 },
});
