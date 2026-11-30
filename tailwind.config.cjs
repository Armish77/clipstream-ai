// Clipvoro Tailwind build config — this is the exact theme that used to be
// inlined in public/index.html for the Tailwind Play CDN. The Play CDN was
// replaced by a compiled stylesheet (public/app.css) for mobile performance:
// see docs/css-build.md. Keep the two in sync by editing ONLY this file and
// rebuilding (`npm run build:css`).
/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./public/index.html', './public/landing.html'],
  // No darkMode key — identical to the old inline config (Tailwind default
  // 'media'), so `dark:` variants behave exactly as they did under the CDN.
  theme: {
    extend: {
      colors: {
        brand: {
          DEFAULT: '#D08C46', 500: '#DDA45E', 600: '#D08C46',
          press: '#B57734', ink: '#1A1206', soft: '#2A2013',
          line: '#4A3520', deep: '#8A97A5',
          neon: '#D08C46', gold: '#D9A62E',
          bg: '#0A0A0B', card: '#131316', cardH: '#1A1A1F',
          border: '#26262B'
        },
        frame: { DEFAULT: '#F5EDDA', 2: '#F1E6CF', text: '#2E2115', dim: '#8D7960' },
        // Clipvoro v2: legacy violet/purple/indigo accent classes are
        // remapped to the copper brand scale so every existing accent
        // class renders in the new identity (monochrome + one accent).
        purple: { 50: '#FBF6EE', 100: '#F6E8D4', 200: '#EFD3A8', 300: '#E4B978', 400: '#DDA45E', 500: '#D08C46', 600: '#B57734', 700: '#8F5C27', 800: '#66401B', 900: '#422A10', 950: '#2A1A08' },
        violet: { 50: '#FBF6EE', 100: '#F6E8D4', 200: '#EFD3A8', 300: '#E4B978', 400: '#DDA45E', 500: '#D08C46', 600: '#B57734', 700: '#8F5C27', 800: '#66401B', 900: '#422A10', 950: '#2A1A08' },
        indigo: { 500: '#D08C46', 600: '#B57734', 700: '#8F5C27', 950: '#2A1A08' }
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
        display: ['Inter', 'system-ui', 'sans-serif'],
        impact: ['Montserrat', 'Impact', 'sans-serif']
      }
    }
  },
  plugins: []
};
