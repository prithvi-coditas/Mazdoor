import type { Config } from 'tailwindcss';
export default {
  content: ['./app/**/*.{ts,tsx}', './components/**/*.{ts,tsx}'],
  theme: { extend: { fontFamily: { sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'], mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'] },
    colors: { bg: '#0b0d12', panel: '#11141b', raised: '#171b24', line: '#232836', muted: '#8b93a7', accent: '#7c8cff' } } },
  plugins: [],
} satisfies Config;
