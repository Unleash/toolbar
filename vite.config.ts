import { defineConfig } from 'vite';
import { resolve } from 'path';
import dts from 'unplugin-dts/vite'
import { copyFileSync, readFileSync, writeFileSync } from 'fs';
import postcss from 'postcss';
import cssnano from 'cssnano';

export default defineConfig({
  plugins: [
    dts({
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: ['src/**/*.test.ts', 'src/**/*.spec.ts']
    }),
    // Add "use client" directive to Next.js client bundle
    {
      name: 'add-use-client-directive',
      generateBundle(options, bundle) {
        const nextBundle = bundle['next.es.js'];
        if (nextBundle && 'code' in nextBundle) {
          nextBundle.code = `"use client";\n${nextBundle.code}`;
        }
      }
    },
    // Copy and minify CSS file to dist folder
    {
      name: 'copy-css',
      async writeBundle() {
        const cssPath = resolve(import.meta.dirname, 'src/toolbar.css');
        const outputPath = resolve(import.meta.dirname, 'dist/toolbar.css');
        const css = readFileSync(cssPath, 'utf-8');

        // Minify CSS with cssnano (default preset; normalizeWhitespace is on by default)
        const result = await postcss([
          cssnano({
            options: {
              discardComments: { removeAll: true },
            },
          })
        ]).process(css, { from: cssPath, to: outputPath });

        writeFileSync(outputPath, result.css);
      }
    }
  ],
  build: {
    target: 'esnext',
    lib: {
      entry: {
        index: resolve(import.meta.dirname, 'src/index.ts'),
        react: resolve(import.meta.dirname, 'src/react/index.tsx'),
        next: resolve(import.meta.dirname, 'src/next/index.ts'),
        'next-server': resolve(import.meta.dirname, 'src/next/server.ts')
      },
      name: 'UnleashSessionToolbar',
      formats: ['es'],
      fileName: (format, entryName) => `${entryName}.${format}.js`
    },
    minify: 'terser',
    terserOptions: {
      compress: {
        passes: 3,
        drop_console: false, // Keep console.error for debugging
        drop_debugger: true,
        pure_funcs: ['console.log', 'console.debug', 'console.trace'],
        pure_getters: true,
        unsafe_arrows: true,
        unsafe_methods: true,
        unsafe_proto: true,
        unsafe_regexp: true,
      },
      mangle: {
        toplevel: true,
        properties: false, // Don't mangle properties to avoid breaking lit-html
      },
      format: {
        comments: false,
        ecma: 2020,
      },
    },
    rollupOptions: {
      external: ['react', 'react/jsx-runtime', 'unleash-proxy-client', '@unleash/proxy-client-react'],
      output: {
        globals: {
          react: 'React',
          'react/jsx-runtime': 'jsxRuntime',
          'unleash-proxy-client': 'UnleashClient',
          '@unleash/proxy-client-react': 'UnleashReact'
        },
        assetFileNames: (assetInfo) => {
          if (assetInfo.name?.endsWith('.png')) return 'assets/[name][extname]';
          return assetInfo.name || '';
        }
      }
    },
    sourcemap: true,
    outDir: 'dist',
    assetsInlineLimit: 0 // Don't inline assets, keep them as separate files
  }
});
