import { crx } from '@crxjs/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import manifest from './manifest.config';

// KaTeX lists each font three times, for older browsers. Chrome reads woff2.
const woff2Only: Plugin = {
  name: 'woff2-only',
  enforce: 'pre',
  transform: (code, id) => /katex(\.min)?\.css/.test(id)
    ? { code: code.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g, ''), map: null }
    : null,
};

export default defineConfig({
  plugins: [woff2Only, react(), crx({ manifest })],
});
