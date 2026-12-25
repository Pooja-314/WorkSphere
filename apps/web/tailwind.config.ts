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
      accent: { ...tone('accent'), on: token('on-accent') },
      midnight: '#121216',
      ok: tone('ok'),
      info: tone('info'),
      warn: tone('warn'),
      bad: tone('bad'),
      todo: token('todo'),
      progress: token('progress'),
      blocked: token('blocked'),
      review: token('review'),
      done: token('done'),
    },
    borderRadius: { none: '0', sm: '4px', DEFAULT: '6px', lg: '10px', full: '9999px' },
    fontSize: {
      xs: ['12px', '16px'],
      sm: ['14px', '20px'],
      base: ['16px', '24px'],
      lg: ['18px', '26px'],
      xl: ['24px', '30px'],
      '2xl': ['32px', '36px'],
      '3xl': ['44px', '48px'],
    },
    extend: {
      fontFamily: {
        sans: ['"Archivo Variable"', 'system-ui', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: { plate: 'var(--plate)', raised: 'var(--raised)', well: 'var(--well)' },
    },
  },
  plugins: [],
};

export default config;
