import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig({
  base: './',
  plugins: [viteSingleFile()],
  server: { watch: { ignored: ['**/src-tauri/**'] } },
  build: { target: 'es2023', assetsInlineLimit: 1000000 },
});
