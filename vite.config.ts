import { defineConfig } from 'vitest/config';

// Cross-origin isolation (COOP + COEP) is required for SharedArrayBuffer, which the
// lock-free audio ring buffer uses to share memory between the AudioWorklet thread and
// the render thread. Without these headers the app falls back to MessagePort transport.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  server: { headers: isolationHeaders, port: 5173 },
  preview: { headers: isolationHeaders, port: 4173 },
  worker: { format: 'es' },
  build: { target: 'es2022' },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
