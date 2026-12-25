import type { Config } from 'tailwindcss';

/** Every colour is a CSS variable from globals.css, so light and dark share one set of classes. */
const token = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;
const tone = (name: string) => ({ DEFAULT: token(name), soft: token(`${name}-soft`) });

const config: Config = {
  darkMode: 'class',
  content: ['./src/**/*.{ts,tsx}'],
  theme: {
    colors: {
      transparent: 'transparent',
      current: 'currentColor',
      canvas: token('canvas'),
      surface: token('surface'),
      sunken: token('sunken'),
      line: { DEFAULT: token('line'), strong: token('line-strong') },
      ink: { DEFAULT: token('ink'), 2: token('ink-2'), 3: token('ink-3') },
      accent: tone('accent'),
      ok: tone('ok'),
      info: tone('info'),
      warn: tone('warn'),
      bad: tone('bad'),
    },
    borderRadius: { none: '0', sm: '4px', DEFAULT: '6px', lg: '10px', full: '9999px' },
    fontSize: {
      xs: ['12px', '16px'],
      sm: ['14px', '20px'],
      base: ['16px', '24px'],
      lg: ['18px', '26px'],
      xl: ['22px', '28px'],
      '2xl': ['28px', '34px'],
    },
    extend: {
      fontFamily: {
        sans: ['"Public Sans Variable"', 'system-ui', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: { float: '0 12px 32px rgb(0 0 0 / 0.18)' },
    },
  },
  plugins: [],
};

export default config;
