/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        primary: '#0d6efd', // electric blue
        accent: '#28a745',   // emerald green
        navy: '#1a1a2e',    // dark navy typography
        graybg: '#f8fafc', // light grey background (Tailwind gray-50)
      },
    },
  },
  plugins: [],
};
