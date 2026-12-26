import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  // Assets stay files: the content security policy allows no `data:` address.
  build: { target: 'baseline-widely-available', assetsInlineLimit: 0 },
  plugins: [tanstackStart(), react()],
});
